/**
 * Pack verified member CARs into multi-root CAR pieces.
 *
 * Uploading one piece per source CID caps throughput on per-piece overhead
 * (store round-trips, addPieces batch slots). Packing groups M source CIDs
 * into one synthetic multi-root CAR and uploads that CAR as a single piece;
 * the number of pieces (and the number of addPieces slots) drops by ~M.
 *
 * Pack stage:
 *   1. Bin-pack the free verified members largest-first under the pack
 *      target. Within each bin, members sort by parsed CID bytes (CIDv0 and
 *      CIDv1 of the same DAG collapse), which pins the multi-root CAR's
 *      bytes.
 *   2. Assemble each bin from the LOCAL member files, streaming block by
 *      block: no member CAR is ever buffered whole, so memory is bounded by
 *      the largest single block. The assembled piece commitment and sha256
 *      are computed from the same write stream.
 *   3. Record the piece row and its member list in one transaction, then
 *      delete the member files. A crash before the record leaves the members
 *      intact and the bin rebuilds; a crash after it leaves redundant member
 *      files the next run sweeps.
 */

import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdir, rename, unlink } from 'node:fs/promises'
import path from 'node:path'
import { Readable } from 'node:stream'
import type { WriteTarget } from '@filoz/keysmith'
import { hasher } from '@filoz/synapse-core/piece'
import { SIZE_CONSTANTS } from '@filoz/synapse-sdk'
import { CarBlockIterator, CarWriter } from '@ipld/car'
import * as fee from 'filecoin-encryption-envelope'
import { CID } from 'multiformats/cid'
import { ENCRYPTED_FILE_NAME } from '../common/encryption.js'
import { newPieceKey } from '../common/group-key.js'
import { CAR_CONTENT_TYPE } from '../common/unixfs-car-layout.js'
import { createCarFromStream } from '../core/unixfs/car-builder.js'
import { log } from '../utils/cli-logger.js'
import type { MigrationDB, PieceRow } from './db.js'
import { createFileSink } from './verify-car.js'

/**
 * Default target raw size for one assembled piece. 1000 MiB sits under the 1016 MiB cap
 * of synapse-core 0.10.0 and leaves headroom for the multi-root CAR header and
 * framing the bin-packing weight ignores.
 */
export const DEFAULT_PACK_TARGET_BYTES = 1000n * 1024n * 1024n

/** The SDK's per-piece upload cap: 1016 MiB in synapse-core 0.10.0, 64 GiB padded from 0.10.1. */
export const MAX_UPLOAD_BYTES = SIZE_CONSTANTS.MAX_UPLOAD_SIZE

/** The SDK's per-piece upload floor (127 bytes): a smaller piece is rejected at store time. */
export const MIN_UPLOAD_BYTES = SIZE_CONSTANTS.MIN_UPLOAD_SIZE

/** Roots per multi-root CAR: ~41 header bytes each, far under go-car's 32 MiB header limit. */
export const MAX_BIN_MEMBERS = 100_000

export interface PackPlanInput {
  /** Source CID. */
  cid: string
  /** Raw CAR size in bytes: used as the bin-packing weight. */
  rawSize: number
}

export interface PackedBin {
  /** Member CIDs in the canonical (parsed-bytes ascending) order. */
  memberCids: string[]
  /** Sum of member raw sizes. Used as the planning weight, not the final CAR length. */
  totalRawSize: number
}

/**
 * Order two CID strings by multihash bytes. CIDv0 (`Qm...`) and CIDv1
 * (`baf...`) of the same DAG sort far apart as strings; comparing the
 * multihash collapses the alias so the order is the same whichever form the
 * source CID was registered as.
 */
function compareCidBytes(a: string, b: string): number {
  return compareMultihashBytes(CID.parse(a), CID.parse(b))
}

function compareMultihashBytes(a: CID, b: CID): number {
  return Buffer.compare(a.multihash.bytes, b.multihash.bytes)
}

/** Delete a file; a file already gone counts as deleted. */
const unlinkGone = (filePath: string): Promise<boolean> =>
  unlink(filePath).then(
    () => true,
    (err: NodeJS.ErrnoException) => err.code === 'ENOENT'
  )

/**
 * Largest-first bin pack under `targetSizeBytes` (raw bytes). Pieces above
 * the target on their own are returned in the `solo` list so the caller
 * can ship each as a single-member bin (or refuse it past the upload cap).
 * Within each bin the members are emitted in canonical sort order.
 */
