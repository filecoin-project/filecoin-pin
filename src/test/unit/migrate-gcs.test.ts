import { createHash, randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { gzipSync } from 'node:zlib'
import { deriveGroupKey, type WriteTarget, writeTarget } from '@filoz/keysmith'
import { CarIndexedReader } from '@ipld/car'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { decryptToDirectory, unsealPack } from '../../common/encryption.js'
import { ownerKeyResolver } from '../../common/group-key.js'
import { createCarFromPath } from '../../core/unixfs/car-builder.js'
import { MigrationDB } from '../../migrate/db.js'
import {
  adcFetch,
  carBytesBound,
  type GcsFetch,
  type GcsObject,
  gcsHasObjects,
  gcsSource,
  listGcsObjects,
  parseGcsUrl,
  rawGet,
  stageGcsObject,
} from '../../migrate/gcs.js'
import { sourceGroupKeyId } from '../../migrate/migrate.js'
import { buildOneBin, sealedBinBuilder } from '../../migrate/pack-cars.js'
import { fetchPack, fileCrc32c, listLine, restoreFromPack, restorePlan, runRestore } from '../../migrate/restore.js'
import { storeManifest } from '../../migrate/store-manifest.js'
import { GROUP_KEY, OWNER } from '../fixtures/group-key-grants.js'

const adc = vi.hoisted(() => ({
  headers: { authorization: 'Bearer token' } as Record<string, string>,
  loadError: undefined as Error | undefined,
  headersError: undefined as Error | undefined,
}))
vi.mock('google-auth-library', () => ({
  GoogleAuth: class {
    getClient = async () => {
      if (adc.loadError != null) throw adc.loadError
    }
    getRequestHeaders = async () => {
      if (adc.headersError != null) throw adc.headersError
      return new Headers(adc.headers)
    }
  },
}))

const MEMBER = {
  pieceCid: 'bafkzcibpiece',
  rawSize: 100,
  gateway: 'gcs',
  url: 'gs://b/a.pdf',
  memberCarPath: '/tmp/a.car',
  memberSha256: 'aa'.repeat(32),
}

/** A fake JSON API: listing pages of `pageSize`, media reads by object name. */
function fakeBucket(objects: Record<string, Uint8Array<ArrayBuffer>>, pageSize = 2): GcsFetch {
  const names = Object.keys(objects).sort()
  return async (url) => {
    const u = new URL(url)
    const media = u.pathname.match(/^\/storage\/v1\/b\/([^/]+)\/o\/(.+)$/)
    if (media != null) {
      const bytes = objects[decodeURIComponent(media[2] ?? '')]
      return bytes == null ? new Response('missing', { status: 404 }) : new Response(bytes)
    }
    const prefix = u.searchParams.get('prefix') ?? ''
    const offset = u.searchParams.get('startOffset') ?? ''
    const size = Number(u.searchParams.get('maxResults') ?? pageSize)
    const matching = names.filter((n) => n.startsWith(prefix) && n >= offset)
    const start = Number(u.searchParams.get('pageToken') ?? 0)
    const page = matching.slice(start, start + size)
    const next = start + size < matching.length ? String(start + size) : undefined
    return Response.json({
      items: page.map((name) => ({
        name,
        size: String(objects[name]?.length),
        generation: `gen-${name}`,
        ...(!name.startsWith('cmek-') && { crc32c: `crc-${name}` }),
      })),
      ...(next != null && { nextPageToken: next }),
    })
  }
}

async function listPages(source: { bucket: string; prefix: string }, fetchFn: GcsFetch, after?: string) {
  const pages: GcsObject[][] = []
  for await (const page of listGcsObjects(source, fetchFn, after)) pages.push(page)
  return pages
}
const listAll = async (source: { bucket: string; prefix: string }, fetchFn: GcsFetch) =>
  (await listPages(source, fetchFn)).flat()

/** A complete listing of `objects`. */
function list(db: MigrationDB, objects: Parameters<MigrationDB['addSources']>[0]): void {
  db.addSources(objects)
  db.finishListing()
}

describe('parseGcsUrl', () => {
  it('splits a gs:// URL into bucket and prefix', () => {
    expect(parseGcsUrl('gs://county-a')).toEqual({ bucket: 'county-a', prefix: '' })
    expect(parseGcsUrl('gs://county-a/scans/2024/')).toEqual({ bucket: 'county-a', prefix: 'scans/2024/' })
  })

  it('keeps line separators in an object name', () => {
    expect(parseGcsUrl('gs://county-a/a\u2028b')).toEqual({ bucket: 'county-a', prefix: 'a\u2028b' })
  })

  it('returns null for anything else, so the argument reads as a CID list file', () => {
    expect(parseGcsUrl('cids.txt')).toBeNull()
    expect(parseGcsUrl('s3://bucket')).toBeNull()
  })
})

describe('listGcsObjects', () => {
  it('follows page tokens and keeps the prefix', async () => {
    const enc = new TextEncoder()
    const bucket = fakeBucket({
      'a/1': enc.encode('1'),
      'a/2': enc.encode('22'),
      'a/3': enc.encode('333'),
      b: enc.encode('x'),
    })
    const objects = await listAll({ bucket: 'bk', prefix: 'a/' }, bucket)
    expect(objects).toEqual([
      { url: 'gs://bk/a/1', size: 1, generation: 'gen-a/1', crc32c: 'crc-a/1' },
      { url: 'gs://bk/a/2', size: 2, generation: 'gen-a/2', crc32c: 'crc-a/2' },
      { url: 'gs://bk/a/3', size: 3, generation: 'gen-a/3', crc32c: 'crc-a/3' },
    ])
  })

  it('skips empty folder placeholders, which import under the upload floor', async () => {
    const bucket = fakeBucket({ 'scans/': new Uint8Array(0), 'scans/a': new Uint8Array(1), empty: new Uint8Array(0) })
    const objects = await listAll({ bucket: 'bk', prefix: '' }, bucket)
    expect(objects.map((o) => o.url)).toEqual(['gs://bk/empty', 'gs://bk/scans/a'])
  })

  it('does not count an empty folder placeholder as an object', async () => {
    const folder = { 'scans/': new Uint8Array(0) }
    expect(await gcsHasObjects({ bucket: 'bk', prefix: '' }, fakeBucket(folder))).toBe(false)
    const behind = fakeBucket({ ...folder, 'scans/a': new Uint8Array(1) })
    expect(await gcsHasObjects({ bucket: 'bk', prefix: '' }, behind)).toBe(true)
  })

  it('resumes at the given object without asking for the pages before it', async () => {
    const one = new Uint8Array(1)
    const bucket = fakeBucket({ a: one, b: one, c: one, d: one, e: one })
    const offsets: Array<string | null> = []
    const counted: GcsFetch = (url) => {
      offsets.push(new URL(url).searchParams.get('startOffset'))
      return bucket(url)
    }
    const pages = await listPages({ bucket: 'bk', prefix: '' }, counted, 'gs://bk/c')
    expect(pages.map((page) => page.map((o) => o.url))).toEqual([['gs://bk/c', 'gs://bk/d'], ['gs://bk/e']])
    expect(offsets).toEqual(['c', 'c'])
  })

  it('reports the API error message, not the whole JSON body', async () => {
    const body = JSON.stringify({ error: { code: 403, message: 'no storage.objects.list access', errors: [{}] } })
    const refused: GcsFetch = async () => new Response(body, { status: 403 })
    await expect(listAll({ bucket: 'bk', prefix: '' }, refused)).rejects.toThrow(
      /^listing gs:\/\/bk\/ failed: HTTP 403 no storage.objects.list access$/
    )
  })

  it('names the bucket when the listing is refused', async () => {
    const refused: GcsFetch = async () => new Response('denied', { status: 403 })
    await expect(listAll({ bucket: 'bk', prefix: '' }, refused)).rejects.toThrow(/gs:\/\/bk.*403/)
  })

  it('retries a listing page that failed with a server error', async () => {
    const bucket = fakeBucket({ a: new Uint8Array(1), b: new Uint8Array(1), c: new Uint8Array(1) })
    let calls = 0
    const flaky: GcsFetch = async (url) => (++calls === 2 ? new Response('busy', { status: 503 }) : bucket(url))
    vi.useFakeTimers()
    try {
      const listing = listAll({ bucket: 'bk', prefix: '' }, flaky)
      await vi.runAllTimersAsync()
      expect((await listing).map((o) => o.url)).toEqual(['gs://bk/a', 'gs://bk/b', 'gs://bk/c'])
    } finally {
      vi.useRealTimers()
    }
  })

  it.each([403, 404])('fails a %i listing on the first attempt', async (status) => {
    let calls = 0
    const refused: GcsFetch = async () => {
      calls++
      return new Response('no', { status })
    }
    await expect(listAll({ bucket: 'bk', prefix: '' }, refused)).rejects.toThrow(new RegExp(`HTTP ${status}`))
    expect(calls).toBe(1)
  })

  it('retries a 408 and waits the Retry-After it was given', async () => {
    const bucket = fakeBucket({ a: new Uint8Array(1) })
    let calls = 0
    const slow: GcsFetch = async (url) =>
      ++calls === 1 ? new Response('slow', { status: 408, headers: { 'retry-after': '7' } }) : bucket(url)
    vi.useFakeTimers()
    try {
      const listing = listAll({ bucket: 'bk', prefix: '' }, slow)
      await vi.advanceTimersByTimeAsync(6999)
      expect(calls).toBe(1)
      await vi.advanceTimersByTimeAsync(1)
      expect((await listing).map((o) => o.url)).toEqual(['gs://bk/a'])
    } finally {
      vi.useRealTimers()
    }
  })

  it('names the bucket when the listing cannot connect', async () => {
    let calls = 0
    const unreachable: GcsFetch = async () => {
      calls++
      throw new TypeError('fetch failed', { cause: Object.assign(new Error('reset'), { code: 'ECONNRESET' }) })
    }
    vi.useFakeTimers()
    try {
      const listing = expect(listAll({ bucket: 'bk', prefix: 'p/' }, unreachable)).rejects.toThrow(
        /^listing gs:\/\/bk\/p\/ failed: ECONNRESET$/
      )
      await vi.runAllTimersAsync()
      await listing
      expect(calls).toBe(5)
    } finally {
      vi.useRealTimers()
    }
  })

  it('gives up on a 429 that never clears after five attempts', async () => {
    let calls = 0
    const throttled: GcsFetch = async () => {
      calls++
      return new Response('slow down', { status: 429 })
    }
    vi.useFakeTimers()
    try {
      const listing = expect(listAll({ bucket: 'bk', prefix: '' }, throttled)).rejects.toThrow(/HTTP 429/)
      await vi.runAllTimersAsync()
      await listing
      expect(calls).toBe(5)
    } finally {
      vi.useRealTimers()
    }
  })

  it('retries a page whose body is cut off mid-read', async () => {
    const bucket = fakeBucket({ a: new Uint8Array(1) })
    let calls = 0
    const cut: GcsFetch = async (url) => {
      if (++calls > 1) return bucket(url)
      const body = new ReadableStream({ start: (c) => c.error(new TypeError('terminated')) })
      return new Response(body, { status: 200 })
    }
    vi.useFakeTimers()
    try {
      const listing = listAll({ bucket: 'bk', prefix: '' }, cut)
      await vi.runAllTimersAsync()
      expect((await listing).map((o) => o.url)).toEqual(['gs://bk/a'])
    } finally {
      vi.useRealTimers()
    }
  })

  it('names the gcloud login when the saved Google login has expired', async () => {
    // What google-auth-library throws for a revoked refresh token: an HTTP 400 answer.
    adc.headersError = Object.assign(new Error('invalid_grant'), { code: 400, response: { status: 400 } })
    try {
      await expect(adcFetch()).rejects.toThrow(/expired \(invalid_grant\): run `gcloud auth application-default login`/)
    } finally {
      adc.headersError = undefined
    }
  })

  it('reports an unreachable token endpoint as a network failure, without the login advice', async () => {
    adc.headersError = Object.assign(new Error('request to https://oauth2.googleapis.com/token failed'), {
      code: 'ECONNREFUSED',
    })
    try {
      const error = await adcFetch().catch((err: Error) => err)
      expect(String(error)).toMatch(/could not reach Google to check the login: ECONNREFUSED/)
      expect(String(error)).not.toMatch(/gcloud auth/)
    } finally {
      adc.headersError = undefined
    }
  })

  it('fails before any request when Application Default Credentials cannot load', async () => {
    adc.loadError = new Error('Could not load the default credentials')
    try {
      await expect(adcFetch()).rejects.toThrow(/Could not load the default credentials/)
    } finally {
      adc.loadError = undefined
    }
  })

  it('lists an object that has no crc32c, as CMEK-encrypted objects do', async () => {
    const bucket = fakeBucket({ 'cmek-1': new Uint8Array(4) })
    expect(await listAll({ bucket: 'bk', prefix: '' }, bucket)).toEqual([
      { url: 'gs://bk/cmek-1', size: 4, generation: 'gen-cmek-1', crc32c: null },
    ])
  })
})

describe('stageGcsObject', () => {
  let dir: string
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'fp-gcs-'))
  })
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it('stages no more than the reservation bound for an object of the listed size', async () => {
    for (const size of [0, 1, 2 ** 20, 2 ** 20 + 1, 3 * 2 ** 20 + 7]) {
      let counted = 0
      await stageGcsObject(
        'gs://bk/x',
        dir,
        { onBytes: (d) => (counted += d) },
        fakeBucket({ x: randomBytes(size) }),
        'g1'
      )
      expect(counted).toBeLessThanOrEqual(carBytesBound(size))
    }
  })

  it('imports an object to the same root CID `add` gives the same bytes', async () => {
    const bytes = new Uint8Array(3 * 1024 * 1024).map((_, i) => i % 251)
    const local = join(dir, 'scan.tiff')
    await writeFile(local, bytes)
    const added = await createCarFromPath(local, { tempDir: dir })
    const bucket = fakeBucket({ 'scans/scan.tiff': bytes })

    let counted = 0
    const member = await stageGcsObject(
      'gs://bk/scans/scan.tiff',
      dir,
      { onBytes: (d) => (counted += d) },
      bucket,
      'g1'
    )

    expect(member.cid).toBe(added.rootCid.toString())
    expect(member.url).toBe('gs://bk/scans/scan.tiff')
    expect(member.rawSize).toBe((await readFile(member.memberCarPath)).length)
    expect(counted).toBe(member.rawSize)
  })

  it('hashes the built CAR once for resume and skips the member commitment nothing reads', async () => {
    const member = await stageGcsObject('gs://bk/a', dir, {}, fakeBucket({ a: randomBytes(3 * 2 ** 20) }), 'g1')
    const onDisk = await readFile(member.memberCarPath)
    expect(member.memberSha256).toBe(createHash('sha256').update(onDisk).digest('hex'))
    expect(member.pieceCid).toBeNull()
  })

  /** A bucket whose one object streams `chunks`, then errors when `fail` is set. */
  function streamingBucket(chunks: Uint8Array[], onPull: () => void, fail = false): GcsFetch {
    return async () => {
      let i = 0
      return new Response(
        new ReadableStream<Uint8Array>({
          pull(controller) {
            onPull()
            const chunk = chunks[i++]
            if (chunk != null) controller.enqueue(chunk)
            else if (fail) controller.error(new Error('connection reset'))
            else controller.close()
          },
        })
      )
    }
  }

  it('counts bytes while the import is still reading the object', async () => {
    let counted = 0
    const countedAtPull: number[] = []
    const chunks = [new Uint8Array(1000).fill(1), new Uint8Array(1000).fill(2)]
    const bucket = streamingBucket(chunks, () => countedAtPull.push(counted))
    await stageGcsObject('gs://bk/a', dir, { onBytes: (d) => (counted += d) }, bucket, 'g1')
    expect(countedAtPull.at(-1)).toBeGreaterThan(0)
  })

  it('frees its bytes and its temp CAR when the import fails', async () => {
    let counted = 0
    const bucket = streamingBucket([new Uint8Array(3 * 1024 * 1024).fill(7)], () => undefined, true)
    await expect(stageGcsObject('gs://bk/a', dir, { onBytes: (d) => (counted += d) }, bucket, 'g1')).rejects.toThrow(
      /connection reset/
    )
    expect(counted).toBe(0)
    expect(await readdir(dir)).toEqual([])
  })

  it('stops the import as soon as the budget refuses more bytes', async () => {
    let counted = 0
    let pulls = 0
    const chunks = Array.from({ length: 10 }, () => new Uint8Array(1000))
    const bucket = streamingBucket(chunks, () => pulls++)
    const onBytes = (d: number): void => {
      counted += d
      if (d > 0 && counted > 2500) throw new Error('budget exhausted')
    }
    await expect(stageGcsObject('gs://bk/a', dir, { onBytes }, bucket, 'g1')).rejects.toThrow(/budget exhausted/)
    expect(pulls).toBeLessThan(10)
    expect(counted).toBe(0)
    expect(await readdir(dir)).toEqual([])
  })

  it('downloads the generation that was listed, not whatever is current', async () => {
    const requested: string[] = []
    const bucket: GcsFetch = async (url) => {
      requested.push(url)
      return new Response(new Uint8Array(8))
    }
    await stageGcsObject('gs://bk/a', dir, {}, bucket, '1700000000000001')
    expect(new URL(requested[0] ?? '').searchParams.get('generation')).toBe('1700000000000001')
  })

  it('fails as source_not_found when the object is gone', async () => {
    const bucket = fakeBucket({})
    await expect(stageGcsObject('gs://bk/gone', dir, {}, bucket, 'g1')).rejects.toMatchObject({
      category: 'source_not_found',
    })
  })
})

