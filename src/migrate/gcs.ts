/**
 * Google Cloud Storage source: list a bucket over the JSON API and import
 * each object as a single UnixFS file (same profile as `add`), staged as a
 * member CAR for the packing pipeline. Read-only access is enough.
 */

import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createReadStream, type ReadStream } from 'node:fs'
import { open, rm, stat, unlink } from 'node:fs/promises'
import { get as httpGet } from 'node:http'
import { get as httpsGet } from 'node:https'
import { join, posix } from 'node:path'
import { Readable } from 'node:stream'
import type { WriteTarget } from '@filoz/keysmith'
import * as fee from 'filecoin-encryption-envelope'
import { ENCRYPTED_FILE_NAME, wrapOverhead } from '../common/encryption.js'
import { newPieceKey, type PieceKey } from '../common/group-key.js'
import { CAR_CONTENT_TYPE } from '../common/unixfs-car-layout.js'
import { EncryptInputError, emitStreamPayload, planStreamPayload } from '../common/unixfs-car-payload.js'
import { createCarFromStream } from '../core/unixfs/car-builder.js'
import type { MigrationDB } from './db.js'
import { categoryForFetchError, categoryForStatus, rootCause, StagingError } from './gateway.js'
import { type MemberSource, sha256File } from './run-migrate.js'
import type { StagedMember, VerifyCarOptions } from './verify-car.js'

const API = 'https://storage.googleapis.com/storage/v1'

/** Authenticated GET against the JSON API; injectable for network-free tests. */
export type GcsFetch = (url: string) => Promise<Response>

export interface GcsObject {
  /** `gs://bucket/name` */
  url: string
  size: number
  /** Changes on every overwrite; pins the download to the version that was listed. */
  generation: string
  /** Null where the listing omits it, as it does for CMEK-encrypted objects. */
  crc32c: string | null
}

/** `gs://bucket[/prefix]`, or null when the argument is not a gs:// URL. */
export function parseGcsUrl(source: string): { bucket: string; prefix: string } | null {
  const match = source.match(/^gs:\/\/([^/]+)\/?(.*)$/s)
  if (match == null) return null
  return { bucket: match[1] ?? '', prefix: match[2] ?? '' }
}

/** The API's own `error.message`, or the start of a body that is not the JSON error shape. */
async function errorMessage(res: Response): Promise<string> {
  const body = await res.text()
  try {
    const message = JSON.parse(body)?.error?.message
    if (typeof message === 'string') return message
  } catch {
    // not JSON
  }
  return body.slice(0, 200)
}

const LIST_ATTEMPTS = 5

/** Retry-After when GCS sends one, else 1s, 2s, 4s, 8s with jitter. */
function listRetryDelayMs(attempt: number, res: Response | null): number {
  const retryAfter = Number(res?.headers.get('retry-after'))
  if (Number.isFinite(retryAfter) && retryAfter > 0) return retryAfter * 1000
  return 2 ** (attempt - 1) * 1000 * (0.5 + Math.random() / 2)
}

interface ListPage {
  items?: Array<{ name: string; size: string; generation: string; crc32c?: string }>
  nextPageToken?: string
}

/** A console "folder" is an empty object named `.../`; it holds no data to back up. */
const isFolder = (item: { name: string; size: string }): boolean => item.name.endsWith('/') && item.size === '0'

/** One listing page, retried on 408, 429, 5xx and network errors, a cut-off body included. */
async function listPage(url: string, source: { bucket: string; prefix: string }, fetchFn: GcsFetch): Promise<ListPage> {
  const where = `gs://${source.bucket}/${source.prefix}`
  for (let attempt = 1; ; attempt++) {
    let res: Response | null = null
    try {
      res = await fetchFn(url)
      if (res.ok) return (await res.json()) as ListPage
    } catch (err) {
      if (attempt === LIST_ATTEMPTS) throw new Error(`listing ${where} failed: ${rootCause(err)}`, { cause: err })
      res = null
    }
    const retryable = res == null || res.status === 408 || res.status === 429 || res.status >= 500
    if (res != null && (attempt === LIST_ATTEMPTS || !retryable)) {
      throw new Error(`listing ${where} failed: HTTP ${res.status} ${await errorMessage(res)}`)
    }
    await res?.body?.cancel()
    await new Promise((resolve) => setTimeout(resolve, listRetryDelayMs(attempt, res)))
  }
}

