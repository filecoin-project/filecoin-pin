/**
 * Shared Synapse upload functionality
 *
 * Provides a reusable upload pattern for CAR data to Filecoin via Synapse SDK,
 * used by both CLI commands and the pinning server. Uses the StorageManager for
 * provider selection and multi-copy orchestration.
 */
import { createPieceUrlPDP } from '@filoz/synapse-core/utils'
import type {
  CopyResult,
  FailedAttempt,
  PieceCID,
  PullStatus,
  Synapse,
  PullAuthorization,
  UploadResult,
} from '@filoz/synapse-sdk'
import { METADATA_KEYS, type PDPProvider } from '@filoz/synapse-sdk'
import type { StorageContext, StorageManagerUploadOptions } from '@filoz/synapse-sdk/storage'
import type { CID } from 'multiformats/cid'
import type { Logger } from 'pino'
import type { Hash } from 'viem'
import { APPLICATION_SOURCE, IPFS_INDEXED_METADATA } from '../synapse/constants.js'
import type { ProgressEvent, ProgressEventHandler } from '../utils/types.js'

export type UploadProgressEvents =
  | ProgressEvent<'uploadProgress', { bytesUploaded: number }>
  | ProgressEvent<'stored', { providerId: bigint; pieceCid: PieceCID }>
  | ProgressEvent<'piecesAdded', { txHash: Hash; providerId: bigint }>
  | ProgressEvent<'piecesConfirmed', { dataSetId: bigint; providerId: bigint; pieceIds: bigint[] }>
  | ProgressEvent<'copyComplete', { providerId: bigint; pieceCid: PieceCID }>
  | ProgressEvent<'copyFailed', { providerId: bigint; pieceCid: PieceCID; error: Error }>
  | ProgressEvent<'pullProgress', { providerId: bigint; pieceCid: PieceCID; status: PullStatus }>
  | ProgressEvent<'providerSelected', { provider: PDPProvider }>
  | ProgressEvent<'dataSetResolved', { dataSetId: bigint; provider: PDPProvider }>

export type SynapseUploadData = Uint8Array | ReadableStream<Uint8Array>

export interface SynapseUploadOptions {
  /**
   * Optional callbacks for monitoring upload progress
   */
  onProgress?: ProgressEventHandler<UploadProgressEvents>

  /**
   * Context identifier for logging (e.g., pinId, import job ID)
   */
  contextId?: string

  /**
   * Optional metadata to associate with the upload (per-piece)
   */
  pieceMetadata?: Record<string, string>

  /**
   * Optional AbortSignal to cancel the upload operation.
   */
  signal?: AbortSignal

  /**
   * Number of storage copies to create (default determined by SDK).
   */
  copies?: number

  /**
   * Pre-created storage contexts to use directly. When provided, the SDK
   * skips provider selection and uses these contexts as-is.
   *
   * Mutually exclusive with `providerIds`, `dataSetIds`, and `copies`.
   *
   * @example Upload using a pre-resolved context
   * ```ts
   * const [ctx] = await synapse.storage.createContexts({ providerIds: [9n] })
   * uploadToSynapse(synapse, carData, rootCid, logger, { contexts: [ctx] })
   * ```
   */
  contexts?: StorageContext[]

  /**
   * Specific provider IDs to upload to. The SDK resolves or creates data sets
   * on each provider automatically. Mutually exclusive with `dataSetIds` and
   * `contexts`.
   *
   * This is the recommended way to target specific providers. Do not call
   * `createContext()` to resolve data sets first. Pass provider IDs here
   * and the SDK handles the rest.
   *
   * @example Upload to two specific providers
   * ```ts
   * uploadToSynapse(synapse, carData, rootCid, logger, { providerIds: [4n, 9n] })
   * ```
   */
  providerIds?: bigint[]

  /**
   * Specific existing data set IDs to target. Mutually exclusive with
   * `providerIds` and `contexts`.
   *
   * Use only when resuming into a known data set from a prior operation.
   * For first-time uploads to specific providers, use `providerIds` instead.
   */
  dataSetIds?: bigint[]

  /**
   * Provider IDs to exclude from selection.
   */
  excludeProviderIds?: bigint[]

  /**
   * Data set metadata applied when creating or matching contexts.
   */
  metadata?: Record<string, string>

  /**
   * Inject `withIPFSIndexing` into the data set metadata (default true). Curio
   * decides IPNI announcement per data set from this key, so `false` keeps the
   * content out of IPNI.
   */
  ipfsIndexing?: boolean