describe('stageGcsObject with --encrypt', () => {
  let dir: string
  let target: WriteTarget
  beforeAll(async () => {
    const { groupKey: kk, descriptor } = await deriveGroupKey(OWNER, { owner: OWNER.address, groupKeyId: GROUP_KEY })
    target = writeTarget(descriptor, kk)
  })
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'fp-gcs-enc-'))
  })
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it('restores the exact object bytes the way add --encrypt content is restored', async () => {
    const bytes = randomBytes(3 * 1024 * 1024 + 17)
    const bucket = fakeBucket({ 'scans/2024/scan.tiff': bytes })
    let counted = 0
    const member = await stageGcsObject(
      'gs://bk/scans/2024/scan.tiff',
      dir,
      { onBytes: (d) => (counted += d) },
      bucket,
      'g1',
      target
    )
    expect(counted).toBe(member.rawSize)

    const out = join(dir, 'out')
    await decryptToDirectory(member.memberCarPath, out, ownerKeyResolver(OWNER))
    expect((await readFile(join(out, 'scan.tiff'))).equals(bytes)).toBe(true)
  })

  it('restores each object from a sealed --private pack', async () => {
    const objects = { 'a/deed.pdf': randomBytes(70_000), 'b/scan.tiff': randomBytes(300_000) }
    const bucket = fakeBucket(objects)
    const staged = await Promise.all(
      Object.keys(objects).map((name) => stageGcsObject(`gs://bk/${name}`, dir, {}, bucket, 'g1', target))
    )
    const bin = { memberCids: staged.map((m) => m.cid).sort(), totalRawSize: 0 }
    const sealed = await sealedBinBuilder(target)(bin, dir, new Map(staged.map((m) => [m.cid, m.memberCarPath])))

    const pack = join(dir, 'pack.car')
    await unsealPack(sealed.filePath, pack, ownerKeyResolver(OWNER))
    const names = Object.keys(objects)
    const out = join(dir, 'out')
    const indexed = vi.spyOn(CarIndexedReader, 'fromFile')
    await restoreFromPack(
      pack,
      names.map((name, i) => ({ name, cid: staged[i]?.cid ?? '', encrypted: true })),
      out,
      ownerKeyResolver(OWNER)
    )
    // Indexing reads the whole pack, so it happens once, not once per object.
    expect(indexed).toHaveBeenCalledTimes(1)
    indexed.mockRestore()
    for (const name of names) {
      expect((await readFile(join(out, name))).equals(objects[name as keyof typeof objects])).toBe(true)
    }
    expect((await readdir(out)).sort()).toEqual(['a', 'b'])
  })

  it('restores plain objects from a pack under their object paths', async () => {
    const objects = { 'a/deed.pdf': randomBytes(70_000), 'top.bin': randomBytes(300_000) }
    const names = Object.keys(objects)
    const staged = await Promise.all(
      names.map((name) => stageGcsObject(`gs://bk/${name}`, dir, {}, fakeBucket(objects), 'g1'))
    )
    const bin = { memberCids: staged.map((m) => m.cid).sort(), totalRawSize: 0 }
    const pack = await buildOneBin(bin, dir, new Map(staged.map((m) => [m.cid, m.memberCarPath])))
    const out = join(dir, 'out')
    const indexed = vi.spyOn(CarIndexedReader, 'fromFile')
    await restoreFromPack(
      pack.filePath,
      names.map((name, i) => ({ name, cid: staged[i]?.cid ?? '', encrypted: false })),
      out,
      ownerKeyResolver(OWNER)
    )
    expect(indexed).toHaveBeenCalledTimes(1)
    indexed.mockRestore()
    for (const name of names) {
      expect((await readFile(join(out, name))).equals(objects[name as keyof typeof objects])).toBe(true)
    }

    // The pack comes back from a provider only when its bytes hash to the piece CID.
    const bytes = await readFile(pack.filePath)
    const provider = (async (url: string | URL | Request) =>
      String(url).startsWith('https://bad') ? new Response('junk') : new Response(bytes)) as typeof fetch
    const fetched = join(dir, 'fetched.car')
    await fetchPack(pack.pieceCid, ['https://bad', 'https://good'], fetched, { fetch: provider })
    expect((await readFile(fetched)).equals(bytes)).toBe(true)
    await expect(fetchPack(pack.pieceCid, ['https://bad'], fetched, { fetch: provider })).rejects.toThrow(
      /do not match the piece CID/
    )
    // A provider that sends more than a pack can hold is cut off, and nothing of it is kept.
    await expect(
      fetchPack(pack.pieceCid, ['https://good'], fetched, { fetch: provider, maxBytes: bytes.length - 1 })
    ).rejects.toThrow(/larger than/)
    expect(existsSync(fetched)).toBe(false)

    // A re-run skips what is there and never replaces a file that differs.
    await writeFile(join(out, 'top.bin'), 'mine')
    const again = await restoreFromPack(
      pack.filePath,
      names.map((name, i) => ({ name, cid: staged[i]?.cid ?? '', encrypted: false })),
      out,
      ownerKeyResolver(OWNER)
    )
    expect(again.skipped).toEqual(['a/deed.pdf'])
    expect(again.failed.map((f) => f.name)).toEqual(['top.bin'])
    expect(await readFile(join(out, 'top.bin'), 'utf8')).toBe('mine')
    expect(await readdir(out)).toEqual(['a', 'top.bin'])
  })

  type Bytes = Uint8Array<ArrayBuffer>
  const OWNER_SCOPE = 'calibration:0xabc:'

  async function crcOf(bytes: Bytes): Promise<string> {
    const file = join(await mkdtemp(join(dir, 'crc-')), 'input')
    await writeFile(file, bytes)
    return fileCrc32c(file)
  }

  /**
   * Back up `objects` (name in the bucket to bytes) of gs://bk/ as one committed pack in the state
   * database at `dbPath`, under the source `gs://bk/<prefix>`: plain, or sealed `--private`.
   */
  async function backUp(
    dbPath: string,
    objects: Record<string, Bytes>,
    { prefix = '', generation = 'g1', sealed = false }: { prefix?: string; generation?: string; sealed?: boolean } = {}
  ): Promise<{ pieceCid: string; bytes: Buffer }> {
    const db = new MigrationDB(dbPath, `${OWNER_SCOPE}gs://bk/${prefix}`)
    const groupKeyId = sealed ? GROUP_KEY : undefined
    if (sealed) db.recordSourceMode(groupKeyId, { private: true })
    const names = Object.keys(objects)
    const listed = await Promise.all(
      names.map(async (name) => {
        const bytes = objects[name] ?? new Uint8Array()
        return { url: `gs://bk/${name}`, size: bytes.length, generation, crc32c: await crcOf(bytes) }
      })
    )
    db.addSources(listed, groupKeyId)
    const staged = await Promise.all(
      names.map((name) =>
        stageGcsObject(`gs://bk/${name}`, dir, {}, fakeBucket(objects), generation, sealed ? target : undefined)
      )
    )
    for (const member of staged) db.recordSourceSuccess(member.url, member)
    const bin = { memberCids: staged.map((m) => m.cid).sort(), totalRawSize: 0 }
    const build = sealed ? sealedBinBuilder(target) : buildOneBin
    const pack = await build(bin, dir, new Map(staged.map((m) => [m.cid, m.memberCarPath])))
    db.recordBuiltSubPiece({
      subPieceCid: pack.pieceCid,
      assembledCarLength: pack.assembledBytes,
      targetSizeBytes: 1,
      carPath: pack.filePath,
      assembledSha256: pack.sha256,
      members: staged.map((m) => ({ cid: m.cid, rawSize: m.rawSize, sha256: m.memberSha256 })),
    })
    db.recordUploadParked(pack.pieceCid, '9', 'primary', '1')
    db.markUploadCommitted(pack.pieceCid, '9', { dataSetId: '1', pieceId: '1', txHash: null })
    db.close()
    return { pieceCid: pack.pieceCid, bytes: await readFile(pack.filePath) }
  }

  /** A provider serving `packs` by piece CID, plain at `/piece/` and gated at `/download/`. */
  function providerOf(...packs: Array<{ pieceCid: string; bytes: Buffer }>) {
    const requests: Array<{ url: string; authorization: string | null }> = []
    const fetchPiece = (async (url: string | URL | Request, init?: RequestInit) => {
      requests.push({ url: String(url), authorization: new Headers(init?.headers).get('authorization') })
      const pack = packs.find((p) => String(url).endsWith(`/${p.pieceCid}`))
      return pack == null ? new Response('missing', { status: 404 }) : new Response(new Uint8Array(pack.bytes))
    }) as typeof fetch
    return { fetch: fetchPiece, requests }
  }

  const restoreOptions = (dbPath: string, provider: { fetch: typeof fetch }) => ({
    dbPath,
    owner: OWNER_SCOPE,
    source: 'gs://bk/',
    outDir: join(dir, 'restored'),
    providers: async () => ['https://sp'],
    resolveKey: ownerKeyResolver(OWNER),
    fetch: provider.fetch,
  })

  it('computes the CRC32C a GCS listing records', async () => {
    // The CRC-32C check value of "123456789" is 0xE3069283.
    expect(await crcOf(new Uint8Array(Buffer.from('123456789')))).toBe('4waSgw==')
  })

  it('restores a prefix from the state database, and resumes without downloading again', async () => {
    const objects = { 'scans/a/deed.pdf': randomBytes(70_000), 'scans/top.bin': randomBytes(30_000) }
    const dbPath = join(dir, 'state.db')
    const pack = await backUp(dbPath, objects)
    const db = new MigrationDB(dbPath, `${OWNER_SCOPE}gs://bk/`)
    db.addSources([{ url: 'gs://bk/scans/pending.bin', size: 1, generation: 'g1', crc32c: null }])
    db.close()

    const provider = providerOf(pack)
    const out = join(dir, 'restored')
    let scratch = ''
    const options = {
      ...restoreOptions(dbPath, provider),
      source: 'gs://bk/scans/',
      onScratch: (path: string) => {
        scratch = path
      },
    }
    const first = await runRestore(options)
    expect(first.restored.sort()).toEqual(['a/deed.pdf', 'top.bin'])
    expect(first.notBackedUp).toBe(1)
    expect((await readFile(join(out, 'a/deed.pdf'))).equals(objects['scans/a/deed.pdf'])).toBe(true)
    expect((await readdir(out)).sort()).toEqual(['a', 'top.bin'])
    // The one work directory a signal handler has to remove.
    expect(scratch.startsWith(join(out, '.restore-'))).toBe(true)

    const again = await runRestore(options)
    expect(again.skipped.sort()).toEqual(['a/deed.pdf', 'top.bin'])
    expect(provider.requests).toHaveLength(1)

    // A file that is not the object is never taken for it: another size, or the same size and other bytes.
    for (const wrong of [Buffer.from('mine'), randomBytes(30_000)]) {
      await writeFile(join(out, 'top.bin'), wrong)
      const differs = await runRestore(options)
      expect(differs.skipped).toEqual(['a/deed.pdf'])
      expect(differs.failed).toEqual([{ name: 'top.bin', reason: expect.stringMatching(/different content/) }])
      expect((await readFile(join(out, 'top.bin'))).equals(wrong)).toBe(true)
    }
    expect(provider.requests).toHaveLength(1)

    const one = await runRestore({ ...options, source: 'gs://bk/scans/top.bin', outDir: join(dir, 'one') })
    expect(one.restored).toEqual(['top.bin'])
    await expect(runRestore({ ...options, source: 'gs://other/' })).rejects.toThrow(/recorded there: gs:\/\/bk\//)
    await expect(runRestore({ ...options, dbPath: join(dir, 'missing.db') })).rejects.toThrow(/pass --db/)
  })

  it('restores a private backup through the restricted providers and the gated download', async () => {
    const objects = { 'a/deed.pdf': randomBytes(70_000), 'scan.tiff': randomBytes(300_000) }
    const dbPath = join(dir, 'state.db')
    const pack = await backUp(dbPath, objects, { sealed: true })
    const provider = providerOf(pack)
    const restricted: boolean[] = []
    const options = {
      ...restoreOptions(dbPath, provider),
      providers: async (onlyRestricted: boolean) => {
        restricted.push(onlyRestricted)
        return ['https://sp']
      },
    }

    // Without the right to fetch a gated piece nothing is asked of the provider.
    const refused = await runRestore(options)
    expect(refused.restored).toEqual([])
    expect(refused.failed.map((f) => f.name).sort()).toEqual(['a/deed.pdf', 'scan.tiff'])
    expect(refused.failed[0]?.reason).toMatch(/private backup needs the owner wallet/)
    expect(provider.requests).toEqual([])

    const result = await runRestore({ ...options, authorizations: async () => ['FOC-Grant reaches'] })
    expect(result.failed).toEqual([])
    expect(result.restored.sort()).toEqual(['a/deed.pdf', 'scan.tiff'])
    expect(restricted).toEqual([true])
    expect(provider.requests).toEqual([
      { url: `https://sp/download/${pack.pieceCid}`, authorization: 'FOC-Grant reaches' },
    ])
    for (const [name, bytes] of Object.entries(objects)) {
      expect((await readFile(join(options.outDir, name))).equals(bytes)).toBe(true)
    }
    expect((await readdir(options.outDir)).sort()).toEqual(['a', 'scan.tiff'])
  })

  it('fails an object whose name leaves the output directory, and restores the rest', async () => {
    const dbPath = join(dir, 'state.db')
    const objects = { 'a/../../x': randomBytes(1000), 'ok.bin': randomBytes(1000) }
    const provider = providerOf(await backUp(dbPath, objects))
    const result = await runRestore(restoreOptions(dbPath, provider))
    expect(result.restored).toEqual(['ok.bin'])
    expect(result.failed).toEqual([
      { name: 'a/../../x', reason: expect.stringMatching(/outside the output directory/) },
    ])
    expect(await readdir(dir)).not.toContain('x')
  })

  it('never reports an object as skipped when another name took its file in the same run', async () => {
    // One file on a case-insensitive file system (the macOS default), two on any other.
    const objects = { 'A.bin': randomBytes(1000), 'a.bin': randomBytes(1000), 'B.bin': randomBytes(1000) }
    const dbPath = join(dir, 'state.db')
    const first = await backUp(dbPath, objects)
    // A second pack, so the clash is also met before a pack is downloaded.
    const second = await backUp(dbPath, { 'b.bin': randomBytes(1000) })
    const provider = providerOf(first, second)
    const options = restoreOptions(dbPath, provider)
    const result = await runRestore(options)

    const foldsCase = existsSync(dir.toUpperCase()) && existsSync(dir.toLowerCase())
    expect(result.skipped).toEqual([])
    expect(result.failed.map((f) => f.reason)).toEqual(
      foldsCase ? [expect.stringMatching(/already written/), expect.stringMatching(/already written/)] : []
    )
    expect(result.restored).toHaveLength(foldsCase ? 2 : 4)
    for (const name of result.restored) {
      const expected = objects[name as keyof typeof objects]
      if (expected != null) expect((await readFile(join(options.outDir, name))).equals(expected)).toBe(true)
    }
  })

  it('lists the providers once for all the packs of a run', async () => {
    const dbPath = join(dir, 'state.db')
    const first = await backUp(dbPath, { 'a.bin': randomBytes(1000) })
    const second = await backUp(dbPath, { 'b.bin': randomBytes(1000) })
    const providers = vi.fn(async () => ['https://sp'])
    const result = await runRestore({ ...restoreOptions(dbPath, providerOf(first, second)), providers })
    expect(result.restored.sort()).toEqual(['a.bin', 'b.bin'])
    expect(providers).toHaveBeenCalledTimes(1)
  })

  it('reads `gs://bk` as the bucket bk, not as every bucket whose name starts with bk', async () => {
    const dbPath = join(dir, 'state.db')
    const provider = providerOf(await backUp(dbPath, { 'a.bin': randomBytes(1000) }))
    const other = new MigrationDB(dbPath, `${OWNER_SCOPE}gs://bk-prod/`)
    other.addSources([{ url: 'gs://bk-prod/b.bin', size: 1, generation: 'g1', crc32c: null }])
    other.close()

    const result = await runRestore({ ...restoreOptions(dbPath, provider), source: 'gs://bk' })
    expect(result.restored).toEqual(['a.bin'])
    expect(result.notBackedUp).toBe(0)
    expect(await readdir(join(dir, 'restored'))).toEqual(['a.bin'])
  })

  it('restores the backed-up version, with a warning, while a changed object waits for its re-import', async () => {
    const dbPath = join(dir, 'state.db')
    const old = randomBytes(1000)
    const provider = providerOf(await backUp(dbPath, { 'a.bin': old }))
    // The next listing sees a new generation; its import has not run.
    const db = new MigrationDB(dbPath, `${OWNER_SCOPE}gs://bk/`)
    db.addSources([{ url: 'gs://bk/a.bin', size: 5, generation: 'g2', crc32c: 'newer' }])
    db.close()

    const lines: string[] = []
    const options = { ...restoreOptions(dbPath, provider), log: (line: string) => lines.push(line) }
    const result = await runRestore(options)
    expect(result).toMatchObject({ restored: ['a.bin'], failed: [], notBackedUp: 0 })
    expect((await readFile(join(options.outDir, 'a.bin'))).equals(old)).toBe(true)
    expect(lines.filter((line) => line.startsWith('Warning: a.bin changed in the bucket'))).toHaveLength(1)

    // A re-run knows the file by the backed-up version's checksum, not the newer listing's.
    const downloads = provider.requests.length
    expect(await runRestore(options)).toMatchObject({ restored: [], skipped: ['a.bin'], failed: [] })
    expect(provider.requests).toHaveLength(downloads)
  })

  it('restores an object deleted from the bucket, with a warning, until the bucket lists it again', async () => {
    const dbPath = join(dir, 'state.db')
    const objects = { 'a.bin': randomBytes(1000) }
    const provider = providerOf(await backUp(dbPath, objects))
    const listing = (listed: Parameters<MigrationDB['addSources']>[0]) => {
      const db = new MigrationDB(dbPath, `${OWNER_SCOPE}gs://bk/`)
      list(db, listed)
      db.close()
    }
    // Overwritten, then deleted before the new version was imported.
    listing([{ url: 'gs://bk/a.bin', size: 5, generation: 'g2', crc32c: 'newer' }])
    listing([])

    const lines: string[] = []
    const options = { ...restoreOptions(dbPath, provider), log: (line: string) => lines.push(line) }
    expect(await runRestore(options)).toMatchObject({ restored: ['a.bin'], failed: [], notBackedUp: 0 })
    expect(lines.filter((line) => line.startsWith('Warning: a.bin is no longer in the bucket'))).toHaveLength(1)
    expect(await runRestore(options)).toMatchObject({ skipped: ['a.bin'], failed: [] })

    const crc32c = await crcOf(objects['a.bin'])
    listing([{ url: 'gs://bk/a.bin', size: 1000, generation: 'g1', crc32c }])
    lines.length = 0
    await runRestore(options)
    expect(lines.filter((line) => line.startsWith('Warning'))).toEqual([])
  })

  /** Providers that keep what a manifest writer stores and commits. */
  function manifestStore(failing: string[] = [], encryption?: { target: WriteTarget; private: boolean }) {
    const pieces = new Map<string, { pieceCid: string; bytes: Buffer }>()
    const commits: Array<{ dataSetId: string; pieceCids: string[] }> = []
    return {
      pieces,
      commits,
      store: (dbPath: string, prefix = '') => {
        const db = new MigrationDB(dbPath, `${OWNER_SCOPE}gs://bk/${prefix}`)
        return storeManifest(db, {
          source: `gs://bk/${prefix}`,
          owner: OWNER_SCOPE.split(':')[1] ?? '',
          chainId: 314159,
          network: OWNER_SCOPE.split(':')[0] ?? '',
          listedAt: new Date(0),
          dataSetIds: ['1', '2'],
          encryption,
          contextFor: async (dataSetId) => ({
            providerId: '9',
            store: async (data, { pieceCid }) => {
              const bytes = Buffer.from(data as Uint8Array)
              pieces.set(String(pieceCid), { pieceCid: String(pieceCid), bytes })
              return { pieceCid, size: bytes.length }
            },
            commit: async ({ pieces: committed }) => {
              if (failing.includes(dataSetId)) throw new Error('commit failed')
              commits.push({ dataSetId, pieceCids: committed.map((piece) => String(piece.pieceCid)) })
              return { txHash: '0x1', pieceIds: committed.map(() => 1n), dataSetId: BigInt(dataSetId) }
            },
          }),
        }).finally(() => db.close())
      },
    }
  }

  it('restores from the stored manifest on a machine without the state database', async () => {
    const dbPath = join(dir, 'state.db')
    const objects = { 'x/a.bin': randomBytes(1000), 'x/a.bin2': randomBytes(2000), 'y.bin': randomBytes(10) }
    const first = await backUp(dbPath, { 'x/a.bin': objects['x/a.bin'], 'y.bin': objects['y.bin'] })
    const second = await backUp(dbPath, { 'x/a.bin2': objects['x/a.bin2'] })
    const db = new MigrationDB(dbPath, `${OWNER_SCOPE}gs://bk/`)
    db.addSources([{ url: 'gs://bk/x/never.bin', size: 1, generation: 'g1', crc32c: null }])
    db.close()
    const manifests = manifestStore()
    const stored = await manifests.store(dbPath)
    expect(stored).toMatchObject({ stored: true })
    // Each copy gets the head and its segment in one commit, the head last.
    expect(manifests.commits.map((commit) => commit.dataSetId)).toEqual(['1', '2'])
    expect(manifests.commits[0]?.pieceCids).toHaveLength(2)
    expect(manifests.commits[0]?.pieceCids.at(-1)).toBe(stored?.pieceCid)

    const provider = providerOf(first, second, ...manifests.pieces.values())
    const options = {
      ...restoreOptions(join(dir, 'absent.db'), provider),
      manifest: stored?.pieceCid,
      source: 'gs://bk/x/',
    }
    const lines: string[] = []
    const result = await runRestore({ ...options, log: (line) => lines.push(line) })
    expect(lines[0]).toContain('Manifest from 1970-01-01T00:00:00.000Z')
    expect(result.restored.sort()).toEqual(['a.bin', 'a.bin2'])
    expect(result).toMatchObject({ failed: [], notBackedUp: 1 })
    expect((await readFile(join(options.outDir, 'a.bin2'))).equals(objects['x/a.bin2'])).toBe(true)
    expect((await runRestore(options)).skipped.sort()).toEqual(['a.bin', 'a.bin2'])

    // One object by its name (not also the one whose name it starts), and a manifest that is another wallet's.
    const one = await runRestore({ ...options, source: 'gs://bk/x/a.bin', outDir: join(dir, 'one') })
    expect(one).toMatchObject({ restored: ['a.bin'], notBackedUp: 0 })
    await expect(runRestore({ ...options, owner: 'calibration:0xother:' })).rejects.toThrow(/is for wallet/)

    // A manifest of one folder cannot stand in for the bucket.
    const folder = join(dir, 'folder.db')
    await backUp(folder, { 'x/a.bin': objects['x/a.bin'] }, { prefix: 'x/' })
    const part = manifestStore()
    const manifest = (await part.store(folder, 'x/'))?.pieceCid
    const partial = { ...options, manifest, fetch: providerOf(...part.pieces.values()).fetch }
    await expect(runRestore({ ...partial, source: 'gs://bk/' })).rejects.toThrow(/covers only gs:\/\/bk\/x\//)
  })

  it('seals the manifest of a private backup and restores from it with the key alone', async () => {
    const dbPath = join(dir, 'state.db')
    const objects = { 'county/deed.pdf': randomBytes(70_000), 'scan.tiff': randomBytes(1000) }
    const pack = await backUp(dbPath, objects, { sealed: true })
    const manifests = manifestStore([], { target, private: true })
    const stored = await manifests.store(dbPath)
    for (const { bytes } of manifests.pieces.values()) {
      for (const leak of ['deed.pdf', 'gs://bk', 'backup-manifest/1']) expect(bytes.includes(leak)).toBe(false)
    }
    // Sealing uses a new key each time, yet an unchanged backup is still recognized.
    expect(await manifests.store(dbPath)).toEqual({ pieceCid: stored?.pieceCid, stored: false, failed: [] })

    const provider = providerOf(pack, ...manifests.pieces.values())
    const options = {
      ...restoreOptions(join(dir, 'absent.db'), provider),
      manifest: stored?.pieceCid,
      // The open data sets hold none of it.
      providers: vi.fn(async (restricted: boolean) => (restricted ? ['https://sp'] : [])),
    }
    await expect(runRestore(options)).rejects.toThrow(/no provider holds it/)
    options.providers.mockClear()

    const authorizations = async () => ['FOC-Grant reaches']
    const result = await runRestore({ ...options, authorizations })
    expect(result).toMatchObject({ failed: [], notBackedUp: 0 })
    // Listing them reads every data set of the wallet from the chain.
    expect(options.providers.mock.calls).toEqual([[false], [true]])
    for (const [name, bytes] of Object.entries(objects)) {
      expect((await readFile(join(options.outDir, name))).equals(bytes)).toBe(true)
    }
    expect(provider.requests.every(({ url }) => url.startsWith('https://sp/download/'))).toBe(true)

    const listed = await restorePlan({ ...options, authorizations })
    expect(listed.objects.map((row) => JSON.parse(listLine(row, true)))).toMatchObject([
      { url: 'gs://bk/county/deed.pdf', size: 70_000, pieceCid: pack.pieceCid, private: true, deletedAt: null },
      { url: 'gs://bk/scan.tiff', size: 1000, pieceCid: pack.pieceCid, private: true, deletedAt: null },
    ])

    // A sealed pack is not taken for a manifest.
    await expect(runRestore({ ...options, authorizations, manifest: pack.pieceCid })).rejects.toThrow(/not a manifest/)
  })

  it('refuses a manifest whose bytes are not the piece asked for', async () => {
    const dbPath = join(dir, 'state.db')
    const pack = await backUp(dbPath, { 'a.bin': randomBytes(1000) })
    const manifests = manifestStore()
    const head = (await manifests.store(dbPath))?.pieceCid ?? ''
    const forged = Buffer.from(manifests.pieces.get(head)?.bytes.toString().replace('"seq":1', '"seq":2') ?? '')
    const provider = providerOf(pack, { pieceCid: head, bytes: forged })
    const options = { ...restoreOptions(join(dir, 'absent.db'), provider), manifest: head }
    await expect(runRestore(options)).rejects.toThrow(/do not match the piece CID/)
    const asked = provider.requests.length
    await expect(runRestore({ ...options, manifest: '' })).rejects.toThrow(/not a piece CID/)
    expect(provider.requests).toHaveLength(asked)
  })

  it('stores a manifest again only when the backup changed or a copy failed', async () => {
    const dbPath = join(dir, 'state.db')
    await backUp(dbPath, { 'a.bin': randomBytes(1000) })
    await expect(manifestStore(['1', '2']).store(dbPath)).rejects.toThrow('commit failed')
    // One copy is enough to restore from, so its piece CID comes back; the next run still stores it again.
    const partly = manifestStore(['2'])
    const half = await partly.store(dbPath)
    expect(half).toMatchObject({ stored: true, failed: ['commit failed'] })
    expect(partly.commits.map((commit) => commit.dataSetId)).toEqual(['1'])

    const manifests = manifestStore()
    const first = await manifests.store(dbPath)
    expect(first).toMatchObject({ stored: true })
    expect(await manifests.store(dbPath)).toEqual({ pieceCid: first?.pieceCid, stored: false, failed: [] })
    expect(manifests.commits).toHaveLength(2)

    await backUp(dbPath, { 'b.bin': randomBytes(1000) })
    const next = await manifests.store(dbPath)
    const head = JSON.parse(manifests.pieces.get(next?.pieceCid ?? '')?.bytes.toString() ?? '{}')
    expect(head).toMatchObject({ prevHead: first?.pieceCid, snapshot: { seq: 2, objects: 2, bytes: 2000 } })
  })

  it('restores the last committed version while a newer one is staged but not committed', async () => {
    const dbPath = join(dir, 'state.db')
    const old = randomBytes(1000)
    const pack = await backUp(dbPath, { 'a.bin': old })
    const provider = providerOf(pack)
    const newer = randomBytes(2000)
    const member = await stageGcsObject('gs://bk/a.bin', dir, {}, fakeBucket({ 'a.bin': newer }), 'g2')
    const db = new MigrationDB(dbPath, `${OWNER_SCOPE}gs://bk/`)
    const newest = { url: 'gs://bk/a.bin', size: 2000, generation: 'g2', crc32c: await crcOf(newer) }
    list(db, [newest])
    db.recordSourceSuccess('gs://bk/a.bin', member)

    const restored = async (name: string) => {
      const outDir = join(dir, name)
      const result = await runRestore({ ...restoreOptions(dbPath, provider), outDir })
      expect(result).toMatchObject({ restored: ['a.bin'], failed: [], notBackedUp: 0 })
      return await readFile(join(outDir, 'a.bin'))
    }
    expect((await restored('staged')).equals(old)).toBe(true)
    const manifests = manifestStore()
    const manifest = (await manifests.store(dbPath))?.pieceCid
    const lines: string[] = []
    const elsewhere = await runRestore({
      ...restoreOptions(join(dir, 'absent.db'), providerOf(pack, ...manifests.pieces.values())),
      manifest,
      outDir: join(dir, 'elsewhere'),
      log: (line) => lines.push(line),
    })
    expect(elsewhere).toMatchObject({ restored: ['a.bin'], failed: [], notBackedUp: 0 })
    expect(lines.filter((line) => line.startsWith('Warning: a.bin changed in the bucket'))).toHaveLength(1)

    // Deleted from the bucket with the newer version's import lost: only the old one can ever be read.
    db.recordPieceFailure(member.cid, 'staged file lost', 'other')
    list(db, [])
    db.close()
    expect((await restored('deleted')).equals(old)).toBe(true)
  })

  it('reads a database from before the backed-up size and checksum were recorded', async () => {
    const dbPath = join(dir, 'state.db')
    const provider = providerOf(await backUp(dbPath, { 'a.bin': randomBytes(1000), 'b.bin': randomBytes(1000) }))
    const db = new MigrationDB(dbPath, `${OWNER_SCOPE}gs://bk/`)
    db.addSources([{ url: 'gs://bk/b.bin', size: 5, generation: 'g2', crc32c: 'newer' }])
    db.close()
    const raw = new DatabaseSync(dbPath)
    for (const column of ['cid_size', 'cid_crc32c', 'deleted_at']) raw.exec(`ALTER TABLE sources DROP COLUMN ${column}`)
    raw.close()

    const options = restoreOptions(dbPath, provider)
    expect((await runRestore(options)).restored.sort()).toEqual(['a.bin', 'b.bin'])
    const known = MigrationDB.restorePlan(dbPath, OWNER_SCOPE, 'gs://bk/').objects
    expect(known.map(({ url, size }) => [url, size]).sort()).toEqual([
      ['gs://bk/a.bin', 1000],
      ['gs://bk/b.bin', null],
    ])
    // a.bin is known by its checksum; b.bin's was lost to the newer listing, so the pack decides.
    expect((await runRestore(options)).skipped.sort()).toEqual(['a.bin', 'b.bin'])
  })

  it('restores an object backed up under two sources once, at its newest version', async () => {
    const dbPath = join(dir, 'state.db')
    const newest = randomBytes(1000)
    // Generations are decimal strings: 10 is newer than 9.
    const whole = await backUp(dbPath, { 'x/a.bin': randomBytes(1000) }, { generation: '9' })
    const part = await backUp(dbPath, { 'x/a.bin': newest }, { prefix: 'x/', generation: '10' })
    const options = { ...restoreOptions(dbPath, providerOf(whole, part)), source: 'gs://bk/x/' }
    const result = await runRestore(options)
    expect(result).toMatchObject({ restored: ['a.bin'], skipped: [], failed: [], notBackedUp: 0 })
    expect((await readFile(join(options.outDir, 'a.bin'))).equals(newest)).toBe(true)
  })

  it('reports every object of a pack that cannot be downloaded, however many it holds', async () => {
    const dbPath = join(dir, 'state.db')
    const pack = await backUp(dbPath, { 'seed.bin': randomBytes(100) })
    // More names than a spread into push() can pass as arguments.
    const raw = new DatabaseSync(dbPath)
    raw.exec(
      `WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 149999)
       INSERT INTO sources (scope, url, size, generation, crc32c, cid, cid_generation, updated_at)
       SELECT scope, 'gs://bk/many/' || i, size, generation, crc32c, cid, cid_generation, updated_at
       FROM sources, n WHERE scope = '${OWNER_SCOPE}gs://bk/' AND url = 'gs://bk/seed.bin'`
    )
    raw.close()

    const options = { ...restoreOptions(dbPath, providerOf(pack)), providers: async () => [] }
    const result = await runRestore(options)
    expect(result.failed).toHaveLength(150_001)
    expect(result.failed[0]?.reason).toMatch(/no provider holds it/)
  }, 30_000)

  it.each(['dir/.', 'dir/..', 'dir/a\\b.txt'])('refuses %s before downloading it', async (name) => {
    let fetched = false
    const bucket: GcsFetch = async () => {
      fetched = true
      return new Response(new Uint8Array(10))
    }
    await expect(stageGcsObject(`gs://bk/${name}`, dir, {}, bucket, 'g1', target)).rejects.toThrow(/cannot be restored/)
    expect(fetched).toBe(false)
  })

  it("restores an object encrypted under its source's group key with the owner wallet", async () => {
    const { groupKey: kk, descriptor } = await deriveGroupKey(OWNER, {
      owner: OWNER.address,
      groupKeyId: await sourceGroupKeyId(OWNER, OWNER.address, 'gs://bk/scans'),
    })
    const bytes = randomBytes(1024 * 1024 + 3)
    const member = await stageGcsObject(
      'gs://bk/scans/a.tiff',
      dir,
      {},
      fakeBucket({ 'scans/a.tiff': bytes }),
      'g1',
      writeTarget(descriptor, kk)
    )
    const out = join(dir, 'out')
    await decryptToDirectory(member.memberCarPath, out, ownerKeyResolver(OWNER))
    expect((await readFile(join(out, 'a.tiff'))).equals(bytes)).toBe(true)
  })

  it('writes a keysmith format 2 envelope that names its group key and group', async () => {
    const { groupKey, descriptor } = await deriveGroupKey(OWNER, { owner: OWNER.address, groupKeyId: GROUP_KEY })
    const bytes = randomBytes(1024 * 1024 + 3)
    const member = await stageGcsObject(
      'gs://bk/a.bin',
      dir,
      {},
      fakeBucket({ 'a.bin': bytes }),
      'g1',
      writeTarget(descriptor, groupKey, 'scans/2024')
    )
    let labels: unknown
    const out = join(dir, 'out')
    await decryptToDirectory(member.memberCarPath, out, (info) => {
      labels = info.appMetadata
      return ownerKeyResolver(OWNER)(info)
    })
    expect(labels).toEqual({
      'foc/v': 2,
      'foc/own': OWNER.address.toLowerCase(),
      'foc/gkid': GROUP_KEY,
      'foc/group': 'scans/2024',
      'foc/salt': expect.stringMatching(/^0x[0-9a-f]{32}$/),
    })
    expect((await readFile(join(out, 'a.bin'))).equals(bytes)).toBe(true)
  })

  it('never writes plaintext to the staging directory', async () => {
    const marker = randomBytes(64)
    const bytes = Buffer.concat(Array.from({ length: 40_000 }, () => marker))
    const leaked: string[] = []
    const scan = async (): Promise<void> => {
      for (const f of await readdir(dir)) {
        const data = await readFile(join(dir, f)).catch(() => Buffer.alloc(0))
        if (data.includes(marker)) leaked.push(f)
      }
    }
    const bucket: GcsFetch = async () => {
      let sent = 0
      return new Response(
        new ReadableStream<Uint8Array>({
          async pull(controller) {
            await scan()
            if (sent >= bytes.length) return controller.close()
            controller.enqueue(bytes.subarray(sent, sent + 256 * 1024))
            sent += 256 * 1024
          },
        })
      )
    }
    const member = await stageGcsObject('gs://bk/a.bin', dir, {}, bucket, 'g1', target)
    await scan()
    expect(leaked).toEqual([])
    expect(await readdir(dir)).toEqual([basename(member.memberCarPath)])
  })

  it('downloads the object from GCS once', async () => {
    const bytes = randomBytes(3 * 1024 * 1024 + 5)
    const bucket = fakeBucket({ 'a.bin': bytes })
    let fetches = 0
    const counting: GcsFetch = async (url) => {
      fetches++
      return bucket(url)
    }
    await stageGcsObject('gs://bk/a.bin', dir, {}, counting, 'g1', target)
    expect(fetches).toBe(1)
  })

  /** One object of `size` bytes; `beforeClose` runs once every byte has been read. */
  function oneObject(size: number, beforeClose: () => Promise<void>, fail = false): GcsFetch {
    return async () => {
      let sent = false
      return new Response(
        new ReadableStream<Uint8Array>({
          async pull(controller) {
            if (!sent) {
              sent = true
              return controller.enqueue(randomBytes(size))
            }
            await beforeClose()
            if (fail) return controller.error(new Error('connection reset'))
            controller.close()
          },
        })
      )
    }
  }

  it('fails clearly when its temporary copy changes before encryption, and removes it', async () => {
    let counted = 0
    const bucket = oneObject(2 * 1024 * 1024, async () => {
      const [spool] = await readdir(dir)
      await writeFile(join(dir, String(spool)), randomBytes(1024 * 1024), { flag: 'r+' })
    })
    await expect(
      stageGcsObject('gs://bk/a.bin', dir, { onBytes: (d) => (counted += d) }, bucket, 'g1', target)
    ).rejects.toThrow(/gs:\/\/bk\/a\.bin: its temporary copy changed on disk; re-run/)
    expect(counted).toBe(0)
    expect(await readdir(dir)).toEqual([])
  })

  it('stages an encrypted object within what the source reserves for it', async () => {
    for (const size of [1, 2 ** 20 + 1, 3 * 2 ** 20 + 7]) {
      const db = new MigrationDB(':memory:', 'test:0xabc')
      db.addSources([{ url: 'gs://bk/x', size, generation: 'g1', crc32c: null }], target.ref.groupKeyId)
      const source = gcsSource(db, fakeBucket({ x: randomBytes(size) }), target)
      let counted = 0
      let peak = 0
      const onBytes = (d: number): void => {
        counted += d
        peak = Math.max(peak, counted)
      }
      await source.stage('gs://bk/x', dir, { onBytes })
      const reserved = source.size?.('gs://bk/x') ?? 0
      expect(counted).toBeLessThanOrEqual(reserved)
      expect(peak).toBeLessThanOrEqual(reserved + (source.tempSize?.('gs://bk/x') ?? 0))
      db.close()
    }
  })

  it('counts its temporary copy against the budget and removes it when the download fails', async () => {
    let peak = 0
    let counted = 0
    const bucket = oneObject(1024 * 1024, async () => undefined, true)
    const onBytes = (d: number): void => {
      counted += d
      peak = Math.max(peak, counted)
    }
    await expect(stageGcsObject('gs://bk/a.bin', dir, { onBytes }, bucket, 'g1', target)).rejects.toThrow(
      /connection reset/
    )
    expect(peak).toBe(1024 * 1024)
    expect(counted).toBe(0)
    expect(await readdir(dir)).toEqual([])
  })
})

