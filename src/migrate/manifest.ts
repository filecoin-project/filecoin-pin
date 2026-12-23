/**
 * `backup-manifest/1`: the stored map from each source object to the piece that holds it.
 *
 * A manifest is line-delimited JSON in several pieces. Segments hold the records, one JSON object per
 * line, at most {@link MAX_SEGMENT_RECORDS} lines and {@link MAX_SEGMENT_BYTES} bytes each. The head is
 * one line, the header, and names the segments in order by piece CID. Segments are stored before the
 * head, so the caller stores each segment, collects its piece CID, and then encodes the head.
 *
 * One snapshot holds one record per object identity: an `obj` with its last good backup (a later
 * deletion or failure is a field on it), or a `fail` for an object that was never backed up.
 *
 * This module reads and writes bytes only: no network, no wallet. The backup website writes the same
 * format, so a change here must keep its reader working.
 */

export const MANIFEST_FORMAT = 'backup-manifest/1'
export const MAX_SEGMENT_RECORDS = 100_000
export const MAX_SEGMENT_BYTES = 32 * 1024 * 1024
/** The `requires` entries this reader understands. */
export const KNOWN_FEATURES: readonly string[] = ['sealed-packs']

export type SourceType = 'gcs' | 's3' | 'urls' | 'cids'

export type ManifestHeader = {
  format: typeof MANIFEST_FORMAT
  /** Features a reader must understand to restore correctly; a reader stops at one it does not know. */
  requires: string[]
  /** Tool and version that wrote it, for bug reports. */
  writer?: string
  /** The wallet that pays for the data sets, lowercase. */
  owner: string
  chainId: number
  /** A name for the chain, such as `mainnet` or `calibration`. `chainId` is what identifies it. */
  network: string
  source: { id: string; type: SourceType; url?: string }
  snapshot: {
    seq: number
    /** When the listing started, as an ISO 8601 UTC time. */
    at: string
    /** Whether the listing finished; only then are missing objects marked deleted. */
    complete: boolean
    /** How many `obj` records are not marked deleted, and the sum of their `size`. A reader checks both. */
    objects: number
    bytes: number
  }
  encryption: null | { groupKeyId: string; mode: 'encrypt' | 'private' }
  /** Where this backup's pieces were committed. Records refer to these by position. */
  dataSets: { dataSetId: string; providerId: string }[]
  /** The pieces that hold the records, in reading order. */
  segments: { pieceCid: string; records: number }[]
  /** Piece CID of the head this one follows, or null for a source's first. */
  prevHead: string | null
  /**
   * Set to `prevHead` when that head was unsigned and this head's signer chose to vouch for it: this
   * signature then adopts records the owner had not signed before. Absent otherwise.
   */
  vouchesFor?: string
  /**
   * The owner's signature and the scheme it was made with. A head without one, or with a scheme the
   * reader does not know, is unsigned.
   */
  signature?: { scheme: string; value: string }
}

export type ObjRecord = {
  t: 'obj'
  /** gcs, s3: the object's name in the bucket. Its identity. */
  name?: string
  /** The exact URL that was read. For a `urls` source, its identity once `generation` is removed. */
  url?: string
  /** Root CID of the member inside its pack. For a `cids` source, its identity. */
  cid?: string
  /** Plaintext bytes of the object as backed up. */
  size: number
  /** Generation or version id of the backed-up version. */
  gen?: string
  /** The source's CRC32C of the backed-up bytes, base64. */
  crc32c?: string
  /** Unpacked: the piece that is exactly this object's bytes. */
  piece?: string
  /** Packed: the `i` of the pack that holds it, in the same segment. */
  pack?: number
  /** Unpacked: positions in the header's `dataSets` where `piece` is committed. */
  in?: number[]
  /** When a complete listing first no longer showed the object. The backup above is still restorable. */
  deletedAt?: string
  /** Why the newest version could not be backed up. The backup above is the last good one. */
  lastError?: string
}