  /**
   * Returns the `Authorization` header for secondary providers' pull requests, such as a grant so they can copy a
   * private (`read: restricted`) piece from the primary's `/download`. Required for a private upload with
   * more than one copy.
   */
  pullAuthorization?: PullAuthorization
}

export interface SynapseUploadResult {
  pieceCid: string
  size: number
  requestedCopies: number
  complete: boolean
  copies: CopyResult[]
  failedAttempts: FailedAttempt[]
}

/**
 * Get the direct download URL for a piece from a provider
 */
export function getDownloadURL(providerInfo: PDPProvider, pieceCid: string): string {
  const serviceURL = providerInfo.pdp?.serviceURL
  return serviceURL ? createPieceUrlPDP({ cid: pieceCid, serviceURL }) : ''
}

/**
 * Get the service URL from provider info
 */
export function getServiceURL(providerInfo: PDPProvider): string {
  return providerInfo.pdp?.serviceURL ?? ''
}

/**
 * Upload a CAR to Filecoin via Synapse.
 *
 * Uses the StorageManager for multi-copy orchestration. The SDK handles
 * provider selection, data set creation, and SP-to-SP pull for secondary
 * copies.
 *
 * @param synapse - Initialized Synapse instance
 * @param carData - CAR data as bytes or a readable stream
 * @param rootCid - The IPFS root CID to associate with this piece
 * @param logger - Logger instance for tracking
 * @param options - Upload options including context selection and callbacks
 * @returns Upload result including piece CID, size, copies, and failed attempts
 */
