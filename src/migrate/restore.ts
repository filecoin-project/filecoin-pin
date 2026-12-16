import { createWriteStream } from 'node:fs'
import { link, mkdir, mkdtemp, rm, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { hasher } from '@filoz/synapse-core/piece'
import type * as fee from 'filecoin-encryption-envelope'
import { CID } from 'multiformats/cid'
import { decryptToDirectory } from '../common/encryption.js'
import { type Authorizations, gatedDownload, reasonOf } from '../common/ipfs-car-fetch.js'
import { extractUnixfs } from '../common/ipfs-get.js'
import { insideDir } from '../common/unixfs-car-unpack.js'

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
