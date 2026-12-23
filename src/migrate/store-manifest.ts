/**
 * Store a source's manifest with its backup, and read one back: what lets `restore` run on a machine
 * that does not have the state database. The format is in manifest.ts.
 */

import { createHash, randomBytes } from 'node:crypto'
import { readFile, rm } from 'node:fs/promises'
import type { WriteTarget } from '@filoz/keysmith'
import { calculate as calculatePieceCid, from as pieceCidFrom } from '@filoz/synapse-core/piece'
import * as fee from 'filecoin-encryption-envelope'
import { CID } from 'multiformats/cid'
import { ENCRYPTED_FILE_NAME, unsealBytes } from '../common/encryption.js'
import { newPieceKey } from '../common/group-key.js'
import { createCarFromStream } from '../core/unixfs/car-builder.js'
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

/** Public in a sealed manifest piece's envelope: tells it from a sealed pack without the key. */
export const MANIFEST_CONTENT_TYPE = 'application/vnd.filecoin.backup-manifest+ndjson'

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
  /** For `--encrypt` and `--private` backups: the group key the objects were written under. */
  encryption?: { target: WriteTarget; private: boolean } | undefined
  /** A context bound to an existing data set. */
  contextFor: (dataSetId: string) => Promise<ManifestContext>
}

/**
 * One manifest piece as an envelope under a fresh key of `target`, wrapped as a single-root
 * `encrypted.fee` CAR: the shape of a sealed pack, and the only one a private data set accepts.
 */
async function sealPiece(bytes: Uint8Array, target: WriteTarget): Promise<Uint8Array> {
  const { cek, appMetadata } = newPieceKey(target)
  let path: string | undefined
  try {
    const envelope = new Blob([new Uint8Array(bytes)])
      .stream()
      .pipeThrough(fee.encrypt({ cek, contentLength: bytes.length, contentType: MANIFEST_CONTENT_TYPE, appMetadata }))
    path = (await createCarFromStream(envelope, ENCRYPTED_FILE_NAME)).carPath
    return new Uint8Array(await readFile(path))
  } finally {
    cek.fill(0)
    if (path != null) await rm(path, { force: true })
  }
}

/** The records in the manifest piece downloaded to `path`, opened first when it is sealed. */
export async function readManifestPiece(path: string, resolveKey: fee.KeyResolver): Promise<Uint8Array> {
  const bytes = await readFile(path)
  // A plain piece is JSON lines, so it starts with a brace; a CAR starts with its header's length, never 0x7b here.
  if (bytes[0] === 0x7b) return bytes
  return await unsealBytes(path, (info) => {
    if (info.contentType !== MANIFEST_CONTENT_TYPE) throw new Error('this piece is not a manifest')
    return resolveKey(info)
  })
}

const nameIn = (bucket: string, url: string): string => url.slice(`gs://${bucket}/`.length)

/** The records of a source's backup and the data sets they refer to, from the state database. */
export function manifestRecords(
  db: MigrationDB,
  bucket: string,
  sealedPacks = false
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
        ...(sealedPacks && { sealed: true }),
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
  const { records, dataSets } = manifestRecords(db, gcs.bucket, options.encryption?.private)
  if (dataSets.length === 0) return null

  // Compared before sealing: a sealed piece differs every time, its key being new.
  const hash = createHash('sha256').update(JSON.stringify(dataSets))
  const plain: Array<{ bytes: Uint8Array; records: number }> = []
  for await (const segment of writeSegments('gcs', records)) {
    hash.update(segment.bytes)
    plain.push(segment)
  }
  const digest = hash.digest('hex')
  const last = db.storedManifest()
  if (last?.digest === digest) return { pieceCid: last.headPieceCid, stored: false, failed: [] }
  if (options.dataSetIds.length === 0) throw new Error('this run wrote to no data set to store it in')

  const target = options.encryption?.target
  const pieces: Array<{ pieceCid: string; bytes: Uint8Array }> = []
  const addPiece = async (plaintext: Uint8Array): Promise<string> => {
    const bytes = target == null ? plaintext : await sealPiece(plaintext, target)
    const pieceCid = String(await calculatePieceCid(bytes))
    pieces.push({ pieceCid, bytes })
    return pieceCid
  }
  const segments: ManifestHeader['segments'] = []
  for (const { bytes, records: count } of plain) segments.push({ pieceCid: await addPiece(bytes), records: count })

  const live = records.filter((record): record is ObjRecord => record.t === 'obj' && record.deletedAt == null)
  const sourceId = last?.sourceId ?? randomBytes(8).toString('hex')
  const seq = (last?.seq ?? 0) + 1
  const head = encodeHead({
    format: 'backup-manifest/1',
    requires: options.encryption?.private === true ? ['sealed-packs'] : [],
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
    encryption:
      options.encryption == null
        ? null
        : {
            groupKeyId: options.encryption.target.ref.groupKeyId,
            mode: options.encryption.private ? 'private' : 'encrypt',
          },
    dataSets,
    segments,
    prevHead: last?.headPieceCid ?? null,
  })
  const headPieceCid = await addPiece(head)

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
 * content (opened, when sealed) once its bytes are checked against its CID, so the one CID the caller trusts vouches for every record.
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
  // Every provider would be asked for it, twice, before a typo came out.
  try {
    pieceCidFrom(pieceCid)
  } catch (error) {
    throw new Error(`not a piece CID: "${pieceCid}"`, { cause: error })
  }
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