export function planBins(
  pieces: PackPlanInput[],
  targetSizeBytes: number
): { bins: PackedBin[]; solo: PackPlanInput[]; deferred: PackPlanInput[] } {
  if (targetSizeBytes < MIN_UPLOAD_BYTES) {
    throw new Error(`pack target size must be at least ${MIN_UPLOAD_BYTES} bytes (got ${targetSizeBytes})`)
  }
  // Reject the CID collision up-front: the same source CID appearing twice in
  // the plan would collapse to one indexed entry on the provider side. Keyed
  // by codec and multihash so CIDv0/v1 and multibase aliases collide too.
  const seen = new Set<string>()
  for (const p of pieces) {
    const cid = CID.parse(p.cid)
    const key = `${cid.code}:${Buffer.from(cid.multihash.bytes).toString('base64')}`
    if (seen.has(key)) {
      throw new Error(`duplicate source CID in pack plan: ${p.cid}`)
    }
    seen.add(key)
  }

  const solo: PackPlanInput[] = []
  const fits = pieces.filter((p) => {
    if (p.rawSize > targetSizeBytes) {
      solo.push(p)
      return false
    }
    return true
  })
  // Largest first: keeps the bin count down.
  const sorted = [...fits].sort((a, b) => b.rawSize - a.rawSize)
  const bins: Array<{ pieces: PackPlanInput[]; used: number }> = []
  for (const piece of sorted) {
    let placed = false
    for (const bin of bins) {
      if (bin.used + piece.rawSize <= targetSizeBytes && bin.pieces.length < MAX_BIN_MEMBERS) {
        bin.pieces.push(piece)
        bin.used += piece.rawSize
        placed = true
        break
      }
    }
    if (!placed) {
      bins.push({ pieces: [piece], used: piece.rawSize })
    }
  }
  // A bin under the upload floor cannot ship on its own. Fold it into the
  // smallest other bin that stays under the per-piece cap: first-fit already
  // filled every earlier bin past the target, so the target cannot be the
  // bound here. With no other bin its members wait for company.
  const deferred: PackPlanInput[] = []
  for (;;) {
    const byUsed = [...bins].sort((a, b) => a.used - b.used)
    const small = byUsed.find((b) => b.used < MIN_UPLOAD_BYTES)
    if (small == null) break
    bins.splice(bins.indexOf(small), 1)
    const host = byUsed.find(
      (b) =>
        b !== small &&
        b.used + small.used <= MAX_UPLOAD_BYTES &&
        b.pieces.length + small.pieces.length <= MAX_BIN_MEMBERS
    )
    if (host == null) {
      deferred.push(...small.pieces)
      continue
    }
    host.pieces.push(...small.pieces)
    host.used += small.used
  }
  return {
    bins: bins.map((b) => ({
      memberCids: b.pieces.map((p) => p.cid).sort(compareCidBytes),
      totalRawSize: b.used,
    })),
    solo,
    deferred,
  }
}

/**
 * Sink shape that `assembleMultiRootCar` writes through. The file-store
 * implementation writes through to disk; tests can pass an in-memory
 * stand-in to verify the assembly without touching the filesystem.
 */
export interface WritableStreamWithLength {
  write(chunk: Uint8Array): Promise<void>
  end(): Promise<void>
}

/**
 * Build a multi-root CAR from member CAR streams, one block at a time.
 *
 * Each member is opened in canonical order, its declared roots checked
 * against the expected CID, and its blocks copied straight into the writer:
 * at no point is a whole member CAR held in memory, so memory is bounded by
 * the largest single block. Zero-length *sections* (the Curio indexer's
 * `ZeroLengthSectionAsEOF` truncation hazard) need no guard here: a
 * section's length always covers its CID bytes, so even an empty block is a
 * positive-length section, and `@ipld/car` rejects a true zero-length
 * section in the parser.
 */
