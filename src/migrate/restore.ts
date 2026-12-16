import { mkdir, mkdtemp, rename, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type * as fee from 'filecoin-encryption-envelope'
import { CID } from 'multiformats/cid'
import { decryptToDirectory } from '../common/encryption.js'
import { extractUnixfs } from '../common/ipfs-get.js'
import { insideDir } from '../common/unixfs-car-unpack.js'

export interface PackedObject {
  /** The object's path under the source, e.g. `scans/a.tiff`. */
  name: string
  /** The root CID the object imported to. */
  cid: string
  encrypted: boolean
}

/** Write each object held in the opened pack at `packPath` to `<outDir>/<name>`, replacing a file already there. */
export async function restoreFromPack(
  packPath: string,
  objects: PackedObject[],
  outDir: string,
  resolveKey: fee.KeyResolver
): Promise<void> {
  await mkdir(outDir, { recursive: true, mode: 0o700 })
  // Inside outDir, so the final rename never crosses a file system.
  const scratch = await mkdtemp(join(outDir, '.restore-'))
  try {
    for (const [i, object] of objects.entries()) {
      const root = CID.parse(object.cid)
      const into = join(scratch, String(i))
      const { path } = object.encrypted
        ? await decryptToDirectory(packPath, into, resolveKey, undefined, root)
        : await extractUnixfs(packPath, root, into)
      const target = insideDir(outDir, object.name)
      await mkdir(dirname(target), { recursive: true, mode: 0o700 })
      await rename(path, target)
    }
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
}