export type PackRecord = {
  t: 'pack'
  /** Number of the pack within its segment. */
  i: number
  pieceCid: string
  size: number
  /** A `--private` pack: open the outer envelope first. Needs `sealed-packs` in `requires`. */
  sealed?: boolean
  in: number[]
}

/** An object that was never backed up. */
export type FailRecord = { t: 'fail'; name?: string; url?: string; cid?: string; error: string }

export type ManifestRecord = ObjRecord | PackRecord | FailRecord

export class ManifestError extends Error {
  override name = 'ManifestError'
}

type Bytes = Uint8Array | ReadableStream<Uint8Array> | AsyncIterable<Uint8Array>
type Json = Record<string, unknown>

const encoder = new TextEncoder()
const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value)
const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0
const isText = (value: unknown): value is string => typeof value === 'string' && value !== ''
const isPositions = (value: unknown): value is number[] => Array.isArray(value) && value.every(isCount)

function check(condition: boolean, problem: string): asserts condition {
  if (!condition) throw new ManifestError(problem)
}

const IDENTITY_FIELD = { gcs: 'name', s3: 'name', urls: 'url', cids: 'cid' } as const

/**
 * What makes two records the same object in a source: the name in a bucket, the URL without its
 * `generation` parameter in a URL list (so a new version replaces the old one), the CID in a CID list.
 */
export function identityOf(type: SourceType, record: { name?: string; url?: string; cid?: string }): string {
  const field = IDENTITY_FIELD[type]
  const value = record[field]
  check(isText(value), `a record of a ${type} source needs \`${field}\``)
  if (type !== 'urls') return value
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new ManifestError(`not a URL: ${value}`)
  }
  url.searchParams.delete('generation')
  return url.toString()
}

function checkRecord(record: ManifestRecord): void {
  if (record.t === 'pack') {
    check(isCount(record.i) && isText(record.pieceCid) && isCount(record.size), 'a pack needs `i`, `pieceCid`, `size`')
    check(isPositions(record.in), 'a pack needs `in`')
    return
  }
  if (record.t === 'fail') {
    check(isText(record.error), 'a fail record needs `error`')
    return
  }
  check(isCount(record.size), 'an obj record needs `size`')
  check((record.piece == null) !== (record.pack == null), 'an obj record needs exactly one of `piece` and `pack`')
  if (record.piece == null) check(isCount(record.pack) && isText(record.cid), 'a packed obj needs `cid`')
  else check(isText(record.piece) && isPositions(record.in), 'an unpacked obj needs `in`')
}

function checkHeader(header: unknown): asserts header is ManifestHeader {
  check(isObject(header), 'the header is not a JSON object')
  const { requires, source, snapshot, encryption, dataSets, segments, prevHead, signature } = header
  check(Array.isArray(requires) && requires.every(isText), 'header: `requires` must be a list of names')
  check(isText(header.owner) && isCount(header.chainId) && isText(header.network), 'header: owner, chainId, network')
  check(
    isObject(source) && isText(source.id) && ['gcs', 's3', 'urls', 'cids'].includes(source.type as string),
    'header: `source` needs `id` and a known `type`'
  )
  check(
    isObject(snapshot) &&
      isCount(snapshot.seq) &&
      isText(snapshot.at) &&
      typeof snapshot.complete === 'boolean' &&
      isCount(snapshot.objects) &&
      isCount(snapshot.bytes),
    'header: `snapshot` needs seq, at, complete, objects, bytes'
  )
  check(
    encryption === null ||
      (isObject(encryption) &&
        isText(encryption.groupKeyId) &&
        ['encrypt', 'private'].includes(encryption.mode as string)),
    'header: `encryption` must be null or name a group key and a mode'
  )
  check(
    Array.isArray(dataSets) && dataSets.every((d) => isObject(d) && isText(d.dataSetId) && isText(d.providerId)),
    'header: `dataSets`'
  )
  check(
    Array.isArray(segments) && segments.every((s) => isObject(s) && isText(s.pieceCid) && isCount(s.records)),
    'header: `segments`'
  )
  check(prevHead === null || isText(prevHead), 'header: `prevHead` must be a piece CID or null')
  check(
    header.vouchesFor === undefined || (prevHead !== null && header.vouchesFor === prevHead),
    'header: `vouchesFor` must be the `prevHead`'
  )
  check(
    signature === undefined || (isObject(signature) && isText(signature.scheme) && isText(signature.value)),
    'header: `signature` must be a scheme and a value'
  )
}