/** Listing pages under the prefix, in name order. `after` is the url of an object to resume at. */
export async function* listGcsObjects(
  source: { bucket: string; prefix: string },
  fetchFn: GcsFetch,
  after: string | null = null
): AsyncGenerator<GcsObject[]> {
  const root = `gs://${source.bucket}/`
  let pageToken: string | undefined
  do {
    const params = new URLSearchParams({
      prefix: source.prefix,
      fields: 'items(name,size,generation,crc32c),nextPageToken',
    })
    // Not a saved page token: GCS does not promise one stays valid.
    if (after != null) params.set('startOffset', after.slice(root.length))
    if (pageToken != null) params.set('pageToken', pageToken)
    const page = await listPage(`${API}/b/${encodeURIComponent(source.bucket)}/o?${params}`, source, fetchFn)
    yield (page.items ?? [])
      .filter((item) => !isFolder(item))
      .map((item) => ({
        url: `${root}${item.name}`,
        size: Number(item.size),
        generation: item.generation,
        crc32c: item.crc32c ?? null,
      }))
    pageToken = page.nextPageToken
  } while (pageToken != null)
}

/** Whether the prefix lists any object, in one small request unless its first name is a folder. */
export async function gcsHasObjects(source: { bucket: string; prefix: string }, fetchFn: GcsFetch): Promise<boolean> {
  const params = new URLSearchParams({
    prefix: source.prefix,
    fields: 'items(name,size),nextPageToken',
    maxResults: '1',
  })
  const page = await listPage(`${API}/b/${encodeURIComponent(source.bucket)}/o?${params}`, source, fetchFn)
  const first = page.items?.[0]
  if (first != null && !isFolder(first)) return true
  if (first == null && page.nextPageToken == null) return false
  // The first name is a folder placeholder: look past it.
  for await (const objects of listGcsObjects(source, fetchFn)) if (objects.length > 0) return true
  return false
}

/** Upper bound on an object's member CAR: header, plus a CID and length per 1 MiB leaf and a root link for each. */
export const carBytesBound = (size: number): number => size + 128 * (Math.ceil(size / 2 ** 20) + 1)

/** Registers cleanup that runs, awaited, before the stager removes its files. */
type Defer = (cleanup: () => Promise<unknown>) => void

async function closeStream(stream: ReadStream): Promise<void> {
  stream.destroy()
  if (!stream.closed) await once(stream, 'close')
}

/** The object's bytes at the listed generation, with fetch and read failures categorized like gateway ones. */
async function readObject(
  url: string,
  fetchFn: GcsFetch,
  generation: string,
  defer: Defer,
  onChunk?: (bytes: number) => void
): Promise<ReadableStream<Uint8Array>> {
  const parsed = parseGcsUrl(url)
  if (parsed == null) throw new Error(`not a gs:// object URL: ${url}`)
  const { bucket, prefix: name } = parsed
  const mediaUrl = `${API}/b/${encodeURIComponent(bucket)}/o/${encodeURIComponent(name)}?alt=media&generation=${generation}`
  let res: Response
  try {
    res = await fetchFn(mediaUrl)
  } catch (err) {
    throw new StagingError(`${url}: ${rootCause(err)}`, categoryForFetchError(err), { cause: err })
  }
  if (!res.ok || res.body == null) {
    void res.body?.cancel().catch(() => undefined)
    throw new StagingError(`${url}: HTTP ${res.status}`, categoryForStatus(res.status))
  }
  const reader = res.body.getReader()
  defer(() => reader.cancel())
  // Wrap network errors here, where they are told apart from local disk errors in the import.
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const next = await reader.read().catch((err: unknown) => {
        throw new StagingError(`${url}: ${rootCause(err)}`, categoryForFetchError(err), { cause: err })
      })
      if (next.done) return controller.close()
      onChunk?.(next.value.length)
      controller.enqueue(next.value)
    },
    cancel: (reason) => reader.cancel(reason),
  })
}

