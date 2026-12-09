/**
 * Google Cloud Storage source: list a bucket over the JSON API and import
 * each object as a single UnixFS file (same profile as `add`), staged as a
 * member CAR for the packing pipeline. Read-only access is enough.
 */

import { createReadStream } from 'node:fs'
import { unlink } from 'node:fs/promises'
import { get as httpGet } from 'node:http'
import { get as httpsGet } from 'node:https'
import { Readable } from 'node:stream'
import { createCarFromStream } from '../core/unixfs/car-builder.js'
import type { MigrationDB } from './db.js'
import { categoryForFetchError, categoryForStatus, rootCause, StagingError } from './gateway.js'
import type { MemberSource } from './run-migrate.js'
import { type StagedMember, type VerifyCarOptions, verifyCarStream } from './verify-car.js'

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

/** One listing page, retried on 408, 429, 5xx and network errors. */
async function listPage(url: string, source: { bucket: string; prefix: string }, fetchFn: GcsFetch): Promise<Response> {
  const where = `gs://${source.bucket}/${source.prefix}`
  for (let attempt = 1; ; attempt++) {
    const res = await fetchFn(url).catch((err: unknown) => {
      if (attempt < LIST_ATTEMPTS) return null
      throw new Error(`listing ${where} failed: ${rootCause(err)}`, { cause: err })
    })
    if (res?.ok) return res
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
    const res = await listPage(`${API}/b/${encodeURIComponent(source.bucket)}/o?${params}`, source, fetchFn)
    const page = (await res.json()) as {
      items?: Array<{ name: string; size: string; generation: string; crc32c?: string }>
      nextPageToken?: string
    }
    yield (page.items ?? [])
      // A console "folder" is an empty object named `.../`; it holds no data to back up.
      .filter((item) => !(item.name.endsWith('/') && item.size === '0'))
      .map((item) => ({
        url: `${root}${item.name}`,
        size: Number(item.size),
        generation: item.generation,
        crc32c: item.crc32c ?? null,
      }))
    pageToken = page.nextPageToken
  } while (pageToken != null)
}

/** Whether the prefix lists anything, in one small request. */
export async function gcsHasObjects(source: { bucket: string; prefix: string }, fetchFn: GcsFetch): Promise<boolean> {
  const params = new URLSearchParams({ prefix: source.prefix, fields: 'items(name),nextPageToken', maxResults: '1' })
  const res = await listPage(`${API}/b/${encodeURIComponent(source.bucket)}/o?${params}`, source, fetchFn)
  const page = (await res.json()) as { items?: unknown[]; nextPageToken?: string }
  return (page.items?.length ?? 0) > 0 || page.nextPageToken != null
}

/** Upper bound on an object's member CAR: header, plus a CID and length per 1 MiB leaf and a root link for each. */
export const carBytesBound = (size: number): number => size + 128 * (Math.ceil(size / 2 ** 20) + 1)

const noopSink = { write: async () => undefined, end: async () => undefined }

/**
 * Download one object and import it into a member CAR under `memberDir`.
 * Bytes count against the staging budget as they stream in; the CAR is then
 * hashed (piece commitment, sha256) in a second local pass.
 */
export async function stageGcsObject(
  url: string,
  memberDir: string,
  opts: VerifyCarOptions,
  fetchFn: GcsFetch,
  generation: string
): Promise<StagedMember> {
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

  let counted = 0
  const count = (delta: number): void => {
    counted += delta
    opts.onBytes?.(delta)
  }
  const reader = res.body.getReader()
  // Wrap network errors here, where they are told apart from local disk errors in the import.
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const next = await reader.read().catch((err: unknown) => {
        throw new StagingError(`${url}: ${rootCause(err)}`, categoryForFetchError(err), { cause: err })
      })
      if (next.done) return controller.close()
      count(next.value.length)
      controller.enqueue(next.value)
    },
    cancel: (reason) => reader.cancel(reason),
  })
  let carPath: string | undefined
  try {
    const car = await createCarFromStream(body, name, { tempDir: memberDir })
    carPath = car.carPath
    const verified = await verifyCarStream(
      Readable.toWeb(createReadStream(carPath)) as ReadableStream<Uint8Array>,
      car.rootCid,
      noopSink
    )
    count(verified.rawSize - counted)
    return {
      cid: car.rootCid.toString(),
      pieceCid: verified.pieceCid,
      rawSize: verified.rawSize,
      gateway: 'gcs',
      url,
      memberCarPath: carPath,
      memberSha256: verified.sha256,
    }
  } catch (err) {
    if (carPath != null) await unlink(carPath).catch(() => undefined)
    if (counted !== 0) opts.onBytes?.(-counted)
    throw err
  }
}

/** Member source over objects registered with `db.addSources`. */
export function gcsSource(db: MigrationDB, fetchFn: GcsFetch): MemberSource {
  return {
    pending: () => {
      // After the startup sweep, which can return an old version's piece to pending.
      db.dropOrphanedSourcePieces()
      return db.pendingSources()
    },
    size: (url) => carBytesBound(db.sourceSize(url)),
    stage: (url, memberDir, opts) => stageGcsObject(url, memberDir, opts, fetchFn, db.sourceGeneration(url)),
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
  return async (url) => {
    // Not just the token: ADC also adds x-goog-user-project when a quota project is configured.
    const headers = Object.fromEntries(await auth.getRequestHeaders(url))
    if (headers.authorization == null) throw new Error('Application Default Credentials gave no access token')
    return url.includes('alt=media') ? rawGet(url, headers) : fetch(url, { headers })
  }
}
