/**
 * Store a source's manifest with its backup, and read one back: what lets `restore` run on a machine
 * that does not have the state database. The format is in manifest.ts.
 */

import { createHash, randomBytes } from 'node:crypto'
import { calculate as calculatePieceCid } from '@filoz/synapse-core/piece'
import { CID } from 'multiformats/cid'
import type { MigrationDB, RestoreRow } from './db.js'
import type { UploadContextLike } from './direct-upload.js'
import { parseGcsUrl } from './gcs.js'
import {
  encodeHead,
  type FailRecord,
  type ManifestHeader,
  type ObjRecord,
  type PackRecord,
  readHead,
  readRecords,
  writeSegments,
} from './manifest.js'

/** The part of an upload context a manifest needs. */
export type ManifestContext = Pick<UploadContextLike, 'providerId' | 'store' | 'commit'>

export interface StoreManifestOptions {
  /** The source as `backup` keys it, `gs://bucket/prefix`. */
  source: string
  owner: string
  chainId: number
  network: string
  /** When this run's listing started. */
  listedAt: Date
  writer?: string
  /** The data sets this run wrote to; each gets a copy. Older ones the backup names may have ended. */
  dataSetIds: string[]
  /** A context bound to an existing data set. */
  contextFor: (dataSetId: string) => Promise<ManifestContext>
}

const nameIn = (bucket: string, url: string): string => url.slice(`gs://${bucket}/`.length)

/** The records of a source's backup and the data sets they refer to, from the state database. */
export function manifestRecords(
  db: MigrationDB,
  bucket: string
): { records: Array<ObjRecord | PackRecord | FailRecord>; dataSets: ManifestHeader['dataSets'] } {
  const dataSets: ManifestHeader['dataSets'] = []
  const copies = new Map<string, number[]>()
  for (const { pieceCid, providerId, dataSetId } of db.committedCopies()) {
    let at = dataSets.findIndex((dataSet) => dataSet.dataSetId === dataSetId)
    if (at < 0) at = dataSets.push({ dataSetId, providerId }) - 1
    copies.set(pieceCid, [...(copies.get(pieceCid) ?? []), at])
  }

  const packs = new Map<string, number>()
  const records: Array<ObjRecord | PackRecord | FailRecord> = []
  for (const row of db.manifestRows()) {
    const name = nameIn(bucket, row.url)
    // A size lost by an older database (see RestoreRow.size) cannot be written down as if it were known.
    if (row.pieceCid == null || row.pieceSize == null || row.size == null) {
      const error =
        row.pieceCid == null ? 'not backed up yet' : 'backed up, but its size was not recorded; re-run backup'
      records.push({ t: 'fail', name, error: row.error ?? error })
      continue
    }
    let pack = packs.get(row.pieceCid)
    if (pack == null) {
      pack = packs.size
      packs.set(row.pieceCid, pack)
      records.push({
        t: 'pack',
        i: pack,
        pieceCid: row.pieceCid,
        size: row.pieceSize,
        in: copies.get(row.pieceCid) ?? [],
      })
    }
    records.push({
      t: 'obj',
      name,
      size: row.size,
      gen: row.generation,
      ...(row.crc32c != null && { crc32c: row.crc32c }),
      cid: row.cid,
      pack,
      ...(row.deletedAt != null && { deletedAt: row.deletedAt }),
      ...(row.stale === 1 && { lastError: row.error ?? 'a newer version was listed but is not backed up yet' }),
    })
  }
  return { records, dataSets }
}

/**
 * Store the source's manifest in the data sets of `options.dataSetIds`, and return the piece CID of its
 * head. Returns the last one's, storing nothing, when nothing changed since, and null when no object
 * has been backed up.
 *
 * A manifest counts only once every copy has it: when some copy failed (`failed` says why) the next run
 * stores it again. Throws when no copy has it.
 * ponytail: the copies that did succeed then hold it twice, at about 0.003 USDFC a piece; skip pieces
 * already active in the data set if that adds up.
 */