/**
 * The envelope `add --encrypt` makes of a file, from one read of the object: the plan pass
 * copies it to `spool` under a memory-only key, so only ciphertext touches disk.
 */
async function encryptedObject(
  url: string,
  fetchFn: GcsFetch,
  generation: string,
  key: PieceKey,
  spool: string,
  spoolKey: Buffer,
  count: (delta: number) => void,
  defer: Defer,
  signal: AbortSignal
): Promise<ReadableStream<Uint8Array>> {
  // Unauthenticated, but emit re-hashes every leaf it reads against its CID, so the emitted bytes match the plan.
  const iv = randomBytes(16)
  const cipher = createCipheriv('aes-256-ctr', spoolKey, iv)
  const file = await open(spool, 'wx', 0o600)
  const plan = await planStreamPayload(
    posix.basename(parseGcsUrl(url)?.prefix ?? ''),
    (async function* () {
      for await (const chunk of await readObject(url, fetchFn, generation, defer)) {
        const sealed = cipher.update(chunk)
        count(sealed.length)
        await file.write(sealed)
        yield chunk
      }
    })()
  ).finally(() => file.close())
  async function* spooled(): AsyncGenerator<Uint8Array> {
    // A failed import may pull after its cleanup ran; nothing may open the spool then.
    signal.throwIfAborted()
    const decipher = createDecipheriv('aes-256-ctr', spoolKey, iv)
    spoolKey.fill(0)
    const file = createReadStream(spool)
    defer(() => closeStream(file))
    for await (const chunk of file) yield decipher.update(chunk)
  }
  async function* emitted(): AsyncGenerator<Uint8Array> {
    try {
      yield* emitStreamPayload(plan, spooled())
    } catch (err) {
      if (!(err instanceof EncryptInputError)) throw err
      throw new Error(`${url}: its temporary copy changed on disk; re-run`, { cause: err })
    }
  }
  const payload = Readable.toWeb(Readable.from(emitted()))
  return (payload as ReadableStream<Uint8Array>).pipeThrough(
    fee.encrypt({
      cek: key.cek,
      contentLength: plan.contentLength,
      contentType: CAR_CONTENT_TYPE,
      appMetadata: key.appMetadata,
    })
  )
}

/**
 * Download one object and import it into a member CAR under `memberDir`; with
 * `encryptTarget`, the object's `add --encrypt` envelope instead.
 * Bytes count against the staging budget as they stream in; the CAR is then
 * hashed (sha256, for resume) in one local pass.
 */
export async function stageGcsObject(
  url: string,
  memberDir: string,
  opts: VerifyCarOptions,
  fetchFn: GcsFetch,
  generation: string,
  encryptTarget?: WriteTarget
): Promise<StagedMember> {
  const key = encryptTarget == null ? undefined : newPieceKey(encryptTarget)
  let counted = 0
  const count = (delta: number): void => {
    counted += delta
    opts.onBytes?.(delta)
  }
  let spooled = 0
  const countSpool = (delta: number): void => {
    spooled += delta
    ;(opts.onTempBytes ?? opts.onBytes)?.(delta)
  }
  const counter = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      count(chunk.length)
      controller.enqueue(chunk)
    },
  })
  let carPath: string | undefined
  const spool = join(memberDir, `${randomUUID()}.spool`)
  const spoolKey = randomBytes(32)
  const cleanups: Array<() => Promise<unknown>> = []
  const defer: Defer = (fn) => cleanups.push(fn)
  const stop = new AbortController()
  const cleanup = () => {
    stop.abort()
    return Promise.all(cleanups.splice(0).map((fn) => fn().catch(() => undefined)))
  }
  try {
    const input =
      key == null
        ? await readObject(url, fetchFn, generation, defer, count)
        : (
            await encryptedObject(url, fetchFn, generation, key, spool, spoolKey, countSpool, defer, stop.signal)
          ).pipeThrough(counter)
    const name = key == null ? (parseGcsUrl(url)?.prefix ?? '') : ENCRYPTED_FILE_NAME
    const car = await createCarFromStream(input, name, { tempDir: memberDir })
    carPath = car.carPath
    await cleanup()
    await rm(spool, { force: true })
    countSpool(-spooled)
    // Built locally, so no block re-verification; packing computes the piece commitment.
    const [memberSha256, { size }] = await Promise.all([sha256File(carPath), stat(carPath)])
    count(size - counted)
    return {
      cid: car.rootCid.toString(),
      pieceCid: null,
      rawSize: size,
      gateway: 'gcs',
      url,
      memberCarPath: carPath,
      memberSha256,
    }
  } catch (err) {
    if (carPath != null) await unlink(carPath).catch(() => undefined)
    await cleanup()
    await rm(spool, { force: true }).catch(() => undefined)
    if (counted !== 0) opts.onBytes?.(-counted)
    if (spooled !== 0) (opts.onTempBytes ?? opts.onBytes)?.(-spooled)
    throw err
  } finally {
    key?.cek.fill(0)
    spoolKey.fill(0)
  }
}

