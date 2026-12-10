/**
 * Top-level migrate orchestration: one pipeline, clocked by a disk budget.
 *
 *   download + verify --> pack --> upload --> commit --> evict
 *           ^                                              |
 *           +-------------- disk budget freed <------------+
 *
 * Download workers stage verified member CARs on disk; the packer assembles
 * them into multi-root pieces; the uploader stores, batch-commits, and evicts
 * them. Everything staged counts against one byte budget, and a download may
 * only start while the budget has headroom for a pack assembly on top of it,
 * so the pipeline runs at the speed of its slowest stage with a hard bound on
 * disk. There is no rate measurement anywhere: a bounded pipeline finds the
 * bottleneck rate by itself and keeps adapting as conditions change.
 */

import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { readdir, stat, statfs, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import type { Synapse } from '@filoz/synapse-sdk'
import { formatFileSize } from '../utils/cli-helpers.js'
import { log } from '../utils/cli-logger.js'
import type { FailureCategory, MigrationDB, SubPieceRow } from './db.js'
import {
  assertSelectionMatchesState,
  type DirectUploadDeps,
  type DirectUploadOptions,
  type DirectUploadSummary,
  defaultDirectUploadDeps,
  runDirectUpload,
} from './direct-upload.js'
import { failureCategoryOf, StagingError } from './gateway.js'
import { type BinBuilder, MAX_UPLOAD_BYTES, runPackCars } from './pack-cars.js'
import { type StagedMember, stageMember, type VerifyCarOptions } from './verify-car.js'

export interface MigrateRunOptions {
  synapse: Synapse
  gateways: string[]
  /** Directory for verified member CAR files. */
  memberDir: string
  /** Directory for assembled piece CAR files. */
  carStore: string
  /** Per-piece raw-size budget for packing. */
  packTargetBytes: number
  /** Download concurrency. */
  concurrency: number
  /** Directory whose free space bounds the staging budget. */
  stagingDir: string
  /** Explicit staging cap; null means 80% of free space plus what is already staged. */
  maxStagedBytes: number | null
  copies?: number | undefined
  providerIds?: bigint[] | undefined
  dataSetIds?: bigint[] | undefined
  assumedWindowMs?: number | undefined
  dataSetMetadata?: Record<string, string> | undefined
  withCDN?: boolean | undefined
  /** Where members come from; defaults to the registered CIDs fetched from `gateways`. */
  source?: MemberSource | undefined
  /** Test seam: replaces the gateway member stager. */
  stageMemberFn?: typeof stageMember | undefined
  /** Test seam: replaces the per-bin CAR assembler. */
  buildBin?: BinBuilder | undefined
}

/** Work items and how each one stages into a member CAR. */
export interface MemberSource {
  pending(): string[]
  /** Bytes the item will stage, when the source knows it before downloading. */
  size?(item: string): number
  /** Bytes of a temporary copy that sits on disk beside the staged item while it is built. */
  tempSize?(item: string): number
  stage(item: string, memberDir: string, opts: VerifyCarOptions): Promise<StagedMember>
  /** False when the member's CID is already staged or stored; the caller drops the copy. */
  recordSuccess(item: string, member: StagedMember): boolean
  recordFailure(item: string, error: string, category: FailureCategory): void
}

export interface MigrateSummary extends DirectUploadSummary {
  /** Download outcome over the registered source CIDs. */
  pieces: { total: number; succeeded: number; failed: number; pending: number; oversized: number }
  /** Source CIDs skipped because they exceed the per-piece upload cap. */
  overCap: string[]
  /** Source CIDs whose download or verification failed, with the recorded reason. */
  failures: Array<{ cid: string; error: string; category: FailureCategory }>
  /**
   * Downloaded CIDs left outside any recorded piece when the run ended
   * (packing failed or the pipeline stopped early). On disk, not on chain:
   * the run is incomplete and a re-run picks them up.
   */
  unpacked: string[]
}

/** Raised into parked download workers when nothing can ever free the budget. */
class PipelineStuckError extends Error {
  constructor() {
    super(
      'staging budget is full and the remaining staged pieces have unresolved or failed commits; ' +
        'resolve them on chain (see the summary) and re-run'
    )
    this.name = 'PipelineStuckError'
  }
}

/**
 * The staged-byte counter and its wait queue. Downloads gate on
 * `waitToStart`; eviction and member deletion call `free`, which wakes
 * waiters. The assembly reservation is implicit in the thresholds: new
 * downloads need `2x packTarget` of headroom and a running download that has written past its own
 * reservation aborts at `total - packTarget`, so one pack assembly always fits under `total`.
 */
class StagingBudget {
  used = 0
  /** Extra bytes solo assemblies of free and in-flight members will write, held until the member is evicted. */
  reserved = 0
  /** Downloads admitted and not yet settled, counted from the moment they reserve. */
  inFlight = 0
  #waiters: Array<{ resolve: () => void; reject: (err: Error) => void }> = []
  #failedWith: Error | null = null
  constructor(
    readonly total: number,
    readonly packTarget: number
  ) {}

  get startGate(): number {
    return this.total - 2 * this.packTarget
  }

  get hardCap(): number {
    return this.total - this.packTarget
  }

  add(delta: number): void {
    this.used += delta
  }

  free(delta: number): void {
    this.used -= delta
    if (this.used < 0) this.used = 0
    this.wakeAll()
  }

  wakeAll(): void {
    const waiters = this.#waiters
    this.#waiters = []
    for (const w of waiters) w.resolve()
  }

  failAll(err: Error): void {
    this.#failedWith = err
    const waiters = this.#waiters
    this.#waiters = []
    for (const w of waiters) w.reject(err)
  }

  get waiting(): number {
    return this.#waiters.length
  }

  async waitToStart(onParked: () => void, need = 0): Promise<void> {
    const claimed = (): number => this.used + this.reserved
    // A known size waits for its own room instead of starting, overrunning and downloading again.
    while (claimed() > this.startGate || (claimed() > 0 && claimed() + need > this.hardCap)) {
      // A budget already declared dead must reject late arrivals too, or a
      // worker parking after failAll would wait forever.
      if (this.#failedWith != null) throw this.#failedWith
      await new Promise<void>((resolve, reject) => {
        this.#waiters.push({ resolve, reject })
        onParked()
      })
    }
    if (this.#failedWith != null) throw this.#failedWith
    this.reserved += need
    this.inFlight++
  }

  /** Park until something frees space, regardless of the start gate. */
  async waitForFree(onParked: () => void): Promise<void> {
    if (this.#failedWith != null) throw this.#failedWith
    await new Promise<void>((resolve, reject) => {
      this.#waiters.push({ resolve, reject })
      onParked()
    })
  }
}

/**
 * Reconcile the staging directories with the DB before any new work:
 * leftover temp files and unreferenced files are deleted, `done` pieces
 * whose member file is missing or truncated go back to `pending`, and the
 * budget counter starts from what is actually still on disk.
 */
export async function sha256File(filePath: string): Promise<string> {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(filePath)) {
    hash.update(chunk as Uint8Array)
  }
  return hash.digest('hex')
}

async function sweepStaging(db: MigrationDB, memberDir: string, carStore: string): Promise<number> {
  let staged = 0
  const referenced = new Set<string>()

  for (const piece of db.donePiecesWithMembers()) {
    referenced.add(piece.memberCarPath)
    const fileStat = await stat(piece.memberCarPath).catch(() => null)
    if (fileStat == null || !fileStat.isFile()) {
      log.message(`sweep: member file for ${piece.cid} is missing; re-queueing the download`)
      db.resetPieceToPending(piece.cid)
      continue
    }
    // A member is trusted only if its bytes still hash to what the verified
    // download recorded; silent disk corruption would otherwise flow into a
    // packed piece. Pieces already locked into a recorded piece are not
    // re-read: their bytes live in the piece CAR, whose commitment the
    // provider re-checks at store time.
    if (piece.memberSha256 != null) {
      const actual = await sha256File(piece.memberCarPath).catch(() => null)
      if (actual !== piece.memberSha256) {
        log.message(`sweep: member file for ${piece.cid} does not match its recorded hash; re-queueing the download`)
        await unlink(piece.memberCarPath).catch(() => undefined)
        db.resetPieceToPending(piece.cid)
      }
    }
  }
  // Free members count against the budget; members already locked into a
  // recorded piece are redundant leftovers and are deleted below.
  staged += db.freeMemberBytes()

  // A built piece whose CAR is missing or corrupt can only recover by
  // re-downloading its source CIDs and rebuilding. The rebuild is refused
  // while the piece has live upload state: an add_unconfirmed breadcrumb
  // must reconcile against the chain first (deleting it could turn into a
  // duplicate add), and a parked copy can still commit from the provider's
  // bytes. Such a piece keeps its rows until a later run finds it
  // rebuild-safe. Returns true when the piece was removed.
  const rebuild = (sub: SubPieceRow, reason: string): boolean => {
    let memberCids: string[]
    try {
      memberCids = db.deleteSubPieceForRebuild(sub.subPieceCid)
    } catch (err) {
      log.message(
        `sweep: staged piece ${sub.subPieceCid} ${reason} but cannot rebuild yet: ` +
          `${err instanceof Error ? err.message : String(err)}`
      )
      return false
    }
    log.message(`sweep: staged piece ${sub.subPieceCid} ${reason}; re-queueing its source CIDs for download`)
    for (const memberCid of memberCids) {
      db.resetPieceToPending(memberCid)
    }
    return true
  }

  const evictable = new Set(db.carPathsEvictable())
  for (const sub of db.subPiecesByStatus('built')) {
    if (sub.carPath == null) continue
    referenced.add(sub.carPath)
    const fileStat = await stat(sub.carPath).catch(() => null)
    if (evictable.has(sub.carPath)) {
      // Committed in a previous run but never unlinked.
      if (fileStat != null) await unlink(sub.carPath).catch(() => undefined)
      continue
    }
    if (fileStat == null) {
      rebuild(sub, 'is missing its CAR file')
      continue
    }
    // An uncommitted piece must still hash to what assembly recorded; its
    // members are gone, so silent corruption would otherwise be uploaded.
    if (sub.assembledSha256 != null) {
      const actual = await sha256File(sub.carPath).catch(() => null)
      if (actual !== sub.assembledSha256) {
        if (rebuild(sub, 'does not match its recorded hash')) {
          await unlink(sub.carPath).catch(() => undefined)
          continue
        }
      }
    }
    staged += sub.assembledCarLength
  }

  // Anything on disk the DB does not reference is an orphan: interrupted
  // temp files, members from a crash after their pack record, pieces evicted
  // from the DB's point of view but never unlinked.
  for (const dir of [memberDir, carStore]) {
    const entries = await readdir(dir).catch(() => [] as string[])
    for (const entry of entries) {
      const entryPath = join(dir, entry)
      if (referenced.has(entryPath)) continue
      await unlink(entryPath).catch(() => undefined)
    }
  }

  return staged
}

/**
 * Staging budget: 80% of free disk plus the bytes already staged (free space
 * excludes them, so counting them again would shrink the budget on every
 * resume), capped by `--max-staged-bytes`.
 */
export function stagingBudget(freeBytes: number, stagedBytes: number, maxStagedBytes: number | null): number {
  const fromDisk = Math.floor((freeBytes + stagedBytes) * 0.8)
  return maxStagedBytes == null ? fromDisk : Math.min(fromDisk, maxStagedBytes)
}

/** Run the full migrate flow over the CIDs already registered in `db`. */
export async function runMigrate(
  db: MigrationDB,
  opts: MigrateRunOptions,
  deps: DirectUploadDeps = defaultDirectUploadDeps
): Promise<MigrateSummary> {
  const stage = opts.stageMemberFn ?? stageMember
  const source: MemberSource = opts.source ?? {
    pending: () => db.pendingCids(),
    stage: (cid, memberDir, verifyOpts) => stage(cid, opts.gateways, memberDir, verifyOpts),
    recordSuccess: (cid, member) => {
      db.recordPieceSuccess(cid, member)
      return true
    },
    recordFailure: (cid, error, category) => db.recordPieceFailure(cid, error, category),
  }

  // Resolve the storage contexts once; the upload loop reuses them (and a
  // test fake sees a single setup call).
  const uploadOptions: DirectUploadOptions = {
    synapse: opts.synapse,
    copies: opts.copies,
    providerIds: opts.providerIds,
    dataSetIds: opts.dataSetIds,
    assumedWindowMs: opts.assumedWindowMs,
    dataSetMetadata: opts.dataSetMetadata,
    withCDN: opts.withCDN,
  }
  const { contexts } = await deps.setup(uploadOptions)
  // Refuse a provider selection that would strand unfinished uploads, before any download stages bytes.
  assertSelectionMatchesState(db, contexts)
  const cachedDeps: DirectUploadDeps = { ...deps, setup: async () => ({ contexts }) }
  const primaryProviderId = contexts[0]?.providerId

  const staged = await sweepStaging(db, opts.memberDir, opts.carStore)
  const fs = await statfs(opts.stagingDir)
  const total = stagingBudget(Number(fs.bavail) * Number(fs.bsize), staged, opts.maxStagedBytes)
  // Downloads start only while staged bytes are at most total - 2x target, so a bin fills to the target only if total >= 3x.
  const required = 3 * opts.packTargetBytes
  if (total < required) {
    const source = total === opts.maxStagedBytes ? '--max-staged-bytes' : '80% of free disk in the staging directory'
    throw new Error(
      `staging budget ${formatFileSize(total)} (${source}) is under 3x the ${formatFileSize(opts.packTargetBytes)} ` +
        `pack target (${required} bytes), so pieces would ship below the target. ` +
        `Free disk space or raise --max-staged-bytes to at least ${required} bytes, ` +
        `or lower --pack-target-size to at most ${Math.floor(total / 3)} bytes.`
    )
  }
  const budget = new StagingBudget(total, opts.packTargetBytes)
  budget.used = staged
  // A member over the pack target ships solo and needs its own size again to assemble.
  const assemblyExtra = (bytes: number): number => Math.max(0, bytes - opts.packTargetBytes)
  for (const p of db.donePiecesFreeForPacking()) budget.reserved += assemblyExtra(p.rawSize ?? 0)
  log.message(
    `staging budget ${formatFileSize(budget.total)} (${formatFileSize(budget.used)} already staged from a previous run)`
  )

  // The uploader parks here between pieces; wake it when the packer builds
  // something and drain it when the producer finishes.
  let drained = false
  let uploaderParked = false
  let wakeUploader: Array<() => void> = []
  const notifyUploader = (): void => {
    const waiters = wakeUploader
    wakeUploader = []
    uploaderParked = false
    for (const wake of waiters) wake()
  }
  // Pieces the uploader set aside after a failed store; they are retried after
  // the drain, so neither the wake check nor the stuck check may count them.
  let uploaderSkipping: ReadonlySet<string> = new Set()
  const uploadable = (): boolean =>
    primaryProviderId != null &&
    db.subPiecesNeedingUpload(primaryProviderId).some((s) => !uploaderSkipping.has(s.subPieceCid))
  const waitForMore = async (skipping: ReadonlySet<string>, signal: AbortSignal): Promise<boolean> => {
    if (drained) return false
    uploaderSkipping = skipping
    // A pack can record new pieces between the uploader's empty poll and this
    // call (its notification would find nobody parked and vanish); re-check
    // in the same synchronous block that parks.
    if (uploadable()) return true
    await new Promise<void>((resolve) => {
      uploaderParked = true
      wakeUploader.push(resolve)
      signal.addEventListener('abort', notifyUploader)
      checkStuck()
    })
    return true
  }

  // Progress guard, evaluated whenever both sides are parked (downloads on
  // the budget, the uploader on an empty queue). In order of preference:
  // wake the uploader (something is uploadable or flushable), pack a partial
  // bin (members exist but below the pack target), or, when everything
  // staged is stuck in unresolved commits, stop the producers so the run
  // finishes incomplete and resumable instead of hanging.
  let stuck = false
  // Free-member bytes when a pack last built nothing; repacking the same members would loop.
  let idlePackFree = -1
  const checkStuck = (): void => {
    if (stuck || primaryProviderId == null) return
    if (!uploaderParked || budget.waiting === 0) return
    // uploadable() covers collected primaries and skips deferred ones.
    if (uploadable() || db.parkedUploads(primaryProviderId).length > 0) {
      notifyUploader()
      return
    }
    // An in-flight download re-evaluates when it lands; packing now would split its bin.
    if (budget.inFlight > 0) return
    const free = db.freeMemberBytes()
    if (free > 0 && free !== idlePackFree) {
      void packNow()
      return
    }
    stuck = true
    budget.failAll(new PipelineStuckError())
  }

  // One pack at a time: triggers fire from concurrent download workers, and
  // two overlapping runPackCars calls would race the same free members.
  // Failures are captured rather than left on the chain so an unobserved
  // rejection cannot take the process down.
  let packChain: Promise<void> = Promise.resolve()
  let packError: unknown = null
  const packNow = (final = false): Promise<void> => {
    packChain = packChain
      .then(async () => {
        const packed = await runPackCars(
          db,
          {
            final,
            targetSizeBytes: opts.packTargetBytes,
            carStore: opts.carStore,
            onBytesStaged: (delta) => {
              // A failed assembly refunds its partial bytes with a negative
              // delta; that is freed space and must wake parked waiters.
              if (delta < 0) budget.free(-delta)
              else budget.add(delta)
            },
            onMemberEvicted: (bytes) => {
              budget.reserved -= assemblyExtra(bytes)
              budget.free(bytes)
            },
          },
          opts.buildBin
        )
        if (packed.built > 0) {
          notifyUploader()
        } else if (!final) {
          // Nothing shipped (members under the upload floor, or a failed bin) and nothing woke.
          idlePackFree = db.freeMemberBytes()
          checkStuck()
        }
      })
      .catch((err) => {
        if (packError == null) packError = err
        // Nothing downstream of a broken packer can free budget or produce
        // uploads; fail the parked downloads and drain the uploader so the
        // run exits with the error instead of hanging.
        budget.failAll(err instanceof Error ? err : new Error(String(err)))
        notifyUploader()
      })
    return packChain
  }

  const producer = (async () => {
    try {
      const pending = source.pending()
      log.message(`downloading ${pending.length} item(s) (concurrency ${opts.concurrency}, budget-gated)...`)
      let cursor = 0
      const worker = async (): Promise<void> => {
        while (cursor < pending.length) {
          const cid = pending[cursor++]
          if (cid == null) continue
          // Retry the same CID until it stages, fails terminally, or the
          // pipeline is declared stuck.
          let overran = false
          const size = source.size?.(cid) ?? 0
          const need = size + Math.max(assemblyExtra(size), source.tempSize?.(cid) ?? 0)
          if (size > MAX_UPLOAD_BYTES) {
            source.recordFailure(
              cid,
              `${formatFileSize(size)} exceeds the ${formatFileSize(MAX_UPLOAD_BYTES)} per-piece upload cap; not backed up`,
              'oversized'
            )
            continue
          }
          if (need > budget.hardCap) {
            source.recordFailure(
              cid,
              `needs ${formatFileSize(need)} of staging, over the staging budget's ${formatFileSize(budget.hardCap)} download ceiling; raise --max-staged-bytes and re-run`,
              'staging_budget'
            )
            continue
          }
          for (;;) {
            try {
              // The same bytes would overrun again until something frees space.
              if (overran) await budget.waitForFree(checkStuck)
              await budget.waitToStart(checkStuck, need)
            } catch (err) {
              if (err instanceof PipelineStuckError) return
              throw err
            }
            let written = 0
            let temp = 0
            let reservedHere = need
            // The stager refunds its bytes to 0 before rethrowing; keep the peak for the ceiling check.
            let peak = 0
            const account = (delta: number): void => {
              if (delta < 0) budget.free(-delta)
              else budget.add(delta)
              // A temporary copy is gone before packing, so its space covers that much of the assembly reserve.
              const reserve = Math.max(0, assemblyExtra(written) - temp, need - written - temp)
              peak = Math.max(peak, written + temp + reserve)
              budget.reserved += reserve - reservedHere
              reservedHere = reserve
              // A refund never throws, and bytes inside the object's own reservation never overran.
              if (delta > 0 && written + temp + reserve > need && budget.used + budget.reserved > budget.hardCap) {
                throw new StagingError(
                  `staging budget exhausted while downloading ${cid}; retrying once space frees`,
                  'staging_budget'
                )
              }
            }
            const verifyOpts: VerifyCarOptions = {
              onBytes: (delta) => {
                written += delta
                account(delta)
              },
              onTempBytes: (delta) => {
                temp += delta
                account(delta)
              },
            }
            let member: StagedMember
            try {
              member = await source.stage(cid, opts.memberDir, verifyOpts)
            } catch (err) {
              // The temp file is gone either way; return its bytes.
              budget.reserved -= reservedHere
              budget.inFlight--
              budget.free(written)
              if (failureCategoryOf(err) === 'staging_budget') {
                // A member whose own bytes overran the hard cap can never
                // fit no matter how much eviction frees; retrying would spin
                // on the same download forever.
                if (peak > budget.hardCap) {
                  source.recordFailure(
                    cid,
                    `needs at least ${formatFileSize(peak)} of staging (the CAR, or for an encrypted GCS object the object plus its encrypted temporary copy), ` +
                      `over the staging budget's ${formatFileSize(budget.hardCap)} download ceiling; raise --max-staged-bytes and re-run`,
                    'staging_budget'
                  )
                  break
                }
                overran = true
                continue
              }
              const message = err instanceof Error ? err.message : String(err)
              source.recordFailure(cid, message, failureCategoryOf(err))
              break
            }
            // The object may have taken less room than its listed size claimed up front.
            const shrank = assemblyExtra(written) < reservedHere
            budget.reserved += assemblyExtra(written) - reservedHere
            reservedHere = assemblyExtra(written)
            if (!source.recordSuccess(cid, member)) {
              await unlink(member.memberCarPath).catch(() => undefined)
              budget.reserved -= reservedHere
              budget.inFlight--
              // As with eviction: bytes return only once the file is off the disk.
              const gone = (await stat(member.memberCarPath).catch(() => null)) == null
              budget.free(gone ? written : 0)
              break
            }
            budget.inFlight--
            if (shrank) budget.wakeAll()
            if (db.freeMemberBytes() >= opts.packTargetBytes) {
              // Kick the packer without awaiting it: parking a download
              // worker behind an assembly would serialize the stages this
              // pipeline exists to overlap. The chained promise is awaited
              // at drain, so a pack failure still surfaces.
              void packNow()
            } else {
              // Below the pack threshold. If everyone else is already
              // parked, this member is the only thing that can move the
              // pipeline; re-evaluate so a partial bin ships instead of the
              // run stalling.
              checkStuck()
            }
            break
          }
        }
      }
      await Promise.all(Array.from({ length: Math.min(opts.concurrency, pending.length) }, () => worker()))
      // The remainder below one pack target still ships, in smaller bins.
      await packNow(true)
      if (packError != null) throw packError
    } finally {
      drained = true
      notifyUploader()
    }
  })()

  // Eviction returns a piece's bytes to the budget, which unblocks parked
  // download workers.
  const evictingDeps: DirectUploadDeps = {
    ...cachedDeps,
    evictCar: async (path) => {
      await cachedDeps.evictCar(path)
      // Budget returns only for bytes actually off the disk; an eviction that
      // failed (permissions, EBUSY) leaves the file occupying real space.
      const remaining = await stat(path).catch(() => null)
      if (remaining == null) {
        // Read the row, not a pack-time cache: a bin can upload and evict before its pack call returns.
        budget.free(db.subPiecesByStatus('built').find((s) => s.carPath === path)?.assembledCarLength ?? 0)
      }
    },
  }

  const consumer = runDirectUpload(
    db,
    { ...uploadOptions, waitForMore, forceFlush: () => budget.waiting > 0 },
    evictingDeps
  )

  // Both sides must settle before this function returns: a producer failure
  // drains the consumer (the finally above), and a consumer failure fails
  // the budget so parked and looping download workers stop instead of
  // racing the caller's db.close(). The consumer's own error wins the
  // rethrow; producer workers mostly fail derivatively from failAll.
  const consumerGuarded = consumer.catch((err: unknown) => {
    budget.failAll(err instanceof Error ? err : new Error(String(err)))
    notifyUploader()
    throw err
  })
  const [producerResult, consumerResult] = await Promise.allSettled([producer, consumerGuarded])
  if (consumerResult.status === 'rejected') throw consumerResult.reason
  if (producerResult.status === 'rejected') throw producerResult.reason
  const uploadSummary = consumerResult.value

  if (stuck) {
    log.message('warn: run stopped early: staging budget full with unresolved commits; the summary lists them')
  }

  const counts = db.counts()
  return {
    ...uploadSummary,
    pieces: {
      total: counts.total,
      succeeded: counts.done,
      failed: counts.failed,
      pending: counts.pending,
      oversized: counts.oversized,
    },
    overCap: db.oversizedCids(),
    failures: db.failures(),
    // Anything still `done` outside a recorded piece never shipped: pack
    // failures leave members in exactly this state, and the documented exit
    // contract says such a run must not exit 0.
    unpacked: db.donePiecesFreeForPacking().map((p) => p.cid),
  }
}