describe('rawGet', () => {
  it('returns the stored gzip bytes of a Content-Encoding: gzip object, not the unzipped content', async () => {
    const stored = gzipSync('the real content')
    // Like GCS: the stored bytes when the request accepts gzip, the unzipped content otherwise.
    const server = createServer((req, res) => {
      const acceptsGzip = req.headers['accept-encoding']?.includes('gzip') === true
      if (acceptsGzip) res.setHeader('content-encoding', 'gzip')
      res.end(acceptsGzip ? stored : 'the real content')
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    try {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/o/a?alt=media`
      expect(Buffer.from(await (await rawGet(url, {})).arrayBuffer())).toEqual(stored)
      // The behaviour being replaced: fetch hands back the unzipped content.
      expect(await (await fetch(url)).text()).toBe('the real content')
      // The credentialed fetch must route object reads through rawGet.
      expect(Buffer.from(await (await (await adcFetch())(url)).arrayBuffer())).toEqual(stored)
    } finally {
      server.close()
    }
  })

  it('sends every header ADC builds, such as the quota project for Requester Pays buckets', async () => {
    const seen: Array<string | undefined> = []
    const server = createServer((req, res) => {
      seen.push(req.headers['x-goog-user-project'] as string | undefined)
      res.end('{}')
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    adc.headers = { authorization: 'Bearer token', 'x-goog-user-project': 'billing' }
    try {
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/o/a`
      const get = await adcFetch()
      await (await get(`${base}?alt=media`)).arrayBuffer()
      await (await get(base)).arrayBuffer()
      expect(seen).toEqual(['billing', 'billing'])
      adc.headers = {}
      await expect(get(base)).rejects.toThrow(/no access token/)
    } finally {
      adc.headers = { authorization: 'Bearer token' }
      server.close()
    }
  })

  it('fails a download that stalls instead of waiting forever', async () => {
    const server = createServer((_req, res) => {
      res.write('partial')
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    try {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/o/a?alt=media`
      const dir = await mkdtemp(join(tmpdir(), 'fp-gcs-'))
      await expect(stageGcsObject('gs://bk/a', dir, {}, () => rawGet(url, {}, 50), 'g1')).rejects.toMatchObject({
        category: 'source_gateway_timeout',
        message: expect.stringContaining('gs://bk/a'),
      })
      await rm(dir, { recursive: true, force: true })
    } finally {
      server.closeAllConnections()
      server.close()
    }
  })

  it('records a reset in the middle of the body as a network failure', async () => {
    const server = createServer((req, res) => {
      res.write('partial')
      setTimeout(() => req.socket.destroy(), 10)
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    try {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/o/a?alt=media`
      const dir = await mkdtemp(join(tmpdir(), 'fp-gcs-'))
      await expect(stageGcsObject('gs://bk/a', dir, {}, () => rawGet(url, {}), 'g1')).rejects.toMatchObject({
        category: 'source_gateway_network',
      })
      await rm(dir, { recursive: true, force: true })
    } finally {
      server.close()
    }
  })
})

describe('MigrationDB object sources', () => {
  const obj = (name: string, generation = `gen-${name}`, crc32c: string | null = `crc-${name}`) => ({
    url: `gs://b/${name}`,
    size: 10,
    generation,
    crc32c,
  })
  const KEY_A = `0x${'aa'.repeat(16)}`
  const KEY_B = `0x${'bb'.repeat(16)}`

  it('queues new objects and skips ones already recorded with the same content', () => {
    const db = new MigrationDB(':memory:', 'test:0xabc')
    db.addSources([obj('a.pdf'), obj('b.pdf')])
    expect(db.pendingSources()).toEqual(['gs://b/a.pdf', 'gs://b/b.pdf'])

    expect(db.recordSourceSuccess('gs://b/a.pdf', { ...MEMBER, cid: 'bafkreia' })).toBe(true)
    db.addSources([obj('a.pdf'), obj('b.pdf')])
    expect(db.pendingSources()).toEqual(['gs://b/b.pdf'])
    expect(db.sources()).toContainEqual({
      url: 'gs://b/a.pdf',
      cid: 'bafkreia',
      size: 10,
      generation: 'gen-a.pdf',
      crc32c: 'crc-a.pdf',
      groupKeyId: null,
    })
    db.close()
  })

  it('re-queues an object whose content changed', () => {
    const db = new MigrationDB(':memory:', 'test:0xabc')
    db.addSources([obj('a.pdf')])
    db.recordSourceSuccess('gs://b/a.pdf', { ...MEMBER, cid: 'bafkreia' })
    db.addSources([obj('a.pdf', 'gen-new')])
    expect(db.pendingSources()).toEqual(['gs://b/a.pdf'])
    expect(db.sourceGeneration('gs://b/a.pdf')).toBe('gen-new')
    db.close()
  })

  it('records an object the listing gave no crc32c for', () => {
    const db = new MigrationDB(':memory:', 'test:0xabc')
    db.addSources([obj('cmek.pdf', 'gen-1', null)])
    expect(db.pendingSources()).toEqual(['gs://b/cmek.pdf'])
    expect(db.sources()).toContainEqual(expect.objectContaining({ url: 'gs://b/cmek.pdf', crc32c: null }))
    db.close()
  })

  it('drops an unfinished old version when the object changes, so it cannot fail later runs', () => {
    const db = new MigrationDB(':memory:', 'test:0xabc')
    db.addSources([obj('a.pdf')])
    db.recordSourceSuccess('gs://b/a.pdf', { ...MEMBER, cid: 'bafkreia' })
    db.resetPieceToPending('bafkreia')
    db.addSources([obj('a.pdf', 'gen-new')])
    db.recordSourceSuccess('gs://b/a.pdf', { ...MEMBER, cid: 'bafkreib' })
    expect(db.counts()).toMatchObject({ total: 1, done: 1, pending: 0 })
    db.close()
  })

  it('drops an oversized old version when the object changes', () => {
    const db = new MigrationDB(':memory:', 'test:0xabc')
    db.addSources([obj('a.pdf')])
    db.recordSourceSuccess('gs://b/a.pdf', { ...MEMBER, cid: 'bafkreia' })
    db.markOversized(['bafkreia'])
    db.addSources([obj('a.pdf', 'gen-new')])
    db.recordSourceSuccess('gs://b/a.pdf', { ...MEMBER, cid: 'bafkreib' })
    expect(db.counts()).toMatchObject({ total: 1, done: 1, oversized: 0 })
    db.close()
  })

  it('drops an old version whose object failed to restage before it changed', () => {
    const db = new MigrationDB(':memory:', 'test:0xabc')
    db.addSources([obj('a.pdf')])
    db.recordSourceSuccess('gs://b/a.pdf', { ...MEMBER, cid: 'bafkreia' })
    db.resetPieceToPending('bafkreia')
    db.recordSourceFailure('gs://b/a.pdf', 'HTTP 503', 'other')
    db.addSources([obj('a.pdf', 'gen-new')])
    db.recordSourceSuccess('gs://b/a.pdf', { ...MEMBER, cid: 'bafkreib' })
    expect(db.counts()).toMatchObject({ total: 1, done: 1, pending: 0 })
    db.close()
  })

  it('drops an old version the startup sweep resets after the object changed', () => {
    const db = new MigrationDB(':memory:', 'test:0xabc')
    db.addSources([obj('a.pdf')])
    db.recordSourceSuccess('gs://b/a.pdf', { ...MEMBER, cid: 'bafkreia' })
    db.addSources([obj('a.pdf', 'gen-new')])
    db.resetPieceToPending('bafkreia')
    expect(gcsSource(db, fakeBucket({})).pending()).toEqual(['gs://b/a.pdf'])
    db.recordSourceSuccess('gs://b/a.pdf', { ...MEMBER, cid: 'bafkreib' })
    expect(db.counts()).toMatchObject({ total: 1, done: 1, pending: 0 })
    db.close()
  })

  it('forgets a never-imported object the bucket no longer lists', () => {
    const db = new MigrationDB(':memory:', 'test:0xabc')
    list(db, [obj('gone.pdf'), obj('kept.pdf'), obj('done.pdf')])
    db.recordSourceSuccess('gs://b/done.pdf', { ...MEMBER, cid: 'bafkreia' })
    list(db, [obj('kept.pdf')])
    expect(db.sources().map((s) => s.url)).toEqual(['gs://b/done.pdf', 'gs://b/kept.pdf'])
    db.close()
  })

  it('keeps an old version that another object still maps to', () => {
    const db = new MigrationDB(':memory:', 'test:0xabc')
    db.addSources([obj('a.pdf'), obj('copy.pdf')])
    db.recordSourceSuccess('gs://b/a.pdf', { ...MEMBER, cid: 'bafkreia' })
    db.recordSourceSuccess('gs://b/copy.pdf', { ...MEMBER, cid: 'bafkreia', url: 'gs://b/copy.pdf' })
    db.resetPieceToPending('bafkreia')
    db.addSources([obj('a.pdf', 'gen-new')])
    expect(db.pendingSources()).toEqual(['gs://b/a.pdf', 'gs://b/copy.pdf'])
    db.close()
  })

  it('drops the old entry when an object is staged again under a new CID', () => {
    const db = new MigrationDB(':memory:', 'test:0xabc')
    db.addSources([obj('a.pdf')], KEY_A)
    db.recordSourceSuccess('gs://b/a.pdf', { ...MEMBER, cid: 'bafkreia' })
    db.resetPieceToPending('bafkreia')
    // An encrypted object gets a fresh key each time, so the same bytes stage to another CID.
    db.recordSourceSuccess('gs://b/a.pdf', { ...MEMBER, cid: 'bafkreib' })
    expect(db.counts()).toMatchObject({ total: 1, done: 1, pending: 0 })
    db.close()
  })

  it('maps a second object with the same content to the existing CID without restaging it', () => {
    const db = new MigrationDB(':memory:', 'test:0xabc')
    db.addSources([obj('a.pdf'), obj('copy.pdf')])
    expect(db.recordSourceSuccess('gs://b/a.pdf', { ...MEMBER, cid: 'bafkreia' })).toBe(true)
    expect(db.recordSourceSuccess('gs://b/copy.pdf', { ...MEMBER, cid: 'bafkreia', url: 'gs://b/copy.pdf' })).toBe(
      false
    )
    expect(db.pendingSources()).toEqual([])
    expect(db.counts()).toMatchObject({ total: 1, done: 1 })
    db.close()
  })

  it('re-queues an object whose piece the startup sweep reset', () => {
    const db = new MigrationDB(':memory:', 'test:0xabc')
    db.addSources([obj('a.pdf')])
    db.recordSourceSuccess('gs://b/a.pdf', { ...MEMBER, cid: 'bafkreia' })
    db.resetPieceToPending('bafkreia')
    expect(db.pendingSources()).toEqual(['gs://b/a.pdf'])
    db.close()
  })

  it('registers a listing all or nothing', () => {
    const db = new MigrationDB(':memory:', 'test:0xabc')
    const broken = { ...obj('b.pdf'), generation: undefined as unknown as string }
    expect(() => db.addSources([obj('a.pdf'), broken])).toThrow()
    expect(db.sources()).toEqual([])
    db.close()
  })

  it('sweeps only the replaced CID when an object imports, not the whole scope', () => {
    const db = new MigrationDB(':memory:', 'test:0xabc')
    list(db, [obj('a.pdf'), obj('x.pdf')])
    db.recordSourceSuccess('gs://b/x.pdf', { ...MEMBER, cid: 'bafkreix', url: 'gs://b/x.pdf' })
    db.resetPieceToPending('bafkreix')
    // x.pdf is deleted: its unfinished piece is an orphan the next listing sweeps.
    list(db, [obj('a.pdf')])
    db.recordSourceSuccess('gs://b/a.pdf', { ...MEMBER, cid: 'bafkreia' })
    expect(db.counts()).toMatchObject({ total: 2, pending: 1 })
    db.addSources([obj('a.pdf')])
    expect(db.counts()).toMatchObject({ total: 1, pending: 0 })
    db.close()
  })

  it('keeps the last imported CID until the new generation lands', () => {
    const db = new MigrationDB(':memory:', 'test:0xabc')
    db.addSources([obj('a.pdf')])
    db.recordSourceSuccess('gs://b/a.pdf', { ...MEMBER, cid: 'bafkreia' })
    db.addSources([obj('a.pdf', 'gen-new')])
    expect(db.pendingSources()).toEqual(['gs://b/a.pdf'])
    db.recordSourceFailure('gs://b/a.pdf', 'HTTP 503', 'source_gateway_5xx')
    expect(db.sources()[0]?.cid).toBe('bafkreia')
    db.recordSourceSuccess('gs://b/a.pdf', { ...MEMBER, cid: 'bafkreib' })
    expect(db.sources()[0]?.cid).toBe('bafkreib')
    expect(db.pendingSources()).toEqual([])
    db.close()
  })

  it('keeps the imported version of a changed object the bucket then deleted', () => {
    const db = new MigrationDB(':memory:', 'test:0xabc')
    list(db, [obj('a.pdf')])
    db.recordSourceSuccess('gs://b/a.pdf', { ...MEMBER, cid: 'bafkreia' })
    list(db, [obj('a.pdf', 'gen-new')])
    list(db, [])
    expect(db.pendingSources()).toEqual([])
    expect(db.sources()[0]).toMatchObject({ cid: 'bafkreia', generation: 'gen-a.pdf' })
    db.close()
  })

  it('forgets a deleted object whose import never finished', () => {
    const db = new MigrationDB(':memory:', 'test:0xabc')
    list(db, [obj('a.pdf')])
    db.recordSourceSuccess('gs://b/a.pdf', { ...MEMBER, cid: 'bafkreia' })
    db.resetPieceToPending('bafkreia')
    list(db, [])
    expect(db.sources()).toEqual([])
    // The run's first read of pending work sweeps the piece nothing maps to.
    expect(gcsSource(db, fakeBucket({})).pending()).toEqual([])
    expect(db.counts()).toMatchObject({ total: 0 })
    db.close()
  })

  it('counts an object whose restage failed once', () => {
    const db = new MigrationDB(':memory:', 'test:0xabc')
    db.addSources([obj('a.pdf')])
    db.recordSourceSuccess('gs://b/a.pdf', { ...MEMBER, cid: 'bafkreia' })
    db.resetPieceToPending('bafkreia')
    db.recordSourceFailure('gs://b/a.pdf', 'HTTP 503', 'source_gateway_5xx')
    expect(db.counts()).toMatchObject({ total: 1 })
    expect(db.failures()).toEqual([{ cid: 'gs://b/a.pdf', error: 'HTTP 503', category: 'source_gateway_5xx' }])
    db.close()
  })

  it('counts a failed object as failed in the summary so the run exits non-zero', () => {
    const db = new MigrationDB(':memory:', 'test:0xabc')
    db.addSources([obj('a.pdf'), obj('b.pdf')])
    db.recordSourceFailure('gs://b/a.pdf', 'HTTP 403', 'other')
    expect(db.counts()).toMatchObject({ total: 2, failed: 1, pending: 1 })
    expect(db.failures()).toEqual([{ cid: 'gs://b/a.pdf', error: 'HTTP 403', category: 'other' }])
    expect(db.pendingSources()).toEqual(['gs://b/a.pdf', 'gs://b/b.pdf'])
    db.close()
  })

  it('refuses to switch an object between plain and encrypted, registering nothing', () => {
    const db = new MigrationDB(':memory:', 'test:0xabc')
    db.addSources([obj('a.pdf'), obj('staged.pdf')])
    db.recordSourceSuccess('gs://b/staged.pdf', { ...MEMBER, cid: 'bafkreis' })
    const refusal = /source was migrated without --encrypt.*re-run it that way$/
    expect(() => db.assertSourceMode(KEY_A)).toThrow(refusal)
    expect(() => db.addSources([obj('new.pdf'), obj('a.pdf')], KEY_A)).toThrow(refusal)
    expect(db.sources().map((s) => s.url)).toEqual(['gs://b/a.pdf', 'gs://b/staged.pdf'])
    db.close()
  })

  it("refuses the other mode while a deleted object's staged member is left", () => {
    const db = new MigrationDB(':memory:', 'test:0xabc')
    db.addSources([obj('a.pdf')])
    db.recordSourceSuccess('gs://b/a.pdf', { ...MEMBER, cid: 'bafkreia' })
    db.finishListing()
    expect(() => db.addSources([obj('new.pdf')], KEY_A)).toThrow(/source was migrated without --encrypt/)
    expect(db.donePiecesFreeForPacking().map((p) => p.cid)).toEqual(['bafkreia'])
    db.close()
  })

  it("refuses the other mode while a replaced version's staged member is left and no object is", () => {
    const db = new MigrationDB(':memory:', 'test:0xabc')
    list(db, [obj('a.pdf')])
    db.recordSourceSuccess('gs://b/a.pdf', { ...MEMBER, cid: 'bafkreia' })
    list(db, [obj('a.pdf', 'gen-new')])
    db.recordSourceSuccess('gs://b/a.pdf', { ...MEMBER, cid: 'bafkreib' })
    db.resetPieceToPending('bafkreib')
    db.finishListing()
    expect(db.sources()).toEqual([])
    expect(db.donePiecesFreeForPacking().map((p) => p.cid)).toEqual(['bafkreia'])
    expect(() => db.addSources([obj('new.pdf')], KEY_A)).toThrow(/source was migrated without --encrypt/)
    db.close()
  })

  it('refuses to stage an object in the other mode than its scope was recorded in', async () => {
    const db = new MigrationDB(':memory:', 'test:0xabc')
    db.addSources([obj('a.pdf')], KEY_A)
    const stage = gcsSource(db, fakeBucket({})).stage('gs://b/a.pdf', '/nonexistent', {})
    await expect(stage).rejects.toThrow(`source was migrated with --encrypt under group key ${KEY_A}`)
    db.close()
  })

  it('lets a source switch mode while nothing of it is staged', () => {
    const db = new MigrationDB(':memory:', 'test:0xabc')
    db.addSources([obj('a.pdf')])
    db.addSources([obj('a.pdf'), obj('b.pdf')], KEY_A)
    expect(db.sources().map((s) => s.groupKeyId)).toEqual([KEY_A, KEY_A])
    db.recordSourceSuccess('gs://b/a.pdf', { ...MEMBER, cid: 'bafkreia' })
    expect(() => db.addSources([obj('a.pdf')])).toThrow(/source was migrated with --encrypt/)
    db.close()
  })

  it('records the group key id each object was encrypted under', () => {
    const db = new MigrationDB(':memory:', 'test:0xabc')
    db.addSources([obj('a.pdf')], KEY_A)
    expect(db.sources().map((s) => [s.url, s.groupKeyId])).toEqual([['gs://b/a.pdf', KEY_A]])
    db.close()
  })

  it('refuses to move an object to another group key', () => {
    const db = new MigrationDB(':memory:', 'test:0xabc')
    db.addSources([obj('a.pdf')], KEY_A)
    db.recordSourceSuccess('gs://b/a.pdf', { ...MEMBER, cid: 'bafkreia' })
    expect(() => db.addSources([obj('a.pdf')], KEY_B)).toThrow(
      `source was migrated with --encrypt under group key ${KEY_A}`
    )
    db.close()
  })

  it('keeps the mode a 3.0.0 database recorded only on its objects', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'fp-gcs-old-db-'))
    try {
      // The 3.0.0 schema of the two tables the mode check reads: there is no source_modes table.
      const old = new DatabaseSync(join(dir, 'migrate.db'))
      old.exec(`
        CREATE TABLE pieces (
          scope TEXT NOT NULL, cid TEXT NOT NULL, piece_cid TEXT, raw_size INTEGER, gateway TEXT, url TEXT,
          member_car_path TEXT, member_sha256 TEXT, status TEXT NOT NULL DEFAULT 'pending', error TEXT,
          failure_category TEXT, updated_at TEXT NOT NULL, PRIMARY KEY (scope, cid)
        );
        CREATE TABLE sources (
          scope TEXT NOT NULL, url TEXT NOT NULL, size INTEGER NOT NULL, generation TEXT NOT NULL, crc32c TEXT,
          cid TEXT, cid_generation TEXT, error TEXT, failure_category TEXT, group_key_id TEXT,
          updated_at TEXT NOT NULL, PRIMARY KEY (scope, url)
        );
      `)
      const piece = old.prepare(
        `INSERT INTO pieces (scope, cid, gateway, status, updated_at) VALUES (?, 'bafkreia', 'gcs', 'done', 'then')`
      )
      const source = old.prepare(
        `INSERT INTO sources (scope, url, size, generation, cid, cid_generation, group_key_id, updated_at)
         VALUES (?, ?, 10, 'gen-1', 'bafkreia', 'gen-1', ?, 'then')`
      )
      for (const scope of ['encrypted', 'plain', 'mixed']) piece.run(scope)
      source.run('encrypted', 'gs://b/a.pdf', KEY_A)
      source.run('plain', 'gs://b/a.pdf', null)
      // 3.0.0 could not write this one; a scope whose objects disagree keeps the encrypted mode.
      source.run('mixed', 'gs://b/a.pdf', null)
      source.run('mixed', 'gs://b/b.pdf', KEY_A)
      old.close()

      const plainRefusal = /source was migrated without --encrypt/
      const encryptedRefusal = `source was migrated with --encrypt under group key ${KEY_A}`
      for (const scope of ['encrypted', 'mixed']) {
        const db = new MigrationDB(join(dir, 'migrate.db'), scope)
        const before = db.sources()
        expect(() => db.addSources([obj('new.pdf')])).toThrow(encryptedRefusal)
        expect(() => db.assertSourceMode(undefined, { staging: true })).toThrow(encryptedRefusal)
        expect(db.sources()).toEqual(before)
        db.addSources([obj('new.pdf')], KEY_A)
        db.close()
      }
      const db = new MigrationDB(join(dir, 'migrate.db'), 'plain')
      expect(() => db.addSources([obj('new.pdf')], KEY_A)).toThrow(plainRefusal)
      expect(db.sources().map((s) => [s.url, s.groupKeyId])).toEqual([['gs://b/a.pdf', null]])
      db.addSources([obj('new.pdf')])
      db.close()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