export async function assembleMultiRootCar(
  members: Array<{ cid: string; open(): AsyncIterable<Uint8Array> }>,
  sink: WritableStreamWithLength
): Promise<{ pieceCid: string; assembledBytes: number; sha256: string; roots: string[] }> {
  const roots = members.map((m) => CID.parse(m.cid))
  const { writer, out } = CarWriter.create(roots)
  const pieceHasher = hasher()
  const sha = createHash('sha256')
  let assembledBytes = 0

  // The drain keeps consuming `out` after a sink failure (discarding chunks):
  // the writer's close() only settles once its output is drained, so stopping
  // here would hang the assembly on a disk-full error.
  let sinkError: unknown
  const drained = (async () => {
    for await (const chunk of out) {
      if (sinkError != null) continue
      try {
        pieceHasher.write(chunk)
        sha.update(chunk)
        assembledBytes += chunk.length
        await sink.write(chunk)
      } catch (err) {
        sinkError = err
      }
    }
  })()

  try {
    for (const member of members) {
      const expected = CID.parse(member.cid)
      // Held so it can be returned: the CAR decoder never returns its source,
      // which would leak the member file's descriptor on an early exit.
      const source = member.open()[Symbol.asyncIterator]()
      try {
        const reader = await CarBlockIterator.fromIterable({ [Symbol.asyncIterator]: () => source })
        const memberRoots = await reader.getRoots()
        // Multihash comparison: a member registered as CIDv0 may sit in a CAR
        // whose gateway declared the equivalent CIDv1 root.
        if (!memberRoots.some((r) => compareMultihashBytes(r, expected) === 0)) {
          throw new Error(
            `member ${member.cid}: CAR root mismatch (declares [${memberRoots.map((r) => r.toString()).join(', ')}])`
          )
        }
        for await (const block of reader) {
          await writer.put(block)
          if (sinkError != null) throw sinkError
        }
      } finally {
        await source.return?.()
      }
    }
  } finally {
    await writer.close()
    await drained
  }
  if (sinkError != null) throw sinkError
  await sink.end()

  return {
    pieceCid: pieceHasher.finalize().toString(),
    assembledBytes,
    sha256: sha.digest('hex'),
    roots: roots.map((r) => r.toString()),
  }
}

export interface PackCarsOptions {
  /** Per-piece raw-size budget. Default `DEFAULT_PACK_TARGET_BYTES`. */
  targetSizeBytes?: number
  /** Directory under which assembled CAR files are persisted. */
  carStore: string
  /** Byte-accounting hook for assembly writes (the disk-budget counter). */
  onBytesStaged?: ((delta: number) => void) | undefined
  /** Byte-accounting hook fired as each member file is deleted post-record. */
  onMemberEvicted?: ((bytes: number) => void) | undefined
  /**
   * No more members will arrive. Members too small to ship on their own,
   * which an earlier pass left waiting for company, fail now instead.
   */
  final?: boolean | undefined
}

export interface PackCarsSummary {
  bins: number
  built: number
  failed: number
  /** Source CIDs skipped because they exceed the per-piece upload cap. */
  overCap: string[]
  /**
   * Source CIDs whose bin failed to assemble. They stay `done` and re-enter
   * the free pool on the next run; a CID that keeps reappearing here has a
   * permanent assembly problem the operator must investigate. Surfaced
   * per-CID because `failed` counts bins, not CIDs.
   */
  failedMemberCids: string[]
}

/** The bin assembler `runPackCars` drives; injectable so the pack loop's
 *  success/failure accounting is testable without real member files. A
 *  builder that throws refunds its own `onBytes` for whatever it removed. */
export type BinBuilder = (
  bin: PackedBin,
  carStore: string,
  memberPaths: Map<string, string>,
  onBytes?: (delta: number) => void
) => Promise<{ pieceCid: string; assembledBytes: number; sha256: string; filePath: string }>

/**
 * Drive the pack stage: bin the free verified members, assemble each bin
 * from local member files, record it, delete the member files. Idempotent:
 * re-running picks up only members not yet locked into a piece.
 */