export async function uploadToSynapse(
  synapse: Synapse,
  carData: SynapseUploadData,
  rootCid: CID,
  logger: Logger,
  options: SynapseUploadOptions = {}
): Promise<SynapseUploadResult> {
  options.signal?.throwIfAborted()

  const { onProgress, contextId = 'upload' } = options

  if (options.contexts != null) {
    const conflicting = [
      options.providerIds != null && 'providerIds',
      options.dataSetIds != null && 'dataSetIds',
      options.copies != null && 'copies',
      options.excludeProviderIds != null && 'excludeProviderIds',
    ].filter(Boolean)
    if (conflicting.length > 0) {
      throw new Error(
        `Cannot combine 'contexts' with ${conflicting.join(', ')}. ` +
          'Pre-created contexts fully determine provider targeting and copy count.'
      )
    }
  } else if (options.providerIds != null && options.dataSetIds != null) {
    throw new Error(
      "Cannot specify both 'providerIds' and 'dataSetIds'. " +
        'To target specific providers, use providerIds (recommended). ' +
        'Use dataSetIds only when resuming into a known dataset from a prior operation.'
    )
  }

  const uploadOptions: StorageManagerUploadOptions = {
    pieceMetadata: {
      ...(options.pieceMetadata ?? {}),
      [METADATA_KEYS.IPFS_ROOT_CID]: rootCid.toString(),
    },

    callbacks: {
      onProgress: (bytesUploaded) => {
        logger.debug(
          {
            event: 'synapse.upload.progress',
            contextId,
            bytesUploaded,
          },
          'Upload progress update'
        )
        onProgress?.({ type: 'uploadProgress', data: { bytesUploaded } })
      },

      onProviderSelected: (provider) => {
        logger.info(
          {
            event: 'synapse.upload.provider_selected',
            contextId,
            providerId: String(provider.id),
            providerName: provider.name,
          },
          'Provider selected'
        )
        onProgress?.({ type: 'providerSelected', data: { provider } })
      },

      onDataSetResolved: (info) => {
        logger.info(
          {
            event: 'synapse.upload.dataset_resolved',
            contextId,
            dataSetId: String(info.dataSetId),
            providerId: String(info.provider.id),
          },
          'Data set resolved'
        )
        onProgress?.({ type: 'dataSetResolved', data: { dataSetId: info.dataSetId, provider: info.provider } })
      },

      onStored: (providerId, pieceCid) => {
        logger.info(
          {
            event: 'synapse.upload.stored',
            contextId,
            providerId: String(providerId),
            pieceCid: pieceCid.toString(),
          },
          'Piece stored on provider'
        )
        onProgress?.({ type: 'stored', data: { providerId, pieceCid } })
      },

      onPiecesAdded: (txHash, providerId, pieces) => {
        logger.info(
          {
            event: 'synapse.upload.pieces_added',
            contextId,
            txHash,
            providerId: String(providerId),
            pieceCount: pieces.length,
          },
          'Piece addition transaction submitted'
        )
        onProgress?.({ type: 'piecesAdded', data: { txHash, providerId } })
      },

      onPiecesConfirmed: (dataSetId, providerId, pieces) => {
        const pieceIds = pieces.map((p) => p.pieceId)
        logger.info(
          {
            event: 'synapse.upload.pieces_confirmed',
            contextId,
            dataSetId: String(dataSetId),
            providerId: String(providerId),
            pieceIds: pieceIds.map(String),
          },
          'Piece addition confirmed on-chain'
        )
        onProgress?.({ type: 'piecesConfirmed', data: { dataSetId, providerId, pieceIds } })
      },

      onCopyComplete: (providerId, pieceCid) => {
        logger.info(
          {
            event: 'synapse.upload.copy_complete',
            contextId,
            providerId: String(providerId),
            pieceCid: pieceCid.toString(),
          },
          'Secondary copy complete'
        )
        onProgress?.({ type: 'copyComplete', data: { providerId, pieceCid } })
      },

      onCopyFailed: (providerId, pieceCid, error) => {
        logger.warn(
          {
            event: 'synapse.upload.copy_failed',
            contextId,
            providerId: String(providerId),
            pieceCid: pieceCid.toString(),
            error: error.message,
          },
          'Secondary copy failed'
        )
        onProgress?.({ type: 'copyFailed', data: { providerId, pieceCid, error } })
      },

      onPullProgress: (providerId, pieceCid, status) => {
        logger.debug(
          {
            event: 'synapse.upload.pull_progress',
            contextId,
            providerId: String(providerId),
            pieceCid: pieceCid.toString(),
            status,
          },
          'Pull progress update'
        )
        onProgress?.({ type: 'pullProgress', data: { providerId, pieceCid, status } })
      },
    },
  }

  /**
   * Skip injecting default metadata when the caller pinned a target by `dataSetIds`
   * or pre-resolved `contexts`. SDK metadata is used for smart-select matching and
   * for initializing newly-created datasets. Neither applies once the dataset is
   * chosen by ID, and injecting defaults would risk silent mismatches if the SDK
   * ever consults metadata on the resolve-by-id path.
   */
  const hasResolvedTarget = options.dataSetIds != null || options.contexts != null

  if (hasResolvedTarget) {
    if (options.metadata != null) {
      uploadOptions.metadata = options.metadata
    }
  } else {
    const hasCallerSource = options.metadata?.[METADATA_KEYS.SOURCE] != null || synapse.storage.source != null

    const baseMetadata: Record<string, string> = options.ipfsIndexing === false ? {} : { ...IPFS_INDEXED_METADATA }
    if (!hasCallerSource) {
      baseMetadata[METADATA_KEYS.SOURCE] = APPLICATION_SOURCE
    }

    uploadOptions.metadata = {
      ...baseMetadata,
      ...(options.metadata ?? {}),
    }
  }

  // Pass through context selection options
  if (options.contexts == null) {
    if (options.copies != null) {
      uploadOptions.copies = options.copies
    }
    if (options.providerIds != null) {
      uploadOptions.providerIds = options.providerIds
    }
    if (options.dataSetIds != null) {
      uploadOptions.dataSetIds = options.dataSetIds
    }
    if (options.excludeProviderIds != null) {
      uploadOptions.excludeProviderIds = options.excludeProviderIds
    }
  } else {
    // Contexts carry their own provider/dataset bindings; no other targeting needed
    uploadOptions.contexts = options.contexts
  }
  if (options.signal != null) {
    uploadOptions.signal = options.signal
  }
  if (options.pullAuthorization != null) {
    uploadOptions.pullAuthorization = options.pullAuthorization
  }

  const synapseResult: UploadResult = await synapse.storage.upload(carData, uploadOptions)

  logger.info(
    {
      event: 'synapse.upload.success',
      contextId,
      pieceCid: synapseResult.pieceCid.toString(),
      size: synapseResult.size,
      copies: synapseResult.copies.length,
      failedAttempts: synapseResult.failedAttempts.length,
    },
    'Successfully uploaded to Filecoin with Synapse'
  )

  return {
    pieceCid: synapseResult.pieceCid.toString(),
    size: synapseResult.size,
    requestedCopies: synapseResult.requestedCopies,
    complete: synapseResult.complete,
    copies: synapseResult.copies,
    failedAttempts: synapseResult.failedAttempts,
  }
}
