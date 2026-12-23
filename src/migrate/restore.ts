import { createReadStream, createWriteStream, existsSync, rmSync } from 'node:fs'
import { link, mkdir, mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { hasher } from '@filoz/synapse-core/piece'
import { CarIndexedReader } from '@ipld/car'
import type * as fee from 'filecoin-encryption-envelope'
import { CID } from 'multiformats/cid'
import pc from 'picocolors'
import { CliFatal, EXIT_CODE_INCOMPLETE } from '../common/cli-errors.js'
import { decryptToDirectory, unsealPack } from '../common/encryption.js'
import { credentialKeyResolver } from '../common/group-key-grant.js'
import {
  type Authorizations,
  gatedDownload,
  guardBody,
  MAX_CAR_BYTES,
  ownProviderUrls,
  reasonOf,
} from '../common/ipfs-car-fetch.js'
import { extractUnixfs } from '../common/ipfs-get.js'
import { insideDir } from '../common/unixfs-car-unpack.js'
import { getDataDirectory } from '../config.js'
import { getNetworkSlug } from '../core/upload/index.js'
import { addressOf, privateAccessOf, readOnlySynapse } from '../get/get.js'
import { type CLIAuthOptions, getCLILogger, parseCLIAuth } from '../utils/cli-auth.js'
import { cancel, formatFileSize, intro, outro } from '../utils/cli-helpers.js'
import { log as cliLog } from '../utils/cli-logger.js'
import { MigrationDB, type RestoreRow } from './db.js'
import { parseGcsUrl } from './gcs.js'
import { migrateDbPath } from './migrate.js'
import { manifestPlan, readManifestPiece } from './store-manifest.js'

export interface PackedObject {
  /** The object's path under the source, e.g. `scans/a.tiff`. */
  name: string
  /** The root CID the object imported to. */
  cid: string
  encrypted: boolean
  /** The bucket's CRC32C of the backed-up bytes, when the listing gave one. */
  crc32c?: string | null | undefined
  /** The backed-up size in bytes; without it a file already there is compared to the restored size. */
  size?: number | undefined
}

const CRC32C_TABLE = Uint32Array.from({ length: 256 }, (_, n) => {
  let crc = n
  for (let bit = 0; bit < 8; bit++) crc = crc & 1 ? (crc >>> 1) ^ 0x82f63b78 : crc >>> 1
  return crc
})

/**
 * The CRC32C of the file at `path` as a GCS listing gives it: the big-endian checksum in base64.
 * ponytail: a byte at a time in JS, a few hundred MB/s; node:zlib has only CRC32, so swap in a
 * native CRC32C if checking a resumed restore gets slow.
 */
export async function fileCrc32c(path: string): Promise<string> {
  let crc = 0xffffffff
  for await (const chunk of createReadStream(path) as AsyncIterable<Buffer>) {
    for (const byte of chunk) crc = (CRC32C_TABLE[(crc ^ byte) & 0xff] ?? 0) ^ (crc >>> 8)
  }
  const checksum = Buffer.alloc(4)
  checksum.writeUInt32BE((crc ^ 0xffffffff) >>> 0)
  return checksum.toString('base64')
}

/**
 * Check the file already at `target` against the object that belongs there: resolves when it is
 * that object from an earlier run (by CRC32C when recorded, else by size), throws otherwise.
 * `written` holds the files this run wrote: finding one of them means two names are one file here.
 */
async function assertSameFile(
  target: string,
  written: Set<string>,
  crc32c: string | null | undefined,
  size: number
): Promise<void> {
  const info = await stat(target)
  if (written.has(`${info.dev}:${info.ino}`)) {
    throw new Error(
      `${target} was already written for another object in this restore; this file system treats the two names as one (they may differ only by case)`
    )
  }
  if (info.size !== size || (crc32c != null && (await fileCrc32c(target)) !== crc32c)) {
    throw new Error(`${target} exists with different content; move it away and re-run`)
  }
}

/**
 * Download the piece `pieceCid` to `dest` from the first of `providers` (PDP service URLs) whose
 * bytes hash to it. With `authorizations` it is a private piece, fetched from the gated path.
 * A provider that sends more than `maxBytes`, or nothing for 30 s, is dropped as `get` drops it.
 */
export async function fetchPack(
  pieceCid: string,
  providers: string[],
  dest: string,
  {
    authorizations,
    fetch: doFetch = fetch,
    maxBytes = MAX_CAR_BYTES,
  }: { authorizations?: Authorizations; fetch?: typeof fetch; maxBytes?: number } = {}
): Promise<void> {
  const reasons: string[] = []
  for (const base of providers) {
    const controller = new AbortController()
    try {
      const response =
        authorizations == null
          ? await doFetch(`${base}/piece/${pieceCid}`, { signal: controller.signal })
          : await gatedDownload(doFetch, base, pieceCid, authorizations, controller.signal)
      if (!response.ok || response.body == null) throw new Error(`HTTP ${response.status}`)
      const commitment = hasher()
      const hashing = new Transform({
        transform(chunk: Uint8Array, _encoding, done) {
          commitment.write(chunk)
          done(null, chunk)
        },
      })
      const body = Readable.fromWeb(response.body as import('node:stream/web').ReadableStream<Uint8Array>)
      await pipeline(body, guardBody(controller, maxBytes), hashing, createWriteStream(dest, { mode: 0o600 }))
      if (commitment.finalize().toString() !== pieceCid) throw new Error('the bytes do not match the piece CID')
      return
    } catch (error) {
      // Close the connection of a response that was refused before its body was read.
      controller.abort()
      await rm(dest, { force: true })
      reasons.push(`${base}: ${reasonOf(error)}`)
    }
  }
  throw new Error(`could not download piece ${pieceCid} (${reasons.join('; ') || 'no provider holds it'})`)
}

export interface RestoreResult {
  restored: string[]
  /** Already at the target with the same content. */
  skipped: string[]
  failed: Array<{ name: string; reason: string }>
}

/**
 * Write each object held in the opened pack at `packPath` to `<outDir>/<name>`. A file already
 * there is never replaced: one holding the object's content is skipped, anything else fails that
 * object, and so does a second object whose name lands on a file this run wrote (`written`, which
 * a caller restoring several packs shares between them). Work files go under `scratchIn`, which
 * must be on the file system of `outDir`.
 */
export async function restoreFromPack(
  packPath: string,
  objects: PackedObject[],
  outDir: string,
  resolveKey: fee.KeyResolver,
  { written = new Set<string>(), scratchIn = outDir }: { written?: Set<string>; scratchIn?: string } = {}
): Promise<RestoreResult> {
  await mkdir(outDir, { recursive: true, mode: 0o700 })
  // Inside outDir, so the final link never crosses a file system.
  const scratch = await mkdtemp(join(scratchIn, '.restore-'))
  const result: RestoreResult = { restored: [], skipped: [], failed: [] }
  let car: CarIndexedReader | undefined
  try {
    // Indexed once for every object: indexing reads the whole pack.
    car = await CarIndexedReader.fromFile(packPath)
    for (const [i, object] of objects.entries()) {
      try {
        const root = CID.parse(object.cid)
        const into = join(scratch, String(i))
        const { path } = object.encrypted
          ? await decryptToDirectory(car, into, resolveKey, undefined, root)
          : await extractUnixfs(car, root, into)
        const target = insideDir(outDir, object.name)
        await mkdir(dirname(target), { recursive: true, mode: 0o700 })
        const info = await stat(path)
        try {
          // link, not rename: it fails on an existing target instead of replacing it.
          await link(path, target)
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
          await assertSameFile(target, written, object.crc32c, object.size ?? info.size)
          result.skipped.push(object.name)
          continue
        }
        written.add(`${info.dev}:${info.ino}`)
        result.restored.push(object.name)
      } catch (error) {
        result.failed.push({ name: object.name, reason: error instanceof Error ? error.message : String(error) })
      }
    }
  } finally {
    await car?.close()
    await rm(scratch, { recursive: true, force: true })
  }
  return result
}

export interface RestoreOptions {
  /** The state database `backup` wrote. */
  dbPath: string
  /** Piece CID of the manifest `backup` stored: read instead of the state database. */
  manifest?: string | undefined
  /** `network:address:`, the owner's part of every scope in the database. */
  owner: string
  /** `gs://bucket/object`, or a prefix of the objects to restore. */
  source: string
  outDir: string
  /** PDP service URLs of the owner's data sets: the read-restricted ones when `restricted`. */
  providers: (restricted: boolean) => Promise<string[]>
  resolveKey: fee.KeyResolver
  /** For `--private` backups: how these credentials fetch a gated piece. */
  authorizations?: Authorizations | undefined
  fetch?: typeof fetch
  log?: (line: string) => void
  /** Gets the one work directory of the run (inside `outDir`) once it exists, so a signal handler can remove it. */
  onScratch?: (dir: string) => void
}

/**
 * Fetches manifest pieces from the owner's providers, each checked against its piece CID and opened
 * when sealed. The piece CID does not say whether the backup is private, so the gated path is tried
 * once the open one fails.
 */
function manifestFetcher(
  options: Pick<RestoreOptions, 'providers' | 'resolveKey' | 'authorizations' | 'fetch'>
): (pieceCid: string) => Promise<Uint8Array> {
  const { authorizations } = options
  const doFetch = options.fetch == null ? {} : { fetch: options.fetch }
  let gated = false
  return async (pieceCid) => {
    const dir = await mkdtemp(join(tmpdir(), 'filecoin-pin-manifest-'))
    const path = join(dir, 'piece')
    const download = async (): Promise<void> =>
      fetchPack(pieceCid, await options.providers(gated), path, {
        ...(gated && authorizations != null && { authorizations }),
        ...doFetch,
      })
    try {
      await download().catch(async (error: unknown) => {
        if (gated || authorizations == null) throw error
        gated = true
        await download().catch((again: unknown) => {
          throw new Error(`${reasonOf(error)}; as a private piece: ${reasonOf(again)}`, { cause: again })
        })
      })
      return await readManifestPiece(path, options.resolveKey)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }
}

/** The owner's providers, listed from the chain once for plain pieces and once for private ones. */
function listedOnce(list: RestoreOptions['providers']): RestoreOptions['providers'] {
  const listed = new Map<boolean, Promise<string[]>>()
  return (restricted) => {
    const providers = listed.get(restricted) ?? list(restricted)
    listed.set(restricted, providers)
    return providers
  }
}

type PlanOptions = Pick<
  RestoreOptions,
  'dbPath' | 'manifest' | 'owner' | 'source' | 'providers' | 'resolveKey' | 'authorizations' | 'fetch' | 'log'
>

/** The backed-up objects under `source`, from the stored manifest when one is given, else from the state database. */
export async function restorePlan(
  options: PlanOptions
): Promise<{ source: string; objects: RestoreRow[]; notBackedUp: number }> {
  const { dbPath, owner, log = () => undefined } = options
  const gcs = parseGcsUrl(options.source)
  if (gcs == null) throw new Error(`restore reads gs:// backups; got ${options.source}`)
  // As `backup` keys a source, the bucket always with its slash: `gs://bk` must not match `gs://bk-prod/`.
  const source = `gs://${gcs.bucket}/${gcs.prefix}`
  if (options.manifest == null && !existsSync(dbPath)) {
    throw new Error(
      `no backup state at ${dbPath}: restore needs the state database from the machine that ran the backup; copy it here, pass --db, or pass --manifest with the piece CID \`backup\` printed`
    )
  }
  const { objects, notBackedUp, recorded } =
    options.manifest == null
      ? MigrationDB.restorePlan(dbPath, owner, source)
      : await manifestPlan({
          pieceCid: options.manifest,
          owner,
          source,
          fetchPiece: manifestFetcher(options),
          log,
        })
  if (objects.length === 0) {
    const known = recorded.length === 0 ? 'none for this wallet and network' : recorded.join(', ')
    const place = options.manifest == null ? dbPath : `manifest ${options.manifest}`
    throw new Error(`no backed-up objects match ${source} in ${place} (backups recorded there: ${known})`)
  }
  return { source, objects, notBackedUp }
}

/** What `restore --list` prints for one object: a JSON object, or its CID, size and URL. */
export function listLine(row: RestoreRow, json: boolean): string {
  if (!json) return `${row.cid}\t${row.size ?? '?'}\t${row.url}`
  const { url, cid, size, crc32c, pieceCid, deletedAt } = row
  return JSON.stringify({
    url,
    cid,
    size,
    crc32c,
    pieceCid,
    encrypted: row.encrypted === 1,
    private: row.private === 1,
    stale: row.stale === 1,
    deletedAt,
  })
}

/**
 * Restore the backed-up objects under `source` into `outDir`, one whole pack at a time. A pack
 * whose objects are all on disk already is not downloaded, so a re-run resumes.
 */
export async function runRestore(options: RestoreOptions): Promise<RestoreResult & { notBackedUp: number }> {
  const { outDir, log = () => undefined } = options
  const providersOf = listedOnce(options.providers)
  const { source, objects, notBackedUp } = await restorePlan({ ...options, providers: providersOf })
  // Paths are relative to the folder the typed source ends in, as `aws s3 cp` and rclone do.
  const base = source.slice(0, source.lastIndexOf('/') + 1)
  const packs = Map.groupBy(objects, (object) => object.pieceCid)
  const bytes = objects.reduce((sum, object) => sum + (object.size ?? 0), 0)
  log(`Restoring ${objects.length} object(s), ${formatFileSize(bytes)}, from ${packs.size} pack(s) into ${outDir}`)

  const result: RestoreResult & { notBackedUp: number } = { restored: [], skipped: [], failed: [], notBackedUp }
  const fail = (name: string, error: unknown): void => {
    result.failed.push({ name, reason: error instanceof Error ? error.message : String(error) })
  }
  // The files this run wrote, to tell a second name for one of them from a file an earlier run left.
  const written = new Set<string>()
  await mkdir(outDir, { recursive: true, mode: 0o700 })
  const scratch = await mkdtemp(join(outDir, '.restore-'))
  options.onScratch?.(scratch)
  try {
    for (const [i, [pieceCid, rows]] of [...packs].entries()) {
      // What this pack still has to give: not the objects already on disk, nor those with nowhere to go.
      const members: PackedObject[] = []
      for (const row of rows) {
        const name = row.url.slice(base.length)
        const stale = row.stale === 1
        try {
          const target = insideDir(outDir, name)
          if (stale) {
            log(`Warning: ${name} changed in the bucket after its last backup; restoring the backed-up version`)
          }
          if (row.deletedAt != null) {
            log(`Warning: ${name} is no longer in the bucket; restoring its last backed-up version`)
          }
          // Without a recorded size the file is checked against the pack instead.
          if (row.size != null && existsSync(target)) {
            await assertSameFile(target, written, row.crc32c, row.size)
            result.skipped.push(name)
            continue
          }
          members.push({
            name,
            cid: row.cid,
            encrypted: row.encrypted === 1,
            ...(row.size != null && { crc32c: row.crc32c, size: row.size }),
          })
        } catch (error) {
          fail(name, error)
        }
      }
      if (members.length === 0) continue
      log(`pack ${i + 1}/${packs.size}: downloading ${pieceCid} (${members.length} object(s))`)
      const isPrivate = rows[0]?.private === 1
      const downloaded = join(scratch, 'download')
      let packPath = downloaded
      try {
        const authorizations = isPrivate ? options.authorizations : undefined
        if (isPrivate && authorizations == null) {
          throw new Error(
            'a private backup needs the owner wallet (PRIVATE_KEY) or a session key holding its group key Grant (`filecoin-pin login --group <group>`)'
          )
        }
        await fetchPack(pieceCid, await providersOf(isPrivate), downloaded, {
          ...(authorizations != null && { authorizations }),
          ...(options.fetch != null && { fetch: options.fetch }),
        })
        if (isPrivate) {
          packPath = join(scratch, 'pack.car')
          await unsealPack(downloaded, packPath, options.resolveKey)
        }
        const packed = await restoreFromPack(packPath, members, outDir, options.resolveKey, {
          written,
          scratchIn: scratch,
        })
        // One at a time: spreading a pack of 100k+ small objects into push() overflows the call stack.
        for (const name of packed.restored) result.restored.push(name)
        for (const name of packed.skipped) result.skipped.push(name)
        for (const failure of packed.failed) result.failed.push(failure)
      } catch (error) {
        for (const member of members) fail(member.name, error)
      } finally {
        await rm(downloaded, { force: true })
        await rm(packPath, { force: true })
      }
    }
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
  return result
}

type CliRestoreOptions = CLIAuthOptions & { db?: string; manifest?: string }

async function planOptions(source: string, options: CliRestoreOptions): Promise<PlanOptions> {
  if (parseGcsUrl(source) == null) throw new Error(`restore reads gs:// backups; got ${source}`)
  const auth = parseCLIAuth(options)
  const logger = getCLILogger()
  const address = addressOf(auth)
  if (address == null) {
    throw new Error('restore needs the wallet that ran the backup: set PRIVATE_KEY, or log in with a session key')
  }
  const synapse = await readOnlySynapse(auth, address, logger)
  return {
    dbPath: migrateDbPath(getDataDirectory(), options.db, true),
    owner: `${getNetworkSlug(synapse.chain)}:${address.toLowerCase()}:`,
    manifest: options.manifest,
    source,
    providers: (restricted) => ownProviderUrls(synapse, logger, restricted),
    resolveKey: credentialKeyResolver(auth),
    authorizations: privateAccessOf(auth, address, logger),
  }
}

/** `restore <source> --list`: one line per object on stdout and nothing else, so it can be piped. */
export async function runRestoreList(source: string, options: CliRestoreOptions & { json?: boolean }): Promise<void> {
  const plan = await planOptions(source, options)
  const { objects, notBackedUp } = await restorePlan({
    ...plan,
    providers: listedOnce(plan.providers),
    log: (line) => console.error(line),
  })
  for (const row of objects) console.log(listLine(row, options.json === true))
  if (notBackedUp > 0) console.error(`${notBackedUp} matching object(s) were never backed up`)
}

/** `restore <source> <output-dir>`: returns whether everything asked for is on disk. */
export async function runRestoreFromCli(source: string, outDir: string, options: CliRestoreOptions): Promise<boolean> {
  intro(pc.bold('Filecoin Pin Restore'))
  let scratch: string | undefined
  // Ctrl-C, kill and a closed terminal end the process before any `finally` runs, which would
  // leave the downloaded pack, and maybe a decrypted object, in the output directory.
  const onSignal = (): void => {
    try {
      if (scratch != null) rmSync(scratch, { recursive: true, force: true })
    } catch {
      // Exit anyway: a cleanup error must never keep the process alive.
    }
    process.exit(EXIT_CODE_INCOMPLETE)
  }
  const cleanupSignals = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const
  for (const signal of cleanupSignals) process.once(signal, onSignal)
  try {
    const result = await runRestore({
      ...(await planOptions(source, options)),
      outDir,
      log: (line) => cliLog.line(line),
      onScratch: (dir) => {
        scratch = dir
      },
    })
    for (const { name, reason } of result.failed) cliLog.line(`Failed: ${name}: ${reason}`)
    if (result.notBackedUp > 0) cliLog.line(`${result.notBackedUp} matching object(s) were never backed up`)
    cliLog.line(
      `Restore summary: ${result.restored.length} restored, ${result.skipped.length} skipped, ${result.failed.length} failed`
    )
    const complete = result.failed.length === 0 && result.notBackedUp === 0
    outro(complete ? `Saved to ${outDir}` : 'Restore finished with objects missing; see the summary above')
    return complete
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    cancel(`Restore failed: ${message}`)
    throw new CliFatal(message)
  } finally {
    for (const signal of cleanupSignals) process.off(signal, onSignal)
  }
}
