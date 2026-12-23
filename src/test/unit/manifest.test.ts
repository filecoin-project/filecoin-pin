import { describe, expect, it } from 'vitest'
import {
  encodeHead,
  identityOf,
  type ManifestHeader,
  type ManifestRecord,
  readHead,
  readRecords,
  type SourceType,
  writeSegments,
} from '../../migrate/manifest.js'

const lines = (...records: unknown[]): Uint8Array =>
  new TextEncoder().encode(records.map((r) => `${JSON.stringify(r)}\n`).join(''))

function header(type: SourceType, changes: Partial<ManifestHeader> = {}): ManifestHeader {
  return {
    format: 'backup-manifest/1',
    requires: [],
    owner: '0xabc',
    chainId: 314159,
    network: 'calibration',
    source: { id: '9f2c7a1e0b3d4c5f', type },
    snapshot: { seq: 1, at: '2026-12-22T18:00:00Z', complete: true, objects: 2, bytes: 30 },
    encryption: null,
    dataSets: [
      { dataSetId: '812', providerId: '4' },
      { dataSetId: '813', providerId: '9' },
    ],
    segments: [],
    prevHead: null,
    ...changes,
  }
}

/** Write `records`, store the segments under made-up piece CIDs, and read the snapshot back through its head. */
async function roundTrip(
  type: SourceType,
  records: ManifestRecord[],
  changes: Partial<ManifestHeader> = {},
  limits?: { maxRecords?: number; maxBytes?: number }
) {
  const stored = new Map<string, Uint8Array>()
  const segments: ManifestHeader['segments'] = []
  for await (const segment of writeSegments(type, records, limits)) {
    const pieceCid = `segment-${segments.length}`
    stored.set(pieceCid, segment.bytes)
    segments.push({ pieceCid, records: segment.records })
  }
  // The head's totals are of the objects still in the source.
  const live = records.filter((record) => record.t === 'obj' && !record.deletedAt) as { size: number }[]
  const snapshot = {
    ...header(type).snapshot,
    objects: live.length,
    bytes: live.reduce((sum, record) => sum + record.size, 0),
  }
  const read = await readHead(encodeHead(header(type, { snapshot, ...changes, segments })))
  const out: { segment: number; record: ManifestRecord }[] = []
  for await (const entry of readRecords(read, (cid) => stored.get(cid) as Uint8Array)) out.push(entry)
  return { header: read, stored, entries: out, records: out.map((entry) => entry.record) }
}

async function drain(iterable: AsyncIterable<unknown>): Promise<void> {
  for await (const _ of iterable) {
    // read to the end
  }
}

describe('round trip', () => {
  it('unpacked objects of a bucket, with a deleted one, a failed newer version and a never-backed-up one', async () => {
    const records: ManifestRecord[] = [
      { t: 'obj', name: 'a.bin', url: 'https://h/a.bin?generation=1', size: 10, gen: '1', piece: 'bafk-a', in: [0, 1] },
      { t: 'obj', name: 'b.bin', size: 20, piece: 'bafk-b', in: [0], deletedAt: '2026-12-22T18:00:00Z' },
      { t: 'obj', name: 'c.bin', size: 5, piece: 'bafk-c', in: [0], lastError: 'changed while it was read' },
      { t: 'fail', name: 'd.bin', error: 'empty object' },
    ]
    const read = await roundTrip('gcs', records)
    expect(read.records).toEqual(records)
    expect(read.header).toEqual(
      header('gcs', {
        segments: [{ pieceCid: 'segment-0', records: 4 }],
        snapshot: { ...header('gcs').snapshot, objects: 2, bytes: 15 },
      })
    )
  })

  it('packed objects of a bucket', async () => {
    const records: ManifestRecord[] = [
      { t: 'pack', i: 0, pieceCid: 'bafk-pack0', size: 1000, in: [0, 1] },
      { t: 'obj', name: 'scans/a.tiff', size: 10, gen: '17', crc32c: 'AAAAAA==', cid: 'bafy-a', pack: 0 },
      { t: 'obj', name: 'scans/b.tiff', size: 20, gen: '18', crc32c: 'AAAAAQ==', cid: 'bafy-b', pack: 0 },
    ]
    expect((await roundTrip('gcs', records)).records).toEqual(records)
  })

  it('a CID list', async () => {
    const records: ManifestRecord[] = [
      { t: 'pack', i: 0, pieceCid: 'bafk-pack0', size: 1000, in: [0] },
      { t: 'obj', cid: 'bafy-a', size: 10, pack: 0 },
      { t: 'obj', cid: 'bafy-b', size: 20, pack: 0 },
    ]
    expect((await roundTrip('cids', records)).records).toEqual(records)
  })

  it('sealed packs of a private backup', async () => {
    const records: ManifestRecord[] = [
      { t: 'pack', i: 0, pieceCid: 'bafk-sealed', size: 1000, sealed: true, in: [0] },
      { t: 'obj', name: 'deed.pdf', size: 10, cid: 'bafy-a', pack: 0 },
    ]
    const encryption = { groupKeyId: '0x1234', mode: 'private' } as const
    const read = await roundTrip('gcs', records, { requires: ['sealed-packs'], encryption })
    expect(read.records).toEqual(records)
    expect(read.header.encryption).toEqual(encryption)
    await expect(roundTrip('gcs', records)).rejects.toThrow('a sealed pack without `sealed-packs`')
  })

  it('reads a segment that arrives as a stream in odd-sized chunks', async () => {
    const records: ManifestRecord[] = [{ t: 'obj', name: 'ü.bin', size: 1, piece: 'bafk-a', in: [0] }]
    const { stored } = await roundTrip('gcs', records)
    const bytes = stored.get('segment-0') as Uint8Array
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let at = 0; at < bytes.length; at += 3) controller.enqueue(bytes.subarray(at, at + 3))
        controller.close()
      },
    })
    const out: ManifestRecord[] = []
    const head = header('gcs', {
      snapshot: { ...header('gcs').snapshot, objects: 1, bytes: 1 },
      segments: [{ pieceCid: 's', records: 1 }],
    })
    for await (const { record } of readRecords(head, () => stream)) out.push(record)
    expect(out).toEqual(records)
  })
})

