import { randomBytes } from 'node:crypto'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { Readable } from 'node:stream'
import { deriveGroupKey, type WriteTarget, writeTarget } from '@filoz/keysmith'
import { CarIndexedReader, CarReader } from '@ipld/car'
import * as fee from 'filecoin-encryption-envelope'
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { unixfsFileBytes } from '../../common/encryption.js'
import { ownerKeyResolver } from '../../common/group-key.js'
import { createCarFromStream } from '../../core/unixfs/car-builder.js'
import { MigrationDB } from '../../migrate/db.js'
import { normalizeMigrateOptions } from '../../migrate/migrate.js'
import { type PackedBin, sealedBinBuilder } from '../../migrate/pack-cars.js'
import { OWNER } from '../fixtures/group-key-grants.js'

const GROUP_KEY = '0x000102030405060708090a0b0c0d0e0f'

describe('backup --private', () => {
  let dir: string
  let target: WriteTarget
  beforeAll(async () => {
    const { groupKey, descriptor } = await deriveGroupKey(OWNER, { owner: OWNER.address, groupKeyId: GROUP_KEY })
    target = writeTarget(descriptor, groupKey)
  })
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'fp-private-'))
  })
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  async function member(name: string): Promise<{ cid: string; path: string }> {
    const bytes = Readable.toWeb(Readable.from([randomBytes(4096)])) as ReadableStream<Uint8Array>
    const car = await createCarFromStream(bytes, name, { tempDir: dir })
    return { cid: car.rootCid.toString(), path: car.carPath }
  }

  it('seals a pack as one single-root piece that opens to the same pack', async () => {
    const members = [await member('a'), await member('b')]
    const bin: PackedBin = { memberCids: members.map((m) => m.cid).sort(), totalRawSize: 0 }
    const paths = new Map(members.map((m) => [m.cid, m.path]))
    let staged = 0
    let peak = 0
    const built = await sealedBinBuilder(target)(bin, dir, paths, (d) => {
      staged += d
      peak = Math.max(peak, staged)
    })

    const sealed = await readFile(built.filePath)
    expect(staged).toBe(sealed.length)
    // Never a plain pack beside the sealed one: --max-staged-bytes leaves room for one assembly.
    expect(peak).toBe(sealed.length)
    expect((await readdir(dir)).sort()).toEqual(
      [built.filePath, ...members.map((m) => m.path)].map((f) => basename(f)).sort()
    )
    expect(built.assembledBytes).toBe(sealed.length)
    const [root, ...rest] = await (await CarReader.fromBytes(sealed)).getRoots()
    if (root == null || rest.length > 0) throw new Error('expected exactly one root')

    const blocks = await CarIndexedReader.fromFile(built.filePath)
    try {
      const envelope = Readable.toWeb(Readable.from(unixfsFileBytes(blocks, root))) as ReadableStream<Uint8Array>
      const packPath = join(dir, 'opened.car')
      await writeFile(packPath, Readable.fromWeb(envelope.pipeThrough(fee.decrypt(ownerKeyResolver(OWNER))) as never))
      const packRoots = await (await CarReader.fromBytes(await readFile(packPath))).getRoots()
      expect(packRoots.map(String).sort()).toEqual(bin.memberCids)
    } finally {
      await blocks.close()
    }
  })

  it('returns its bytes to the budget when the sealed file cannot be written', async () => {
    const only = await member('a')
    const bin: PackedBin = { memberCids: [only.cid], totalRawSize: 0 }
    let staged = 0
    // A file where the sealed CAR's directory should be.
    const build = sealedBinBuilder(target)(bin, only.path, new Map([[only.cid, only.path]]), (d) => {
      staged += d
    })
    await expect(build).rejects.toThrow()
    expect(staged).toBe(0)
  })

  it('implies --encrypt and takes one copy', () => {
    expect(normalizeMigrateOptions({ private: true, copies: '1' }, true)).toMatchObject({
      encrypt: true,
      private: true,
    })
    expect(() => normalizeMigrateOptions({ private: true }, true)).toThrow('--copies 1')
    expect(() => normalizeMigrateOptions({ private: true, copies: '1', egressProvider: 'beam' }, true)).toThrow('beam')
    expect(() => normalizeMigrateOptions({ private: true, copies: '1', gateway: ['https://gw'] })).toThrow('gs://')
  })

  it('refuses to continue a source in the other visibility', () => {
    const db = new MigrationDB(':memory:', 'test:0xabc:gs://bk/')
    try {
      db.recordSourceMode(GROUP_KEY, { private: true })
      db.addSources([{ url: 'gs://bk/a', size: 1, generation: 'g1', crc32c: null }], GROUP_KEY)
      db.addCids(['bafkreiaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'])
      expect(() => db.recordSourceMode(GROUP_KEY, { private: false })).toThrow('--private')
      expect(() => db.recordSourceMode(GROUP_KEY, { private: true })).not.toThrow()
    } finally {
      db.close()
    }
  })
})