export async function runPackCars(
  db: MigrationDB,
  opts: PackCarsOptions,
  buildBin: BinBuilder = buildOneBin
): Promise<PackCarsSummary> {
  const target = opts.targetSizeBytes ?? Number(DEFAULT_PACK_TARGET_BYTES)
  if (target > MAX_UPLOAD_BYTES) {
    throw new Error(`--pack-target-size ${target} exceeds the per-piece upload cap ${MAX_UPLOAD_BYTES}`)
  }
  await mkdir(opts.carStore, { recursive: true })

  // Snapshot the free members once. planBins partitions them into disjoint
  // bins, so this map stays valid for every bin even as each
  // recordBuiltSubPiece locks its own members.
  const free = db.donePiecesFreeForPacking()
  const piecesByCid = new Map<string, PieceRow>(free.map((p) => [p.cid, p]))
  const memberPaths = new Map<string, string>()
  for (const p of free) {
    if (p.memberCarPath != null) memberPaths.set(p.cid, p.memberCarPath)
  }
  const inputsForBuild: PackPlanInput[] = free
    .filter((p) => p.memberCarPath != null)
    .map((p) => ({ cid: p.cid, rawSize: p.rawSize ?? 0 }))
  const { bins, solo, deferred } = planBins(inputsForBuild, target)
  if (opts.final) {
    for (const p of deferred) {
      // Nothing else is coming to share a piece with them, and a piece under
      // the floor is rejected at store time.
      log.message(
        `! ${p.cid} (${p.rawSize} bytes) is under the ${MIN_UPLOAD_BYTES}-byte upload floor and nothing is left to pack it with; not backed up`
      )
      db.recordPieceFailure(
        p.cid,
        `piece would be ${p.rawSize} bytes, under the ${MIN_UPLOAD_BYTES}-byte upload minimum; back it up in a list with other CIDs`,
        'other'
      )
      const memberPath = memberPaths.get(p.cid)
      if (memberPath != null && (await unlinkGone(memberPath))) opts.onMemberEvicted?.(p.rawSize)
    }
  }

  // A member too big to share a bin still ships as its own single-member piece,
  // as long as it fits one uploadable piece. Anything over the per-piece cap
  // genuinely cannot migrate on this path: mark it terminal and reclaim its
  // staged bytes, or it would sit in the free pool consuming budget forever.
  const overCap: string[] = []
  for (const p of solo) {
    if (p.rawSize > MAX_UPLOAD_BYTES) {
      log.message(`! ${p.cid} (${p.rawSize} bytes) exceeds the ${MAX_UPLOAD_BYTES}-byte upload cap; not backed up`)
      overCap.push(p.cid)
      db.markOversized([p.cid])
      const memberPath = memberPaths.get(p.cid)
      if (memberPath != null && (await unlinkGone(memberPath))) opts.onMemberEvicted?.(p.rawSize)
      continue
    }
    bins.push({ memberCids: [p.cid], totalRawSize: p.rawSize })
  }

  const summary: PackCarsSummary = { bins: bins.length, built: 0, failed: 0, overCap, failedMemberCids: [] }
  for (const bin of bins) {
    // Track this bin's writes so a finalized CAR that fails to record returns
    // its bytes to the budget.
    let binWritten = 0
    // Set while a finalized CAR exists on disk without a DB row; the catch
    // unlinks it and refunds its bytes only once it is gone.
    let builtPath: string | null = null
    const onBytes = (delta: number): void => {
      binWritten += delta
      opts.onBytesStaged?.(delta)
    }
    try {
      const built = await buildBin(bin, opts.carStore, memberPaths, onBytes)
      builtPath = built.filePath
      // The multi-root header and framing add bytes the planning weight
      // ignores; the assembled length is what the SDK caps.
      if (built.assembledBytes > MAX_UPLOAD_BYTES) {
        await unlink(built.filePath).catch(() => undefined)
        throw new Error(
          `assembled piece ${built.pieceCid} is ${built.assembledBytes} bytes, over the ${MAX_UPLOAD_BYTES}-byte cap; ` +
            `lower --pack-target-size`
        )
      }
      // Planning weighs member CAR sizes; the assembled CAR shares one header,
      // so a bin of tiny members can land under the floor even when its
      // weight did not.
      if (built.assembledBytes < MIN_UPLOAD_BYTES) {
        await unlink(built.filePath).catch(() => undefined)
        throw new Error(
          `assembled piece ${built.pieceCid} is ${built.assembledBytes} bytes, under the ${MIN_UPLOAD_BYTES}-byte upload minimum`
        )
      }
      // One transaction inserts the piece row alongside its members. A crash
      // anywhere before this returns leaves no partial DB state: the CAR
      // file on disk is the only stranded artifact, and the next pack pass
      // rebuilds it.
      db.recordBuiltSubPiece({
        subPieceCid: built.pieceCid,
        assembledCarLength: built.assembledBytes,
        targetSizeBytes: target,
        carPath: built.filePath,
        assembledSha256: built.sha256,
        members: bin.memberCids.map((cid) => ({
          cid,
          rawSize: piecesByCid.get(cid)?.rawSize ?? null,
          sha256: piecesByCid.get(cid)?.memberSha256 ?? null,
        })),
      })
      builtPath = null
      // Members are redundant now that the recorded piece holds their bytes.
      // Budget is returned only for files actually gone; a file that resists
      // deletion keeps occupying real disk and must keep counting.
      for (const cid of bin.memberCids) {
        const memberPath = memberPaths.get(cid)
        if (memberPath != null && (await unlinkGone(memberPath))) {
          opts.onMemberEvicted?.(piecesByCid.get(cid)?.rawSize ?? 0)
        }
      }
      log.message(`  + piece ${built.pieceCid} (${built.assembledBytes} bytes, ${bin.memberCids.length} member(s))`)
      summary.built += 1
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      // No DB write: the members stay `done` and a transient failure recovers
      // on the next pass. A finalized CAR without a DB row is unlinked here;
      // one that resists deletion keeps counting against the budget.
      if (builtPath != null && (await unlinkGone(builtPath)) && binWritten > 0) opts.onBytesStaged?.(-binWritten)
      summary.failedMemberCids.push(...bin.memberCids)
      log.message(
        `  ! piece build failed (${bin.memberCids.length} member(s): ${bin.memberCids.join(', ')}): ${message}`
      )
      summary.failed += 1
    }
  }

  return summary
}