describe('chunking', () => {
  const objects = (count: number): ManifestRecord[] =>
    Array.from({ length: count }, (_, n) => ({ t: 'obj', name: `o${n}`, size: 1, piece: `bafk-${n}`, in: [0] }))

  it('starts a new segment at the record cap', async () => {
    const read = await roundTrip('gcs', objects(5), {}, { maxRecords: 2 })
    expect(read.header.segments.map((segment) => segment.records)).toEqual([2, 2, 1])
    expect(read.entries.map((entry) => entry.segment)).toEqual([0, 0, 1, 1, 2])
    expect(read.records).toEqual(objects(5))
  })

  it('starts a new segment at the byte cap', async () => {
    const oneLine = `${JSON.stringify(objects(1)[0])}\n`.length
    const read = await roundTrip('gcs', objects(3), {}, { maxBytes: oneLine * 2 })
    expect(read.header.segments.map((segment) => segment.records)).toEqual([2, 1])
    for (const bytes of read.stored.values()) expect(bytes.length).toBeLessThanOrEqual(oneLine * 2)
  })

  it('repeats a pack in the next segment and numbers packs from 0 in each', async () => {
    const records: ManifestRecord[] = [
      { t: 'pack', i: 7, pieceCid: 'bafk-pack7', size: 1000, in: [0] },
      { t: 'pack', i: 9, pieceCid: 'bafk-pack9', size: 1000, in: [0] },
      { t: 'obj', cid: 'bafy-a', size: 1, pack: 7 },
      { t: 'obj', cid: 'bafy-b', size: 1, pack: 9 },
      { t: 'obj', cid: 'bafy-c', size: 1, pack: 9 },
    ]
    const read = await roundTrip('cids', records, {}, { maxRecords: 4 })
    expect(read.entries).toEqual([
      { segment: 0, record: { t: 'pack', i: 0, pieceCid: 'bafk-pack7', size: 1000, in: [0] } },
      { segment: 0, record: { t: 'obj', cid: 'bafy-a', size: 1, pack: 0 } },
      { segment: 0, record: { t: 'pack', i: 1, pieceCid: 'bafk-pack9', size: 1000, in: [0] } },
      { segment: 0, record: { t: 'obj', cid: 'bafy-b', size: 1, pack: 1 } },
      { segment: 1, record: { t: 'pack', i: 0, pieceCid: 'bafk-pack9', size: 1000, in: [0] } },
      { segment: 1, record: { t: 'obj', cid: 'bafy-c', size: 1, pack: 0 } },
    ])
  })
})

