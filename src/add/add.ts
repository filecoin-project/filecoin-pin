/**
 * File and directory add functionality
 *
 * This module handles adding files and directories to Filecoin via Synapse SDK.
 * It encodes content as UnixFS, creates CAR files, and uploads to Filecoin.
 */

import { createReadStream, mkdtempSync, rmSync } from 'node:fs'
import { rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import {
  type ClaimChain,
  COMMITMENT_KEY,
  type PieceMetadata,
  scopeAuthorizationHeader,
  type WriteTarget,
} from '@filoz/keysmith'
import { AddPiecesPermission, CreateDataSetPermission } from '@filoz/synapse-core/session-key'
import { SIZE_CONSTANTS } from '@filoz/synapse-core/utils'
import type { PullAuthorization, Synapse } from '@filoz/synapse-sdk'
import pc from 'picocolors'
import type { Logger } from 'pino'
import type { Hex } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { CliFatal, EXIT_CODE_INCOMPLETE, isCliFatal, isCliIncomplete } from '../common/cli-errors.js'
import { ENCRYPTED_FILE_NAME, encryptPath } from '../common/encryption.js'
import { assertUploadFunds, estimateInputBytes, rerunHint } from '../common/funds-preflight.js'
import { DEVNET_CHAIN_ID } from '../common/get-rpc-url.js'
import {
  assertNoReadMetadata,
  checkGroup,
  newPieceKey,
  OWNER_WALLET_REQUIRED,
  type OwnerGroupKey,
  type OwnerSigner,
  ownerGroupKey,
  ownerSigner,
  READ_KEY,
  READ_RESTRICTED,
} from '../common/group-key.js'
import { grantGroupKey, loadGroupKeyGrants } from '../common/group-key-grant.js'
import { describeLockupShortfall } from '../common/lockup-error.js'
import { type CreatedShare, createShare, pieceClaim, type ShareMode, type ShareSender } from '../common/share-link.js'
import {
  displayDryRunEstimate,
  displayUploadResults,
  performAutoFunding,
  performUpload,
  resolveUploadTargets,
  validatePaymentSetup,
} from '../common/upload-flow.js'
import { carInputError, INPUT_IS_CAR, isCar } from '../core/car/index.js'
import {
  IPFS_INDEXED_METADATA,
  normalizeMetadataConfig,
  PIECE_METADATA_NAME_KEY,
  withDerivedNameMetadata,
} from '../core/metadata/index.js'
import { type EstimateUploadCostOptions, estimateUploadCost } from '../core/payments/index.js'
import { DEFAULT_COPIES } from '../core/synapse/constants.js'
import { getClientAddress, initializeSynapse, isSessionKeyMode } from '../core/synapse/index.js'
import { cleanupTempCar, createCarFromPath } from '../core/unixfs/index.js'
import { getNetworkSlug } from '../core/upload/index.js'
import { createLogger } from '../logger.js'
import { privateUploadsByDefault } from '../login/settings-file.js'
import { noIpfsShare, printShare, shareReminder, shareSender } from '../share/get-share-link.js'
import { parseCLIAuth, parseContextSelectionOptions } from '../utils/cli-auth.js'
import { cancel, createSpinner, formatFileSize, intro, outro } from '../utils/cli-helpers.js'
import { log } from '../utils/cli-logger.js'
import { validateAndNormalizeAutoFundOptions } from '../utils/cli-options.js'
import { buildFilbeamUrl, chainSupportsFilbeam, printEgressNotice } from '../utils/cli-options-egress.js'
import { resolveMetadataOptions } from '../utils/cli-options-metadata.js'
import type { AddDryRunResult, AddOptions, AddResult } from './types.js'

/**
 * Validate that a path exists and is a regular file or directory
 */
async function validatePath(path: string): Promise<{
  exists: boolean
  stats?: any
  isDirectory?: boolean
  error?: string
}> {
  try {
    const stats = await stat(path)
    if (stats.isFile()) {
      return { exists: true, stats, isDirectory: false }
    }
    if (stats.isDirectory()) {
      return { exists: true, stats, isDirectory: true }
    }
    // Not a file or directory (could be symlink, socket, etc.)
    return { exists: false, error: `Not a file or directory: ${path}` }
  } catch (error: any) {
    // Differentiate between not found and other errors
    if (error?.code === 'ENOENT') {
      return { exists: false, error: `Path not found: ${path}` }
    }
    // Other errors like permission denied, etc.
    return {
      exists: false,
      error: `Cannot access path: ${path} (${error?.message || 'unknown error'})`,
    }
  }
}

/** ` (2 symlinks, 1 special file skipped)`, or empty when nothing was skipped. Counts only, no names. */
function describeSkipped(walk: { skippedSymlinks: string[]; skippedSpecial: string[] }): string {
  const plural = (n: number, noun: string) => `${n} ${noun}${n === 1 ? '' : 's'}`
  const parts = [
    ...(walk.skippedSymlinks.length > 0 ? [plural(walk.skippedSymlinks.length, 'symlink')] : []),
    ...(walk.skippedSpecial.length > 0 ? [plural(walk.skippedSpecial.length, 'special file')] : []),
  ]
  return parts.length > 0 ? ` (${parts.join(', ')} skipped)` : ''
}

/** The PDP service URLs of the providers that took a copy. */
async function copyServiceUrls(synapse: Synapse, copies: readonly { providerId: bigint }[]): Promise<string[]> {
  const providers = await Promise.all(copies.map(({ providerId }) => synapse.providers.getProvider({ providerId })))
  return providers.flatMap((provider) => provider?.pdp?.serviceURL ?? [])
}

/** How long the claim behind a private upload's pull grants lasts: one `add` run, however long it takes. */
const PULL_CLAIM_SECONDS = 24 * 3600
/** How long each pull grant lives, in seconds. */
const PULL_GRANT_LIFETIME = 240

/**
 * Returns the `Authorization` header for secondary providers' pull requests, which Curio passes on to the primary's
 * `/download`. An `add` uploads one piece, and Synapse groups pulls by this function, so the claim names only that
 * piece (`piece:<salt>`): the owner signs it as a root, and a session key delegates it from the Grant that covers the
 * piece. A session Grant that allows no delegation (`--delegation-depth 0`) signs with its own chain instead, which
 * reaches the Grant's whole group. Each call signs a fresh scope request, so a provider's retries never carry a stale one.
 */
async function pullGrants(
  bearer: OwnerSigner,
  sender: () => Promise<ShareSender>,
  target: WriteTarget,
  labels: PieceMetadata,
  chainId: number,
  grantChain: ClaimChain | undefined
): Promise<PullAuthorization> {
  let claim = grantChain
  if (claim == null || (claim.links.at(-1)?.maxDepth ?? 0) >= 1) {
    const from = await sender()
    try {
      const issued = await pieceClaim(from, target.ref, labels, bearer.address, {
        chainId,
        expires: Math.floor(Date.now() / 1000) + PULL_CLAIM_SECONDS,
      })
      issued.pieceKey.fill(0)
      claim = issued.chain
    } finally {
      if ('grants' in from) for (const g of from.grants) g.key.fill(0)
    }
  }
  const chain = claim
  return () => scopeAuthorizationHeader(bearer, chain, { expiresIn: PULL_GRANT_LIFETIME })
}

/**
 * The group key (and group) a session key writes under, from its Grants. A missing or invalid
 * Grant, or a group no Grant covers, throws before anything is packed or uploaded: never fall
 * back to plaintext.
 */
async function sessionGroupKey(
  synapse: Synapse,
  sessionKey: string,
  group: string | undefined,
  logger: Logger
): Promise<OwnerGroupKey> {
  const session = { sessionKey: sessionKey as Hex, walletAddress: getClientAddress(synapse) }
  return grantGroupKey(synapse, await loadGroupKeyGrants(session, synapse.chain.id), group, logger)
}

/**
 * Whether one upload is private: `--private` or `--public` decides it, else the setting
 * (`FILECOIN_PIN_UPLOADS`, or `login --private-uploads`). Without either flag or the setting, an upload is public.
 *
 * @throws When both flags are given.
 */
export function resolvePrivate(flags: { private?: boolean; public?: boolean }, privateByDefault: boolean): boolean {
  if (flags.private === true && flags.public === true) throw new Error('Choose --private or --public, not both')
  if (flags.private === true) return true
  if (flags.public === true) return false
  return privateByDefault
}

/**
 * Normalize Commander options and run the add flow.
 *
 * Commander wiring calls this so option validation errors are displayed by the
 * command UI layer and command files only own exit-code handling.
 */
export async function runAddFromCli(path: string, options: Record<string, any>): Promise<AddResult | AddDryRunResult> {
  let addOptions: AddOptions
  try {
    const autoFundOptions = validateAndNormalizeAutoFundOptions(options)
    const {
      metadata: _metadata,
      dataSetMetadata: _dataSetMetadata,
      datasetMetadata: _datasetMetadata,
      erc8004Type: _erc8004Type,
      erc8004Agent: _erc8004Agent,
      '8004Type': _erc8004TypeAlias,
      '8004Agent': _erc8004AgentAlias,
      autoFund: _autoFund,
      minRunwayDays: _minRunwayDays,
      maxBalance: _maxBalance,
      egressProvider: rawEgressProvider,
      public: _public,
      ...addOptionsFromCli
    } = options
    const { pieceMetadata, dataSetMetadata } = resolveMetadataOptions(options, { includeErc8004: true })

    const egressProvider = rawEgressProvider ?? 'none'

    addOptions = {
      ...addOptionsFromCli,
      ...autoFundOptions,
      private: resolvePrivate(options, privateUploadsByDefault()),
      filePath: path,
      egressProvider,
      ...(pieceMetadata && { pieceMetadata }),
      ...(dataSetMetadata && { dataSetMetadata }),
    }
  } catch (error) {
    log.line(`${pc.red('Error:')} ${error instanceof Error ? error.message : String(error)}`)
    log.flush()
    cancel('Add cancelled')
    throw error
  }

  return await runAdd(addOptions)
}

/**
 * Run the file or directory add process
 *
 * @param options - Add configuration
 */
export async function runAdd(options: AddOptions): Promise<AddResult | AddDryRunResult> {
  intro(pc.bold('Filecoin Pin Add'))

  const spinner = createSpinner()

  const { pieceMetadata: userPieceMetadata, dataSetMetadata } = normalizeMetadataConfig({
    pieceMetadata: options.pieceMetadata,
    dataSetMetadata: options.dataSetMetadata,
  })

  // Initialize logger (silent for CLI output)
  const logger = createLogger({ logLevel: process.env.LOG_LEVEL || 'silent' })

  // Map the public egress provider to the SDK's withCDN boolean (internal only).
  const withCDN = options.egressProvider === 'beam'
  const ipfsIndexing = options.ipfs !== false
  // --private implies --encrypt: a private data set is always encrypted.
  const encrypt = options.encrypt === true || options.private === true
  let tempCarPath: string | undefined
  let encryptDir: string | undefined
  // The envelope's header labels (public), kept for --get-share-link.
  let encryptedLabels: PieceMetadata | undefined
  // Ctrl-C, kill and a closed terminal: clack's spinner installs its own SIGINT handler in start()
  // and the first listener to call process.exit wins, so these are registered before the spinner
  // restarts. They remove the private temp directory (envelope and outer CAR) synchronously,
  // if it exists yet.
  const onSignal = (): void => {
    if (encryptDir != null) {
      rmSync(encryptDir, { recursive: true, force: true })
    }
    process.exit(EXIT_CODE_INCOMPLETE)
  }
  const cleanupSignals = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const
  // Declared here so the finally below zeroes its key on every exit path.
  let groupKey: OwnerGroupKey | undefined
  // A private upload's secondary copies pull from the primary's /download with a grant: who signs it, and for whom.
  let pull: { bearer: OwnerSigner; sender: () => Promise<ShareSender> } | undefined

  try {
    // Checked by keysmith's rules before any signature or upload.
    if (options.group != null && !encrypt)
      throw new Error('--group needs --encrypt or --private: a group names who can decrypt')
    const group = options.group == null ? undefined : checkGroup(options.group)
    // --get-share-link*: at most one, only for an encrypted upload, and checked before uploading.
    if (options.getShareLink === true && options.getShareLinkRestricted === true) {
      throw new Error('Choose --get-share-link or --get-share-link-restricted, not both')
    }
    let shareMode: ShareMode | undefined
    if (options.getShareLinkRestricted === true) shareMode = 'restricted'
    else if (options.getShareLink === true) shareMode = 'open'
    if (shareMode != null && !encrypt) {
      throw new Error('--get-share-link needs --encrypt: plain content is shared by its CID')
    }
    if (shareMode != null && !ipfsIndexing) throw new Error(noIpfsShare(options.private === true))
    if (options.private === true && withCDN) {
      throw new Error("--private can't be used with --egress-provider beam: FilBeam serves pieces publicly")
    }
    assertNoReadMetadata(dataSetMetadata)

    // Validate path exists and is readable
    spinner.start('Validating path...')

    const pathValidation = await validatePath(options.filePath)
    if (!pathValidation.exists || !pathValidation.stats) {
      spinner.stop(`${pc.red('✗')} ${pathValidation.error}`)
      cancel('Add cancelled')
      throw new Error(pathValidation.error)
    }

    const pathStat = pathValidation.stats
    const isDirectory = pathValidation.isDirectory || false

    const pathType = isDirectory ? 'Directory' : 'File'
    const sizeDisplay = isDirectory ? '' : ` (${formatFileSize(pathStat.size)})`
    spinner.stop(`${pc.green('✓')} ${pathType} validated${sizeDisplay}`)

    // Fail fast on CAR-of-CAR before auth/payment checks run. Encrypted input is
    // packed as a file inside the payload, so a CAR file is valid input for --encrypt.
    if (!isDirectory && !encrypt) {
      const sniff = createReadStream(options.filePath)
      try {
        if (await isCar(sniff)) {
          throw carInputError(options.filePath)
        }
      } finally {
        sniff.destroy()
      }
    }

    // Validate context selection options early (before expensive operations)
    const contextSelection = parseContextSelectionOptions(options)

    // Initialize Synapse SDK
    spinner.start('Initializing Synapse SDK...')

    const config = parseCLIAuth(options)
    if (dataSetMetadata) {
      config.dataSetMetadata = dataSetMetadata
    }
    if (withCDN) config.withCDN = true
    config.requiredPermissions = [CreateDataSetPermission, AddPiecesPermission]

    const synapse = await initializeSynapse(config, logger)
    const networkSlug = getNetworkSlug(synapse.chain)
    const network = synapse.chain.name

    spinner.stop(`${pc.green('✓')} Connected to ${pc.bold(network)}`)

    if (withCDN && chainSupportsFilbeam(synapse)) {
      printEgressNotice('beam')
    }

    // The group key is settled before any data set is chosen: encrypted uploads land in data
    // sets tagged with it. The owner wallet signs for it; a session key opens its Grant instead.
    if (encrypt) {
      const signer = ownerSigner(synapse)
      if (signer != null) {
        spinner.start('Deriving the encryption key from the owner wallet...')
        groupKey = await ownerGroupKey(synapse, signer, logger, group)
        spinner.stop(`${pc.green('✓')} Encryption key derived`)
        if (options.private === true) {
          const commitment = groupKey.dataSetMetadata[COMMITMENT_KEY]
          pull = { bearer: signer, sender: async () => ({ owner: signer, ...(commitment != null && { commitment }) }) }
        }
      } else if ('sessionKey' in config && config.sessionKey != null) {
        spinner.start("Opening this session key's group key Grant...")
        groupKey = await sessionGroupKey(synapse, config.sessionKey, group, logger)
        spinner.stop(`${pc.green('✓')} Group key Grant opened`)
        if (options.private === true)
          pull = {
            bearer: privateKeyToAccount(config.sessionKey as Hex),
            sender: () => shareSender(config, synapse.chain.id),
          }
      } else {
        // A plain Error, so the catch below prints it (a CliFatal is taken as already shown).
        throw new Error(OWNER_WALLET_REQUIRED)
      }
    }

    // An encrypted upload requires its IPFS mode explicitly too, so explicit and
    // metadata-filtered targets are checked against it like reused ones. A private one
    // also requires read=restricted, which every new data set (every copy) is created with.
    const requiredMetadata =
      groupKey == null
        ? undefined
        : {
            ...groupKey.dataSetMetadata,
            ...(options.private === true && { [READ_KEY]: READ_RESTRICTED }),
            ...(ipfsIndexing && IPFS_INDEXED_METADATA),
          }
    const targets = await resolveUploadTargets(synapse, contextSelection, {
      ...(dataSetMetadata != null && { dataSetMetadata }),
      ...(requiredMetadata != null && { requiredMetadata }),
      ...(options.copies != null && { copies: options.copies }),
      withCDN,
      ipfsIndexing,
      spinner,
      logger,
    })
    if (targets.dataSetIds != null) {
      contextSelection.dataSetIds = targets.dataSetIds
    }
    const effectiveDataSetMetadata = targets.dataSetMetadata

    const estimateOptions: EstimateUploadCostOptions = {
      ...(options.copies != null && { copies: options.copies }),
      ...(contextSelection.providerIds && { providerIds: contextSelection.providerIds }),
      ...(contextSelection.dataSetIds && { dataSetIds: contextSelection.dataSetIds }),
      ...(effectiveDataSetMetadata && { metadata: effectiveDataSetMetadata }),
      withCDN,
      ipfsIndexing,
    }

    // The exact invocation, flags included, for the "Then re-run" hint.
    const rerunCommand = rerunHint()
    if (!options.dryRun && isSessionKeyMode(synapse)) {
      // A session key cannot deposit, so check the account can pay before
      // any packing happens and point at the console when it cannot.
      spinner.start('Checking the account can pay for this upload...')
      const estimatedBytes = await estimateInputBytes(options.filePath, isDirectory, options.includeHidden)
      await assertUploadFunds(synapse, estimatedBytes, estimateOptions, rerunCommand, spinner)
      spinner.stop(`${pc.green('✓')} Account can pay for this upload`)
    } else if (!options.autoFund && !options.dryRun) {
      // Check payment setup (may configure permissions if needed).
      // Skipped for --dry-run: this can submit an allowance-approval transaction,
      // which a dry run must never do.
      spinner.start('Checking payment setup...')
      await validatePaymentSetup(synapse, 0, spinner)
    }

    let packPath = options.filePath
    if (groupKey != null) {
      // Handlers first, then the directory: mkdtempSync creates it (0700, so the envelope and
      // outer CAR stay private) and assigns it within one tick, so no signal falls in between.
      for (const signal of cleanupSignals) process.once(signal, onSignal)
      encryptDir = mkdtempSync(join(tmpdir(), 'filecoin-pin-encrypt-'))
      spinner.start(`Encrypting ${pathType.toLowerCase()}...`)
      packPath = join(encryptDir, ENCRYPTED_FILE_NAME)
      const pieceKey = newPieceKey(groupKey.target)
      encryptedLabels = pieceKey.appMetadata
      // The group key is needed only for this upload's key, and that key only to encrypt.
      groupKey.target.key.fill(0)
      const { plan } = await encryptPath(
        options.filePath,
        packPath,
        pieceKey,
        { ...(options.includeHidden !== undefined && { includeHidden: options.includeHidden }) },
        SIZE_CONSTANTS.MAX_UPLOAD_SIZE
      ).finally(() => pieceKey.cek.fill(0))
      spinner.stop(`${pc.green('✓')} ${pathType} encrypted${describeSkipped(plan.walk)}`)
    }

    // Create CAR from file or directory. An envelope is always packed as a single file.
    // With --encrypt the packed file is the envelope, and its root is the Encrypted root CID.
    const packedLabel = groupKey == null ? pathType : 'Encrypted envelope'
    spinner.start(`Packing ${packedLabel.toLowerCase()} for IPFS...`)

    const { carPath, rootCid, name } = await createCarFromPath(packPath, {
      logger,
      spinner,
      isDirectory: isDirectory && groupKey == null,
      ...(options.includeHidden !== undefined && { includeHidden: options.includeHidden }),
      ...(encryptDir != null && { tempDir: encryptDir }),
    })
    tempCarPath = carPath

    // File-vs-directory is recovered by inspecting the root CID
    // (codec + UnixFS Data.Type), not from a key-name distinction.
    const pieceMetadata = withDerivedNameMetadata(userPieceMetadata, name)

    spinner.stop(`${pc.green('✓')} ${packedLabel} packed with root CID: ${rootCid.toString()}`)

    // The CLI still materializes a full CAR on disk first. This only avoids
    // buffering that CAR again in memory during upload.
    spinner.start('Inspecting packed IPFS content...')
    const { size: carSize } = await stat(tempCarPath)
    const carData = Readable.toWeb(createReadStream(tempCarPath)) as ReadableStream<Uint8Array>
    spinner.stop(`${pc.green('✓')} Packed IPFS content ready (${formatFileSize(carSize)})`)

    if (options.dryRun) {
      spinner.start('Estimating upload cost...')
      const estimate = await estimateUploadCost(synapse, carSize, estimateOptions)
      spinner.stop(`${pc.green('✓')} Cost estimate ready`)

      const result: AddDryRunResult = {
        dryRun: true,
        filePath: options.filePath,
        fileSize: carSize,
        ...(isDirectory && { isDirectory }),
        rootCid: rootCid.toString(),
        requestedCopies: estimate.requestedCopies,
        newDataSetCount: estimate.newDataSetCount,
        costs: estimate.costs,
      }

      displayDryRunEstimate(result, estimate, network)
      outro('Dry run complete — no upload performed')
      return result
    }

    const autoFundOptions: Parameters<typeof performAutoFunding>[3] = {
      withCDN,
      ipfsIndexing,
      ...(effectiveDataSetMetadata && { metadata: effectiveDataSetMetadata }),
      ...(options.copies != null && { copies: options.copies }),
    }
    if (contextSelection.providerIds) {
      autoFundOptions.providerIds = contextSelection.providerIds
      autoFundOptions.copies = contextSelection.providerIds.length
    }
    if (contextSelection.dataSetIds) {
      autoFundOptions.dataSetIds = contextSelection.dataSetIds
      autoFundOptions.copies = contextSelection.dataSetIds.length
    }

    // Session mode wins over --auto-fund, as in import: a session key cannot deposit.
    if (isSessionKeyMode(synapse)) {
      // Same block and link as the preflight, now with the real CAR size.
      spinner.start('Checking the account can pay for this upload...')
      await assertUploadFunds(synapse, carSize, estimateOptions, rerunCommand, spinner)
      spinner.stop(`${pc.green('✓')} Account can pay for this upload`)
    } else if (options.autoFund) {
      if (options.minRunwayDays !== undefined) {
        autoFundOptions.minRunwayDays = options.minRunwayDays
      }
      if (options.maxBalance !== undefined) {
        autoFundOptions.maxBalance = options.maxBalance
      }

      await performAutoFunding(synapse, carSize, spinner, autoFundOptions)
    } else {
      spinner.start('Checking payment capacity...')
      await validatePaymentSetup(synapse, carSize, spinner, estimateOptions)
    }

    // Auto-skip IPNI on devnet (no IPNI infrastructure available) and when nothing is announced (--no-ipfs).
    const skipIpniVerification =
      options.skipIpniVerification || !ipfsIndexing || options.private === true || synapse.chain.id === DEVNET_CHAIN_ID

    const uploadOptions: Parameters<typeof performUpload>[3] = {
      contextType: 'add',
      fileSize: carSize,
      logger,
      spinner,
      skipIpniVerification,
      ipfsIndexing,
      encrypted: groupKey != null,
      ...(pieceMetadata && { pieceMetadata }),
      ...(effectiveDataSetMetadata && { metadata: effectiveDataSetMetadata }),
      ...(options.copies != null && { copies: options.copies }),
    }
    if (contextSelection.providerIds) {
      uploadOptions.providerIds = contextSelection.providerIds
      uploadOptions.copies = contextSelection.providerIds.length
    }
    if (contextSelection.dataSetIds) {
      uploadOptions.dataSetIds = contextSelection.dataSetIds
      uploadOptions.copies = contextSelection.dataSetIds.length
    }

    // Upload to Synapse (SDK handles provider selection and multi-copy)
    const requestedCopies = uploadOptions.copies ?? DEFAULT_COPIES
    // Only secondary copies pull. Signed now the piece's salt exists, so the claim reaches only this upload.
    if (pull != null && groupKey != null && encryptedLabels != null && requestedCopies > 1) {
      uploadOptions.pullAuthorization = await pullGrants(
        pull.bearer,
        pull.sender,
        groupKey.target,
        encryptedLabels,
        synapse.chain.id,
        groupKey.readClaim
      )
    }
    const uploadResult = await performUpload(synapse, carData, rootCid, uploadOptions)

    // Display results
    spinner.stop('━━━ Add Complete ━━━')

    const result: AddResult = {
      filePath: options.filePath,
      fileSize: carSize,
      ...(isDirectory && { isDirectory }),
      rootCid: rootCid.toString(),
      pieceCid: uploadResult.pieceCid,
      size: uploadResult.size,
      requestedCopies,
      copies: uploadResult.copies,
      failedAttempts: uploadResult.failedAttempts,
    }

    // Without IPFS indexing a provider has no index from the root to the private piece, so it is read by piece.
    const readByPiece = options.private === true && !ipfsIndexing ? ` --piece ${uploadResult.pieceCid}` : ''
    // The upload has succeeded, so a share that cannot be made only warns: get-share-link can retry it.
    let share: CreatedShare | undefined
    if (shareMode != null && encryptedLabels != null) {
      try {
        share = await createShare({
          sender: await shareSender(config, synapse.chain.id),
          rootCid,
          labels: encryptedLabels,
          mode: shareMode,
          // A private upload's link carries the right to fetch it, from the providers that took a copy.
          ...(options.private === true && {
            private: {
              cid: rootCid.toString(),
              providers: await copyServiceUrls(synapse, uploadResult.copies),
              chainId: synapse.chain.id,
            },
          }),
        })
      } catch (error) {
        const retry = `filecoin-pin get-share-link ${rootCid}${readByPiece}${shareMode === 'restricted' ? ' --restricted' : ''}`
        log.warn(`No share link: ${error instanceof Error ? error.message : String(error)}. Run \`${retry}\` to retry.`)
      }
    }

    const filbeamUrl = buildFilbeamUrl(synapse, uploadResult.pieceCid, withCDN)
    const egress = filbeamUrl == null ? undefined : { filbeamUrl }

    // The plaintext path stays out of the printed summary (CI logs, shared terminals); the
    // returned result keeps it for programmatic callers.
    displayUploadResults(
      encrypt
        ? {
            ...result,
            filePath: `${pieceMetadata?.[PIECE_METADATA_NAME_KEY] ?? ENCRYPTED_FILE_NAME} (the real name stays inside the ciphertext)`,
            // A private piece is not served on /public/: printing that URL would only lead to a 404.
            ...(options.private === true && { copies: result.copies.map((copy) => ({ ...copy, retrievalUrl: '' })) }),
          }
        : result,
      'Add',
      network,
      networkSlug,
      egress
    )
    if (encrypt) {
      log.line('')
      log.line(
        pc.yellow(
          options.private === true
            ? 'Content is private: providers serve it only on the authenticated path, and it is readable with the owner wallet or a session key holding its group key Grant (via `filecoin-pin login`).'
            : 'Content is encrypted: readable with the owner wallet, a session key holding its group key Grant (via `filecoin-pin login`), or any holder of a Share Link and associated Access Key.'
        )
      )
      if (options.private === true) {
        // Not served on the public /ipfs path: get fetches it from /download on the owner's private data sets.
        log.line(`  Read it back: filecoin-pin get ${result.rootCid}${readByPiece}`)
      }
      log.flush()
    }
    if (share != null && shareMode != null) log.warn(shareReminder(shareMode))

    if (uploadResult.copies.length < requestedCopies) {
      log.line('')
      log.line(
        pc.yellow(
          `${uploadResult.failedAttempts.length} copy failure(s). ` +
            `Got ${uploadResult.copies.length}/${requestedCopies} copies. Data is stored but with reduced redundancy.`
        )
      )
      log.flush()
      outro('Add completed with errors')
    } else if (uploadResult.failedAttempts.length > 0) {
      log.line('')
      log.line(pc.gray(`${uploadResult.failedAttempts.length} non-critical copy failure(s) during upload.`))
      log.flush()
      outro('Add completed successfully')
    } else {
      outro('Add completed successfully')
    }
    if (share != null) printShare(share, options.private === true)

    return result
  } catch (error) {
    if (isCliIncomplete(error)) {
      spinner.stop()
      cancel(error.message)
      throw error
    }
    if (isCliFatal(error)) {
      spinner.stop()
      logger.error({ event: 'add.failed', error }, 'Add failed')
      if (tempCarPath) {
        await cleanupTempCar(tempCarPath, logger)
      }
      throw error
    }

    const carInput = error instanceof Error && (error as { code?: string }).code === INPUT_IS_CAR
    const message = error instanceof Error ? error.message : 'Unknown error'
    const lockup = describeLockupShortfall(error)
    if (lockup == null) {
      spinner.stop(`${pc.red('✗')} ${carInput ? message : `Add failed: ${message}`}`)
      if (carInput) {
        log.line('')
        log.line(pc.cyan(`  filecoin-pin import ${options.filePath}`))
        log.flush()
      }
    } else {
      spinner.stop(`${pc.red('✗')} Add failed: ${lockup.headline}`)
      log.line('')
      for (const hint of lockup.hints) {
        log.line(`  ${pc.cyan(hint)}`)
      }
      log.flush()
    }
    logger.error({ event: 'add.failed', error }, 'Add failed')

    // Always cleanup temp CAR even on error
    if (tempCarPath) {
      await cleanupTempCar(tempCarPath, logger)
    }

    cancel(carInput ? 'Add cancelled' : 'Add failed')
    throw new CliFatal(message, { cause: error instanceof Error ? error : undefined })
  } finally {
    groupKey?.target.key.fill(0)
    for (const signal of cleanupSignals) process.off(signal, onSignal)
    if (encryptDir) {
      await rm(encryptDir, { recursive: true, force: true })
    }
  }
}
