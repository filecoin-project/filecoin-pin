import type { Synapse, UploadCosts } from '@filoz/synapse-sdk'
import { resolveIpfsIndexedMetadata } from '../metadata/index.js'
import { DEFAULT_COPIES } from '../synapse/constants.js'

export interface EstimateUploadCostOptions {
  /** Number of storage copies to create. Ignored if `providerIds`/`dataSetIds` are set. */
  copies?: number
  /** Specific provider IDs to target. Determines copy count when set. */
  providerIds?: bigint[]
  /** Specific existing data set IDs to target. Determines copy count when set. */
  dataSetIds?: bigint[]
  /** Data set metadata used to match/create contexts. */
  metadata?: Record<string, string>
  /** Whether CDN (FilBeam) is enabled for the upload. */
  withCDN?: boolean
  /** Inject `withIPFSIndexing` when matching or creating contexts (default true). */
  ipfsIndexing?: boolean
  /** Number of pieces the bytes are uploaded as (default 1). Each piece pays its own add-pieces fee. */
  pieceCount?: number
}

export interface UploadCostEstimate {
  /** Number of copies the estimate was computed for. */
  requestedCopies: number
  /** How many of those copies would create a new data set. */
  newDataSetCount: number
  /** Aggregated cost breakdown across all copies. */
  costs: UploadCosts
}

/** Split a byte total into `count` near-equal pieces; pricing depends on the total and the count, not the split. */
function splitBytes(total: bigint, count: number): bigint[] {
  const base = total / BigInt(count)
  const remainder = Number(total % BigInt(count))
  return Array.from({ length: count }, (_, i) => (i < remainder ? base + 1n : base))
}

/**
 * Estimate the cost of an upload without submitting any transaction.
 *
 * Resolves contexts via `createContexts()` using the same selectors the real
 * upload would use, then aggregates costs across all of them with
 * `calculateMultiContextCosts()`. That function sums per-context lockup/fees
 * while computing account-level debt/runway/buffer exactly once; calling the
 * single-context `getUploadCosts()` once per copy and summing the results
 * would double-count those account-level terms.
 *
 * @param synapse - Initialized Synapse instance (read-only auth is sufficient)
 * @param fileSize - Size of the data to upload, in bytes
 * @param options - Copy count / targeting / metadata, mirroring the real upload's selectors
 */
export async function estimateUploadCost(
  synapse: Synapse,
  fileSize: number,
  options: EstimateUploadCostOptions = {}
): Promise<UploadCostEstimate> {
  const requestedCopies = options.providerIds?.length ?? options.dataSetIds?.length ?? options.copies ?? DEFAULT_COPIES

  const resolvedMetadata = resolveIpfsIndexedMetadata(options.metadata, options.dataSetIds, options.ipfsIndexing)

  const contexts = await synapse.storage.createContexts({
    copies: requestedCopies,
    ...(options.providerIds && { providerIds: options.providerIds }),
    ...(options.dataSetIds && { dataSetIds: options.dataSetIds }),
    metadata: resolvedMetadata,
    ...(options.withCDN && { withCDN: options.withCDN }),
  })

  const newDataSetCount = contexts.filter((context) => context.dataSetId == null).length
  const costs = await synapse.storage.calculateMultiContextCosts(contexts, {
    pieceSizes: splitBytes(BigInt(fileSize), options.pieceCount ?? 1),
  })

  return { requestedCopies, newDataSetCount, costs }
}
