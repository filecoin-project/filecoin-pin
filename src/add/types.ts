import type { FailedAttempt } from '@filoz/synapse-sdk'
import type { IpniObservation, UploadCopyResult, UploadDryRunResult } from '../common/upload-flow.js'
import type { CLIAuthOptions } from '../utils/cli-auth.js'
import type { CLIAutoFundOptions } from '../utils/cli-options.js'
import type { EgressProvider } from '../utils/cli-options-egress.js'

export interface AddOptions extends CLIAuthOptions, CLIAutoFundOptions {
  filePath: string
  /** Number of storage copies to create */
  copies?: number
  /** Piece metadata attached to each upload */
  pieceMetadata?: Record<string, string>
  /** Data set metadata applied when creating or updating the storage context */
  dataSetMetadata?: Record<string, string>
  /** Skip IPNI advertisement verification after upload */
  skipIpniVerification?: boolean
  /** Include hidden entries (dotfiles) when packing a directory */
  includeHidden?: boolean
  /** Egress provider for piece retrieval ('beam' enables FilBeam CDN). Defaults to off when unset. */
  egressProvider?: EgressProvider
  /** Estimate upload cost and exit before any upload or deposit transaction */
  dryRun?: boolean
  /** Encrypt the file or directory before upload with a key derived from the owner wallet */
  encrypt?: boolean
  /** Upload to private data sets (`read=restricted`), served only on the authenticated path. Implies `encrypt`. */
  private?: boolean
  /** With `encrypt`: the group to write under (keysmith path rules); default the group key root, or a session Grant's own group. */
  group?: string
  /**
   * IPFS indexing (default true). `false` (`--no-ipfs`) uploads to data sets without
   * `withIPFSIndexing`, so the provider does not announce the content to IPNI, and
   * skips the IPNI wait.
   */
  ipfs?: boolean
  /** With `encrypt`: print a Share link that carries its own key. */
  getShareLink?: boolean
  /** With `encrypt`: a Share link plus its Access key, to send separately. */
  getShareLinkRestricted?: boolean
}

export interface AddResult {
  filePath: string
  fileSize: number
  isDirectory?: boolean
  rootCid: string
  pieceCid: string
  size: number
  requestedCopies: number
  copies: UploadCopyResult[]
  failedAttempts: FailedAttempt[]
  shareUrl?: string
  ipni: IpniObservation
}

export interface AddDryRunResult extends UploadDryRunResult {
  isDirectory?: boolean
}