export async function buildOneBin(
  bin: PackedBin,
  carStore: string,
  memberPaths: Map<string, string>,
  onBytes?: (delta: number) => void
): Promise<{ pieceCid: string; assembledBytes: number; sha256: string; filePath: string }> {
  const members = bin.memberCids.map((cid) => {
    const memberPath = memberPaths.get(cid)
    if (memberPath == null) {
      throw new Error(`member ${cid} has no staged CAR file`)
    }
    return {
      cid,
      open: () => createReadStream(memberPath),
    }
  })

  const tmpPath = path.join(carStore, `pack-${process.pid}-${Date.now()}.car`)
  const file = createFileSink(tmpPath)
  let written = 0
  const sink: WritableStreamWithLength = {
    write: async (chunk) => {
      written += chunk.length
      onBytes?.(chunk.length)
      await file.write(chunk)
    },
    end: () => file.end(),
  }
  try {
    const result = await assembleMultiRootCar(members, sink)
    const finalPath = path.join(carStore, `${result.pieceCid}.car`)
    // Rename through the same directory so it's an atomic move on local FS.
    await rename(tmpPath, finalPath)
    return {
      pieceCid: result.pieceCid,
      assembledBytes: result.assembledBytes,
      sha256: result.sha256,
      filePath: finalPath,
    }
  } catch (err) {
    await file.destroy()
    if (await unlinkGone(tmpPath)) onBytes?.(-written)
    throw err
  }
}

/**
 * `--private`: a builder that seals each assembled pack under one fresh key of `target` and wraps
 * the envelope as a single-root `encrypted.fee` CAR, the only shape a private data set accepts.
 */
export function sealedBinBuilder(target: WriteTarget, inner: BinBuilder = buildOneBin): BinBuilder {
  return async (bin, carStore, memberPaths, onBytes) => {
    const pack = await inner(bin, carStore, memberPaths, onBytes)
    const key = newPieceKey(target)
    let sealedPath: string | undefined
    try {
      const envelope = (Readable.toWeb(createReadStream(pack.filePath)) as ReadableStream<Uint8Array>).pipeThrough(
        fee.encrypt({
          cek: key.cek,
          contentLength: pack.assembledBytes,
          contentType: CAR_CONTENT_TYPE,
          appMetadata: key.appMetadata,
        })
      )
      sealedPath = (await createCarFromStream(envelope, ENCRYPTED_FILE_NAME, { tempDir: carStore })).carPath
      const pieceHasher = hasher()
      const sha = createHash('sha256')
      let assembledBytes = 0
      for await (const chunk of createReadStream(sealedPath)) {
        pieceHasher.write(chunk)
        sha.update(chunk)
        assembledBytes += chunk.length
      }
      const pieceCid = pieceHasher.finalize().toString()
      const filePath = path.join(carStore, `${pieceCid}.car`)
      await rename(sealedPath, filePath)
      onBytes?.(assembledBytes)
      if (await unlinkGone(pack.filePath)) onBytes?.(-pack.assembledBytes)
      return { pieceCid, assembledBytes, sha256: sha.digest('hex'), filePath }
    } catch (err) {
      if (sealedPath != null) await unlinkGone(sealedPath)
      if (await unlinkGone(pack.filePath)) onBytes?.(-pack.assembledBytes)
      throw err
    } finally {
      key.cek.fill(0)
    }
  }
}