/** Member source over objects registered with `db.addSources`. */
export function gcsSource(db: MigrationDB, fetchFn: GcsFetch, encryptTarget?: WriteTarget): MemberSource {
  return {
    pending: () => {
      // After the startup sweep, which can return an old version's piece to pending.
      db.dropOrphanedSourcePieces()
      return db.pendingSources()
    },
    size: (url) => {
      const car = carBytesBound(db.sourceSize(url))
      return encryptTarget == null ? car : car + wrapOverhead(car)
    },
    ...(encryptTarget != null && { tempSize: (url: string) => db.sourceSize(url) }),
    stage: async (url, memberDir, opts) => {
      db.assertSourceMode(encryptTarget?.ref.groupKeyId, { staging: true })
      return await stageGcsObject(url, memberDir, opts, fetchFn, db.sourceGeneration(url), encryptTarget)
    },
    recordSuccess: (url, member) => db.recordSourceSuccess(url, member),
    recordFailure: (url, error, category) => db.recordSourceFailure(url, error, category),
  }
}

/**
 * GET that returns the stored bytes. `fetch` would gunzip an object stored with
 * Content-Encoding: gzip, and so would GCS without the Accept-Encoding header.
 */
export function rawGet(url: string, headers: Record<string, string>, idleMs = 300_000): Promise<Response> {
  const get = url.startsWith('http:') ? httpGet : httpsGet
  return new Promise((resolve, reject) => {
    const req = get(url, { headers: { ...headers, 'accept-encoding': 'gzip' }, timeout: idleMs }, (res) => {
      const body = Readable.toWeb(res) as ReadableStream<Uint8Array>
      resolve(new Response(body, { status: res.statusCode ?? 502 }))
    })
    req.on('error', reject)
    // Same bound fetch's idle timeouts give the gateway path: a stalled download fails instead of hanging the run.
    req.on('timeout', () =>
      req.destroy(Object.assign(new Error(`no data for ${idleMs / 1000} s`), { name: 'TimeoutError' }))
    )
  })
}

/** A `GcsFetch` authenticated with Application Default Credentials, read-only scope. */
export async function adcFetch(): Promise<GcsFetch> {
  const { GoogleAuth } = await import('google-auth-library')
  const auth = new GoogleAuth({ scopes: 'https://www.googleapis.com/auth/devstorage.read_only' })
  // Missing, broken or expired credentials fail here with the fix, not inside the listing's retries.
  const login = (err: unknown): Error =>
    new Error(
      `Google credentials are missing or expired (${(err as Error).message}): run \`gcloud auth application-default login\``,
      { cause: err }
    )
  await auth.getClient().catch((err: unknown) => {
    throw login(err)
  })
  try {
    await auth.getRequestHeaders()
  } catch (err) {
    // Google answered: the login was refused. No answer: the network, which a new login does not fix.
    if ((err as { response?: unknown }).response != null) throw login(err)
    throw new Error(`could not reach Google to check the login: ${rootCause(err)}`, { cause: err })
  }
  return async (url) => {
    // Not just the token: ADC also adds x-goog-user-project when a quota project is configured.
    const headers = Object.fromEntries(await auth.getRequestHeaders(url))
    if (headers.authorization == null) throw new Error('Application Default Credentials gave no access token')
    return url.includes('alt=media') ? rawGet(url, headers) : fetch(url, { headers })
  }
}
