import { createWriteStream, existsSync } from 'node:fs'
import { link, mkdir, mkdtemp, rm, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { hasher } from '@filoz/synapse-core/piece'
import type * as fee from 'filecoin-encryption-envelope'
import { CID } from 'multiformats/cid'
import pc from 'picocolors'
import { CliFatal } from '../common/cli-errors.js'
import { decryptToDirectory, unsealPack } from '../common/encryption.js'
import { credentialKeyResolver } from '../common/group-key-grant.js'
import { type Authorizations, gatedDownload, ownProviderUrls, reasonOf } from '../common/ipfs-car-fetch.js'
import { extractUnixfs } from '../common/ipfs-get.js'
import { insideDir } from '../common/unixfs-car-unpack.js'
import { getDataDirectory } from '../config.js'
import { getNetworkSlug } from '../core/upload/index.js'
import { addressOf, privateAccessOf, readOnlySynapse } from '../get/get.js'
import { type CLIAuthOptions, getCLILogger, parseCLIAuth } from '../utils/cli-auth.js'
import { cancel, formatFileSize, intro, outro } from '../utils/cli-helpers.js'
import { log as cliLog } from '../utils/cli-logger.js'
import { MigrationDB } from './db.js'
import { parseGcsUrl } from './gcs.js'
import { migrateDbPath } from './migrate.js'

export interface PackedObject {
  /** The object's path under the source, e.g. `scans/a.tiff`. */
  name: string
  /** The root CID the object imported to. */
  cid: string
  encrypted: boolean
}

/**
 * Download the piece `pieceCid` to `dest` from the first of `providers` (PDP service URLs) whose
 * bytes hash to it. With `authorizations` it is a private piece, fetched from the gated path.
 */
export async function fetchPack(
  pieceCid: string,
  providers: string[],
  dest: string,
  { authorizations, fetch: doFetch = fetch }: { authorizations?: Authorizations; fetch?: typeof fetch } = {}
): Promise<void> {
  const reasons: string[] = []
  for (const base of providers) {
    try {
      const response =
        authorizations == null
          ? await doFetch(`${base}/piece/${pieceCid}`)
          : await gatedDownload(doFetch, base, pieceCid, authorizations, undefined)
      if (!response.ok || response.body == null) throw new Error(`HTTP ${response.status}`)
      const commitment = hasher()
      const hashing = new Transform({
        transform(chunk: Uint8Array, _encoding, done) {
          commitment.write(chunk)
          done(null, chunk)
        },
      })
      const body = Readable.fromWeb(response.body as import('node:stream/web').ReadableStream<Uint8Array>)
      await pipeline(body, hashing, createWriteStream(dest, { mode: 0o600 }))
      if (commitment.finalize().toString() !== pieceCid) throw new Error('the bytes do not match the piece CID')
      return
    } catch (error) {
      await rm(dest, { force: true })
      reasons.push(`${base}: ${reasonOf(error)}`)
    }
  }
  throw new Error(`could not download piece ${pieceCid} (${reasons.join('; ') || 'no provider holds it'})`)
}

export interface RestoreResult {
  restored: string[]
  /** Already at the target with the same size. */
  skipped: string[]
  failed: Array<{ name: string; reason: string }>
}

/**
 * Write each object held in the opened pack at `packPath` to `<outDir>/<name>`. A file already
 * there is never replaced: the same size is skipped, another size fails that object.
 */
export async function restoreFromPack(
  packPath: string,
  objects: PackedObject[],
  outDir: string,
  resolveKey: fee.KeyResolver
): Promise<RestoreResult> {
  await mkdir(outDir, { recursive: true, mode: 0o700 })
  // Inside outDir, so the final link never crosses a file system.
  const scratch = await mkdtemp(join(outDir, '.restore-'))
  const result: RestoreResult = { restored: [], skipped: [], failed: [] }
  try {
    for (const [i, object] of objects.entries()) {
      try {
        const root = CID.parse(object.cid)
        const into = join(scratch, String(i))
        const { path } = object.encrypted
          ? await decryptToDirectory(packPath, into, resolveKey, undefined, root)
          : await extractUnixfs(packPath, root, into)
        const target = insideDir(outDir, object.name)
        await mkdir(dirname(target), { recursive: true, mode: 0o700 })
        try {
          // link, not rename: it fails on an existing target instead of replacing it.
          await link(path, target)
          result.restored.push(object.name)
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
          // ponytail: same size counts as the same file; compare a content hash if that ever bites.
          if ((await stat(target)).size !== (await stat(path)).size) {
            throw new Error(`${target} exists with different content; move it away and re-run`)
          }
          result.skipped.push(object.name)
        }
      } catch (error) {
        result.failed.push({ name: object.name, reason: error instanceof Error ? error.message : String(error) })
      }
    }
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
  return result
}

export interface RestoreOptions {
  /** The state database `backup` wrote. */
  dbPath: string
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
}

/**
 * Restore the backed-up objects under `source` into `outDir`, one whole pack at a time. A pack
 * whose objects are all on disk already is not downloaded, so a re-run resumes.
 */
export async function runRestore(options: RestoreOptions): Promise<RestoreResult & { notBackedUp: number }> {
  const { dbPath, owner, source, outDir, log = () => undefined } = options
  if (!existsSync(dbPath)) {
    throw new Error(
      `no backup state at ${dbPath}: restore needs the state database from the machine that ran the backup; copy it here or pass --db`
    )
  }
  const { objects, notBackedUp, recorded } = MigrationDB.restorePlan(dbPath, owner, source)
  if (objects.length === 0) {
    const known = recorded.length === 0 ? 'none for this wallet and network' : recorded.join(', ')
    throw new Error(`no backed-up objects match ${source} in ${dbPath} (backups recorded there: ${known})`)
  }
  // Paths are relative to the folder the typed source ends in, as `aws s3 cp` and rclone do.
  const base = source.slice(0, source.lastIndexOf('/') + 1)
  const packs = Map.groupBy(objects, (object) => object.pieceCid)
  const bytes = objects.reduce((sum, object) => sum + object.size, 0)
  log(`Restoring ${objects.length} object(s), ${formatFileSize(bytes)}, from ${packs.size} pack(s) into ${outDir}`)

  const result: RestoreResult & { notBackedUp: number } = { restored: [], skipped: [], failed: [], notBackedUp }
  await mkdir(outDir, { recursive: true, mode: 0o700 })
  const scratch = await mkdtemp(join(outDir, '.restore-'))
  try {
    for (const [i, [pieceCid, rows]] of [...packs].entries()) {
      const members = rows.map((row) => ({
        name: row.url.slice(base.length),
        cid: row.cid,
        encrypted: row.encrypted === 1,
      }))
      // ponytail: a file already there counts as restored; restoreFromPack compares sizes once the pack is here.
      if (members.every((member) => existsSync(insideDir(outDir, member.name)))) {
        result.skipped.push(...members.map((member) => member.name))
        continue
      }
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
        await fetchPack(pieceCid, await options.providers(isPrivate), downloaded, {
          ...(authorizations != null && { authorizations }),
          ...(options.fetch != null && { fetch: options.fetch }),
        })
        if (isPrivate) {
          packPath = join(scratch, 'pack.car')
          await unsealPack(downloaded, packPath, options.resolveKey)
        }
        const packed = await restoreFromPack(packPath, members, outDir, options.resolveKey)
        result.restored.push(...packed.restored)
        result.skipped.push(...packed.skipped)
        result.failed.push(...packed.failed)
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error)
        result.failed.push(...members.map((member) => ({ name: member.name, reason })))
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

/** `restore <source> <output-dir>`: returns whether everything asked for is on disk. */
export async function runRestoreFromCli(
  source: string,
  outDir: string,
  options: CLIAuthOptions & { db?: string }
): Promise<boolean> {
  intro(pc.bold('Filecoin Pin Restore'))
  try {
    if (parseGcsUrl(source) == null) throw new Error(`restore reads gs:// backups; got ${source}`)
    const auth = parseCLIAuth(options)
    const logger = getCLILogger()
    const address = addressOf(auth)
    if (address == null) {
      throw new Error('restore needs the wallet that ran the backup: set PRIVATE_KEY, or log in with a session key')
    }
    const synapse = await readOnlySynapse(auth, address, logger)
    const result = await runRestore({
      dbPath: migrateDbPath(getDataDirectory(), options.db, true),
      owner: `${getNetworkSlug(synapse.chain)}:${address.toLowerCase()}:`,
      source,
      outDir,
      providers: (restricted) => ownProviderUrls(synapse, logger, restricted),
      resolveKey: credentialKeyResolver(auth),
      authorizations: privateAccessOf(auth, address, logger),
      log: (line) => cliLog.line(line),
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
  }
}