/** The head piece: the header as one line. Store every segment first, so `header.segments` names stored pieces. */
export function encodeHead(header: ManifestHeader): Uint8Array {
  check(header.format === MANIFEST_FORMAT, `this writer writes ${MANIFEST_FORMAT}`)
  checkHeader(header)
  return encoder.encode(`${JSON.stringify(header)}\n`)
}

/**
 * Encode records into segments. `obj.pack` names the `i` of a `pack` record given earlier; packs are
 * renumbered from 0 in each segment and written just before the first object that needs them, so a
 * pack whose objects span two segments is repeated in the second. Throws on a second record for one identity.
 */
export async function* writeSegments(
  type: SourceType,
  records: Iterable<ManifestRecord> | AsyncIterable<ManifestRecord>,
  limits: { maxRecords?: number; maxBytes?: number } = {}
): AsyncGenerator<{ bytes: Uint8Array; records: number }> {
  const maxRecords = limits.maxRecords ?? MAX_SEGMENT_RECORDS
  const maxBytes = limits.maxBytes ?? MAX_SEGMENT_BYTES
  const packs = new Map<number, PackRecord>()
  const seen = new Set<string>()
  let lines: Uint8Array[] = []
  let size = 0
  let local = new Map<number, number>()

  const flush = (): { bytes: Uint8Array; records: number } => {
    const bytes = new Uint8Array(size)
    let offset = 0
    for (const line of lines) {
      bytes.set(line, offset)
      offset += line.length
    }
    const segment = { bytes, records: lines.length }
    lines = []
    size = 0
    local = new Map()
    return segment
  }
  const encode = (record: ManifestRecord): Uint8Array => encoder.encode(`${JSON.stringify(record)}\n`)

  for await (const record of records) {
    checkRecord(record)
    if (record.t === 'pack') {
      check(!packs.has(record.i), `pack ${record.i} is given twice`)
      packs.set(record.i, record)
      continue
    }
    const identity = identityOf(type, record)
    check(!seen.has(identity), `two records for ${identity}`)
    seen.add(identity)

    // Built for the current segment, and again for a fresh one when they do not fit.
    const build = (): Uint8Array[] => {
      if (record.t !== 'obj' || record.pack == null) return [encode(record)]
      const pack = packs.get(record.pack)
      check(pack != null, `${identity} names pack ${record.pack}, which was not given before it`)
      const known = local.get(record.pack)
      const i = known ?? local.size
      const object = encode({ ...record, pack: i })
      if (known != null) return [object]
      local.set(record.pack, i)
      return [encode({ ...pack, i }), object]
    }
    let built = build()
    const bytes = (): number => built.reduce((sum, line) => sum + line.length, 0)
    if (lines.length > 0 && (lines.length + built.length > maxRecords || size + bytes() > maxBytes)) {
      // The new segment numbers its packs from 0, so the lines are built again for it.
      yield flush()
      built = build()
    }
    lines.push(...built)
    size += bytes()
  }
  if (lines.length > 0) yield flush()
}

async function* chunksOf(input: Bytes): AsyncGenerator<Uint8Array> {
  if (input instanceof Uint8Array) return yield input
  // getReader, not for-await: Safari's ReadableStream is not async-iterable.
  if (!('getReader' in input)) return yield* input
  const reader = input.getReader()
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return
      yield value
    }
  } finally {
    reader.releaseLock()
  }
}