export async function storeManifest(
  db: MigrationDB,
  options: StoreManifestOptions
): Promise<{ pieceCid: string; stored: boolean; failed: string[] } | null> {
  const gcs = parseGcsUrl(options.source)
  if (gcs == null) throw new Error(`only gs:// sources have a manifest; got ${options.source}`)
  const { records, dataSets } = manifestRecords(db, gcs.bucket)
  if (dataSets.length === 0) return null

  const pieces: Array<{ pieceCid: string; bytes: Uint8Array }> = []
  const segments: ManifestHeader['segments'] = []
  for await (const { bytes, records: count } of writeSegments('gcs', records)) {
    const pieceCid = String(await calculatePieceCid(bytes))
    pieces.push({ pieceCid, bytes })
    segments.push({ pieceCid, records: count })
  }
  const digest = createHash('sha256').update(JSON.stringify({ segments, dataSets })).digest('hex')
  const last = db.storedManifest()
  if (last?.digest === digest) return { pieceCid: last.headPieceCid, stored: false, failed: [] }
  if (options.dataSetIds.length === 0) throw new Error('this run wrote to no data set to store it in')

  const live = records.filter((record): record is ObjRecord => record.t === 'obj' && record.deletedAt == null)
  const sourceId = last?.sourceId ?? randomBytes(8).toString('hex')
  const seq = (last?.seq ?? 0) + 1
  const head = encodeHead({
    format: 'backup-manifest/1',
    requires: [],
    ...(options.writer != null && { writer: options.writer }),
    owner: options.owner.toLowerCase(),
    chainId: options.chainId,
    network: options.network,
    source: { id: sourceId, type: 'gcs', url: options.source },
    snapshot: {
      seq,
      at: options.listedAt.toISOString(),
      complete: true,
      objects: live.length,
      bytes: live.reduce((sum, object) => sum + object.size, 0),
    },
    encryption: null,
    dataSets,
    segments,
    prevHead: last?.headPieceCid ?? null,
  })
  const headPieceCid = String(await calculatePieceCid(head))
  pieces.push({ pieceCid: headPieceCid, bytes: head })

  const copies = await Promise.allSettled(
    options.dataSetIds.map(async (dataSetId) => {
      const context = await options.contextFor(dataSetId)
      for (const { pieceCid, bytes } of pieces) await context.store(bytes, { pieceCid: CID.parse(pieceCid) })
      // One transaction, so a head never lands without its segments.
      await context.commit({ pieces: pieces.map(({ pieceCid }) => ({ pieceCid: CID.parse(pieceCid) })) })
    })
  )
  const failures = copies.flatMap((copy) => (copy.status === 'rejected' ? [copy.reason] : []))
  if (failures.length === copies.length) throw failures[0]
  const failed = failures.map((reason) => (reason instanceof Error ? reason.message : String(reason)))
  if (failed.length === 0) db.recordManifest({ sourceId, seq, headPieceCid, digest })
  return { pieceCid: headPieceCid, stored: true, failed }
}

/**
 * What a restore of `source` needs, from the stored manifest whose head is the piece `pieceCid`: the
 * same plan `MigrationDB.restorePlan` makes from the state database. `fetchPiece` returns a piece's
 * bytes checked against its CID, so the one CID the caller trusts vouches for every record.
 */
export async function manifestPlan(options: {
  pieceCid: string
  /** `network:address:`, as in the state database. */
  owner: string
  /** `gs://bucket/object`, or a prefix. */
  source: string
  fetchPiece: (pieceCid: string) => Promise<Uint8Array>
  log: (line: string) => void
}): Promise<{ objects: RestoreRow[]; notBackedUp: number; recorded: string[] }> {
  const { pieceCid, owner, source, fetchPiece, log } = options
  const head = readHead(await fetchPiece(pieceCid))
  if (`${head.network}:${head.owner.toLowerCase()}:` !== owner) {
    throw new Error(`manifest ${pieceCid} is for wallet ${head.owner} on ${head.network}, not this one`)
  }
  const gcs = parseGcsUrl(head.source.url ?? '')
  if (head.source.type !== 'gcs' || gcs == null) {
    throw new Error(`manifest ${pieceCid} lists a ${head.source.type} source; restore reads gs:// backups`)
  }
  // It would restore what it has and look complete.
  if (!source.startsWith(head.source.url ?? '')) {
    throw new Error(`manifest ${pieceCid} covers only ${head.source.url}; ${source} is more than that`)
  }
  const matching: RestoreRow[] = []
  const missing: string[] = []
  let packs = new Map<number, PackRecord>()
  let current = -1
  for await (const { segment, record } of readRecords(head, fetchPiece)) {
    if (segment !== current) {
      packs = new Map()
      current = segment
    }
    if (record.t === 'pack') {
      packs.set(record.i, record)
      continue
    }
    const url = `gs://${gcs.bucket}/${record.name}`
    if (!url.startsWith(source)) continue
    if (record.t === 'fail') {
      missing.push(url)
      continue
    }
    const pack = record.pack == null ? undefined : packs.get(record.pack)
    if (pack == null || record.cid == null) throw new Error(`${url} is not in a pack; restore reads packed backups`)
    matching.push({
      url,
      cid: record.cid,
      size: record.size,
      crc32c: record.crc32c ?? null,
      encrypted: head.encryption == null ? 0 : 1,
      stale: record.lastError == null ? 0 : 1,
      deletedAt: record.deletedAt ?? null,
      pieceCid: pack.pieceCid,
      private: pack.sealed === true ? 1 : 0,
    })
  }
  log(`Manifest from ${head.snapshot.at}: anything backed up later is not in it`)
  // As with the state database: a source that names one object means that object, not a prefix.
  const exact = matching.some((row) => row.url === source) || missing.includes(source)
  const objects = exact ? matching.filter((row) => row.url === source) : matching
  const notBackedUp = exact ? missing.filter((url) => url === source).length : missing.length
  return { objects, notBackedUp, recorded: [head.source.url ?? ''] }
}