describe('what the reader refuses, skips and ignores', () => {
  const object = { t: 'obj', name: 'a', size: 1, piece: 'bafk-a', in: [0] }
  const read = (head: ManifestHeader, segment: Uint8Array) => drain(readRecords(head, () => segment))
  const snapshot = { ...header('gcs').snapshot, objects: 1, bytes: 1 }
  const one = header('gcs', { snapshot, segments: [{ pieceCid: 's', records: 1 }] })
  const two = header('gcs', { snapshot, segments: [{ pieceCid: 's', records: 2 }] })

  it('refuses another major version, and bytes that are not a manifest', async () => {
    await expect(readHead(lines({ ...header('gcs'), format: 'backup-manifest/2' }))).rejects.toThrow(
      'this is backup-manifest/2; this reader reads backup-manifest/1 only'
    )
    await expect(readHead(lines({ format: 'pull-backup/1' }))).rejects.toThrow('not a backup manifest')
    await expect(readHead(new TextEncoder().encode('PK\u0003\u0004'))).rejects.toThrow('the header is not JSON')
    await expect(readHead(new Uint8Array())).rejects.toThrow('the header is not JSON')
  })

  it('stops at a required feature it does not know, and names it', async () => {
    const head = lines({ ...header('gcs'), requires: ['sealed-packs', 'gzip'] })
    await expect(readHead(head)).rejects.toThrow('this backup needs `gzip`')
  })

  it('refuses a header with a missing field', async () => {
    const { prevHead: _, ...noPrevHead } = header('gcs')
    await expect(readHead(lines(noPrevHead))).rejects.toThrow('`prevHead` must be a piece CID or null')
    expect(() => encodeHead(noPrevHead as ManifestHeader)).toThrow('`prevHead`')
  })

  it('skips a record type it does not know and passes unknown fields through', async () => {
    const out: ManifestRecord[] = []
    const segment = lines({ t: 'note', text: 'from a newer writer' }, { ...object, colour: 'blue' })
    for await (const { record } of readRecords(two, () => segment)) out.push(record)
    expect(out).toEqual([{ ...object, colour: 'blue' }])
  })

  it('refuses a second record for one identity, in one segment or across two', async () => {
    await expect(read(two, lines(object, { ...object, piece: 'bafk-other' }))).rejects.toThrow(
      'two records for a in one snapshot'
    )
    // A failure cannot replace the object's last good backup.
    await expect(read(two, lines(object, { t: 'fail', name: 'a', error: 'gone' }))).rejects.toThrow('two records for a')
    const twoSegments = header('gcs', {
      segments: [
        { pieceCid: 's', records: 1 },
        { pieceCid: 's', records: 1 },
      ],
    })
    await expect(read(twoSegments, lines(object))).rejects.toThrow('two records for a in one snapshot')
  })

  it('refuses a segment with another number of records than the head says', async () => {
    await expect(read(two, lines(object))).rejects.toThrow('segment s holds 1 records, the head says 2')
  })

  it("refuses records that do not add up to the head's totals, deleted objects left out", async () => {
    await expect(read(one, lines(object))).resolves.toBeUndefined()
    await expect(read(one, lines({ ...object, size: 2 }))).rejects.toThrow(
      'the records hold 1 objects of 2 bytes, the head says 1 of 1'
    )
    const gone = { ...object, name: 'b', deletedAt: '2026-12-22T18:00:00Z' }
    await expect(read(two, lines(object, gone))).resolves.toBeUndefined()
    await expect(
      read({ ...two, snapshot: { ...snapshot, objects: 2, bytes: 2 } }, lines(object, gone))
    ).rejects.toThrow('the records hold 1 objects of 1 bytes, the head says 2 of 2')
  })

  it('refuses an object whose pack is not in its segment', async () => {
    const packed = { t: 'obj', name: 'a', size: 1, cid: 'bafy-a', pack: 0 }
    await expect(read(one, lines(packed))).rejects.toThrow('names pack 0, which segment s does not hold')
  })

  it('refuses a record without its identity, or with both a piece and a pack', async () => {
    await expect(read(one, lines({ t: 'obj', size: 1, piece: 'bafk-a', in: [0] }))).rejects.toThrow('needs `name`')
    await expect(read(one, lines({ ...object, cid: 'bafy-a', pack: 0 }))).rejects.toThrow('exactly one of')
    await expect(read(one, new TextEncoder().encode('{oops\n'))).rejects.toThrow('line 1 of segment s is not JSON')
  })
})

describe('the writer', () => {
  it('refuses a second record for one identity', async () => {
    const twice: ManifestRecord[] = [
      { t: 'obj', url: 'https://h/a?generation=1', size: 1, piece: 'bafk-1', in: [0] },
      { t: 'obj', url: 'https://h/a?generation=2', size: 1, piece: 'bafk-2', in: [0] },
    ]
    await expect(drain(writeSegments('urls', twice))).rejects.toThrow('two records for https://h/a')
  })

  it('refuses an object whose pack was not given before it', async () => {
    const records: ManifestRecord[] = [{ t: 'obj', cid: 'bafy-a', size: 1, pack: 3 }]
    await expect(drain(writeSegments('cids', records))).rejects.toThrow('names pack 3')
  })
})

describe('identityOf', () => {
  it('is the name in a bucket, the CID in a CID list, and the URL without its generation in a URL list', () => {
    expect(identityOf('gcs', { name: 'a/b', url: 'https://h/x' })).toBe('a/b')
    expect(identityOf('s3', { name: 'a/b' })).toBe('a/b')
    expect(identityOf('cids', { cid: 'bafy-a', name: 'ignored' })).toBe('bafy-a')
    expect(identityOf('urls', { url: 'https://h/o/a.bin?alt=media&generation=17' })).toBe('https://h/o/a.bin?alt=media')
    expect(identityOf('urls', { url: 'https://h/o/a.bin?generation=18' })).toBe('https://h/o/a.bin')
    expect(() => identityOf('urls', { name: 'a' })).toThrow('needs `url`')
  })
})