async function* linesOf(input: Bytes): AsyncGenerator<string> {
  const decoder = new TextDecoder()
  let rest = ''
  for await (const chunk of chunksOf(input)) {
    const parts = (rest + decoder.decode(chunk, { stream: true })).split('\n')
    rest = parts.pop() as string
    yield* parts
  }
  rest += decoder.decode()
  if (rest !== '') yield rest
}

function parseLine(line: string, what: string): unknown {
  try {
    return JSON.parse(line)
  } catch {
    throw new ManifestError(`${what} is not JSON`)
  }
}

/**
 * Read a head piece. Refuses anything that is not a backup manifest, a major version other than 1,
 * and a manifest that requires a feature this reader does not know, naming it.
 */
export async function readHead(input: Bytes): Promise<ManifestHeader> {
  let first: string | undefined
  for await (const line of linesOf(input)) {
    first = line
    break
  }
  const header = parseLine(first ?? '', 'the header')
  const format = isObject(header) ? header.format : undefined
  check(typeof format === 'string' && format.startsWith('backup-manifest/'), 'not a backup manifest')
  check(format === MANIFEST_FORMAT, `this is ${format}; this reader reads ${MANIFEST_FORMAT} only: update the tool`)
  checkHeader(header)
  const unknown = header.requires.find((feature) => !KNOWN_FEATURES.includes(feature))
  check(unknown == null, `this backup needs \`${unknown}\`, which this reader does not know: update the tool`)
  return header
}

/**
 * Read every record of a snapshot, segment by segment in the header's order. `segment` is the position
 * in `header.segments`; an object's `pack` is the `i` of a pack earlier in the same segment.
 *
 * Records of an unknown `t` are skipped and unknown fields are passed through. It throws when a segment
 * has another number of lines than the header says, when an identity appears twice in the snapshot, when
 * an object names a pack its segment does not hold, when a sealed pack was not announced in `requires`,
 * and at the end when the objects not marked deleted are not `snapshot.objects` in number and `snapshot.bytes` in size.
 *
 * ponytail: keeps every identity in memory to catch duplicates, about 100 MB at a million objects;
 * sort segments by identity and compare neighbours if that gets too large for a browser.
 */
export async function* readRecords(
  header: ManifestHeader,
  fetchSegment: (pieceCid: string) => Bytes | Promise<Bytes>
): AsyncGenerator<{ segment: number; record: ManifestRecord }> {
  const seen = new Set<string>()
  let objects = 0
  let bytes = 0
  for (const [segment, { pieceCid, records }] of header.segments.entries()) {
    const packs = new Set<number>()
    let count = 0
    for await (const line of linesOf(await fetchSegment(pieceCid))) {
      count++
      const record = parseLine(line, `line ${count} of segment ${pieceCid}`) as ManifestRecord
      if (!isObject(record) || !['obj', 'pack', 'fail'].includes(record.t)) continue
      checkRecord(record)
      if (record.t === 'pack') {
        check(!packs.has(record.i), `segment ${pieceCid} numbers two packs ${record.i}`)
        check(!record.sealed || header.requires.includes('sealed-packs'), 'a sealed pack without `sealed-packs`')
        packs.add(record.i)
      } else {
        const identity = identityOf(header.source.type, record)
        check(!seen.has(identity), `two records for ${identity} in one snapshot`)
        seen.add(identity)
        if (record.t === 'obj' && record.deletedAt == null) {
          objects++
          bytes += record.size
        }
        if (record.t === 'obj' && record.pack != null) {
          check(
            packs.has(record.pack),
            `${identity} names pack ${record.pack}, which segment ${pieceCid} does not hold`
          )
        }
      }
      yield { segment, record }
    }
    check(count === records, `segment ${pieceCid} holds ${count} records, the head says ${records}`)
  }
  const { snapshot } = header
  check(
    objects === snapshot.objects && bytes === snapshot.bytes,
    `the records hold ${objects} objects of ${bytes} bytes, the head says ${snapshot.objects} of ${snapshot.bytes}`
  )
}
