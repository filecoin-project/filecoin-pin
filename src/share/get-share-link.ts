/**
 * Mint a Share link (#779) for one encrypted upload, named by its Encrypted root CID.
 *
 * The upload's header labels (owner, group key, salt) come from its own verified first blocks
 * (`envelope-labels.ts`).
 * The sharer's credentials then derive the upload's key: nothing else is downloaded or decrypted.
 */

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { PieceMetadata } from '@filoz/keysmith'
import { CID } from 'multiformats/cid'
import pc from 'picocolors'
import type { Logger } from 'pino'
import type { Address } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { CliFatal } from '../common/cli-errors.js'
import {
  envelopeLabelsFromCar,
  NotEncryptedUploadError,
  privateEnvelopeLabels,
  readEnvelopeLabels,
} from '../common/envelope-labels.js'
import { GRANT_LOGIN_COMMAND } from '../common/group-key.js'
import { loadGroupKeyGrants } from '../common/group-key-grant.js'
import {
  type Authorizations,
  approvedAclProviderUrls,
  approvedProviderUrls,
  FetchFailedError,
  fetchVerifiedCar,
  gatedDownload,
  type IpniLookup,
  ipniLookup,
  NoProviderError,
  ownProviderUrls,
  publicIpniUrls,
  RESPONSE_TIMEOUT_MS,
  reasonOf,
} from '../common/ipfs-car-fetch.js'
import { type CreatedShare, createShare, type ShareMode, type ShareSender } from '../common/share-link.js'
import type { SynapseSetupConfig } from '../core/synapse/index.js'
import { addressOf, privateAccessOf, readOnlySynapse } from '../get/get.js'
import { type CLIAuthOptions, getCLILogger, parseCLIAuth } from '../utils/cli-auth.js'
import { cancel, createSpinner, intro, outro } from '../utils/cli-helpers.js'

type ReadOnlySynapse = () => ReturnType<typeof readOnlySynapse>

const SHARE_NEEDS_CREDENTIALS = `Sharing needs the owner wallet (set PRIVATE_KEY) or a session key with a group key Grant (run \`${GRANT_LOGIN_COMMAND}\`).`

export interface GetShareLinkOptions extends CLIAuthOptions {
  restricted?: boolean
  viewer?: string
  /** A private upload's piece CID: its header is read on the authenticated path, and the link fetches it there. */
  piece?: string
}

/**
 * A private upload's header labels, from its piece fetched on the authenticated path with the owner
 * wallet or the session key's Grants, and the providers that hold it (the sharer's own read-restricted
 * data sets), fetched at `/download/<piece>`, or `/download/<root>` without `piece`. Undefined
 * without `piece` when none of them serves the root, so the upload may be public.
 */
async function findPrivateUpload(
  cid: CID,
  rootLookup: IpniLookup,
  piece: string | undefined,
  auth: SynapseSetupConfig,
  address: Address,
  chainId: number,
  logger: Logger,
  synapse: ReadOnlySynapse
): Promise<{ labels: PieceMetadata; providers: string[]; target: string } | undefined> {
  const authorizations = privateAccessOf(auth, address, logger, { chainId, synapse })
  if (authorizations == null) throw new Error(SHARE_NEEDS_CREDENTIALS)
  // What the link will ask for, and what is read here: the piece if named, else the root.
  const target = piece ?? cid.toString()
  let providers: string[]
  try {
    // The data sets, then IPNI's ACL records for approved providers; a failed IPNI lookup only narrows the list.
    const [own, listed] = await Promise.all([
      ownProviderUrls(await synapse(), logger, true),
      approvedAclProviderUrls(piece == null ? rootLookup : ipniLookup(CID.parse(target)), async () =>
        approvedProviderUrls(await synapse())
      ).catch((error: unknown) => {
        logger.warn({ reason: reasonOf(error) }, 'IPNI lookup of private providers failed')
        return []
      }),
    ])
    providers = [...new Set([...own, ...listed])]
  } catch (error) {
    // Unsearched private uploads: the upload is taken as public, unless --piece says it is private.
    if (piece != null) throw new Error(`Could not list your private data sets: ${reasonOf(error)}`)
    logger.warn({ reason: reasonOf(error) }, 'Private data set lookup failed')
    return undefined
  }
  // Two short ranged reads of the piece, verified against the root; the link names the provider
  // that served them, not every provider the sharer uses.
  for (const provider of providers) {
    try {
      const labels = await privateEnvelopeLabels(cid, (range, maxBytes) =>
        readRange(provider, target, authorizations, range, maxBytes)
      )
      return { labels, providers: [provider], target }
    } catch (error) {
      if (error instanceof NotEncryptedUploadError) throw error
      logger.debug(
        { provider, reason: error instanceof Error ? error.message : String(error) },
        'No ranged header read'
      )
    }
  }
  // Otherwise the whole piece, verified block by block: an upload over 1 GiB, a provider that
  // ignores Range, or none serving it (it may be public).
  const dir = await mkdtemp(join(tmpdir(), 'filecoin-pin-share-'))
  try {
    const carPath = join(dir, 'piece.car')
    let served: string
    try {
      ;({ provider: served } = await fetchVerifiedCar(
        cid,
        [{ name: 'Data set', find: async () => providers }],
        carPath,
        {
          logger,
          download: { cid: target, authorizations },
        }
      ))
    } catch (error) {
      // Not among the private uploads: it may still be public. --piece names a private upload only.
      if (piece != null || !(error instanceof NoProviderError || error instanceof FetchFailedError)) throw error
      logger.debug({ reason: error.message }, 'Not served from a private data set')
      return undefined
    }
    // The link names only the provider that served it, not every provider the sharer uses.
    return { labels: await envelopeLabelsFromCar(carPath, cid), providers: [served], target }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

/**
 * One `Range` of the piece at `<provider>/download/<cid>`, presenting each held Grant in turn: a 206
 * of at most `maxBytes`, counted as they arrive, whose `Content-Range` (when sent) spans the body.
 */
export async function readRange(
  provider: string,
  cid: string,
  authorizations: Authorizations,
  range: string,
  maxBytes: number
): Promise<Uint8Array> {
  const signal = AbortSignal.timeout(RESPONSE_TIMEOUT_MS)
  const response = await gatedDownload(fetch, provider, cid, authorizations, signal, range)
  if (response.status !== 206 || response.body == null) {
    await response.body?.cancel().catch(() => undefined)
    throw new Error(`HTTP ${response.status}`)
  }
  const contentRange = response.headers.get('content-range')
  const span = contentRange == null ? undefined : /^bytes (\d+)-(\d+)\/(\d+|\*)$/.exec(contentRange)
  const spanBytes = span == null ? undefined : Number(span[2]) - Number(span[1]) + 1
  if (contentRange != null && (spanBytes == null || spanBytes < 1 || spanBytes > maxBytes)) {
    await response.body.cancel().catch(() => undefined)
    throw new Error(`a range of ${contentRange}, more than the ${maxBytes} bytes asked for`)
  }
  const chunks: Uint8Array[] = []
  let received = 0
  // Leaving the loop early cancels the body.
  for await (const chunk of response.body) {
    received += chunk.length
    if (received > maxBytes) throw new Error(`more than the ${maxBytes} bytes asked for`)
    chunks.push(chunk)
  }
  if (spanBytes != null && received !== spanBytes) throw new Error(`${received} bytes for a range of ${contentRange}`)
  return new Uint8Array(Buffer.concat(chunks))
}

/** The envelope header's labels, read from providers found through IPNI and the sharer's IPFS-indexed data sets. */
async function findEnvelopeLabels(
  cid: CID,
  rootLookup: IpniLookup,
  logger: Logger,
  synapse: ReadOnlySynapse
): Promise<PieceMetadata> {
  // A failed lookup only narrows the list; readEnvelopeLabels says if nothing is left.
  const [ipni, own] = await Promise.all([
    publicIpniUrls(rootLookup).catch((error: unknown) => {
      logger.warn({ error }, 'IPNI lookup failed')
      return []
    }),
    synapse()
      .then((client) => ownProviderUrls(client, logger))
      .catch((error: unknown) => {
        logger.warn({ error }, 'Data set provider lookup failed')
        return []
      }),
  ])
  return readEnvelopeLabels(cid, [...new Set([...ipni, ...own])])
}

/** The owner wallet, else the session key with its group key Grant. */
export async function shareSender(auth: SynapseSetupConfig, chainId: number): Promise<ShareSender> {
  if ('privateKey' in auth && auth.privateKey != null) return { owner: privateKeyToAccount(auth.privateKey) }
  if ('sessionKey' in auth && auth.sessionKey != null) {
    const session = { sessionKey: auth.sessionKey, walletAddress: auth.walletAddress }
    return { grants: await loadGroupKeyGrants(session, chainId), sessionKey: auth.sessionKey }
  }
  throw new Error(SHARE_NEEDS_CREDENTIALS)
}

/** The closing reminder: how the link and its secret should travel. */
export const shareReminder = (mode: ShareMode): string =>
  mode === 'open'
    ? 'Anyone with the link can read this upload: send it only where that is acceptable'
    : 'Send the link and the Access key by different channels'

/**
 * Why `add --no-ipfs` refuses `--get-share-link*`: nothing finds its blocks by root CID. A private
 * upload can still be shared afterwards by its piece, which `get-share-link --piece` looks up.
 */
export const noIpfsShare = (isPrivate: boolean): string =>
  isPrivate
    ? "--get-share-link can't be used with --no-ipfs: share this private upload by its piece CID after upload, with `filecoin-pin get-share-link <root-cid> --piece <piece-cid>`"
    : 'Content added with --no-ipfs cannot be shared: a Share link fetches it by its IPFS root CID'

/** The link and its secret as plain lines, after the summary, so they copy cleanly. */
export function printShare(share: CreatedShare, isPrivate: boolean): void {
  console.log(`Share link:\n${share.link}`)
  if (share.accessKey != null) console.log(`\nAccess key:\n${share.accessKey}`)
  // The web viewer does not open private links yet.
  if (isPrivate) {
    const accessKey = share.accessKey == null ? '' : ' --access-key <access-key>'
    console.log(`\nThe recipient opens it with: filecoin-pin get --share <link>${accessKey}`)
  }
}

export async function runGetShareLink(cidArg: string, options: GetShareLinkOptions): Promise<void> {
  intro(pc.bold('Filecoin Pin Share Link'))
  const spinner = createSpinner()
  try {
    let cid: CID
    try {
      cid = CID.parse(cidArg)
    } catch {
      throw new Error(`Not an IPFS root CID: ${cidArg}`)
    }
    const mode: ShareMode = options.restricted === true ? 'restricted' : 'open'
    const { piece } = options
    if (piece != null) {
      try {
        CID.parse(piece)
      } catch {
        throw new Error(`Not a piece CID: ${piece}`)
      }
    }
    const auth = parseCLIAuth(options)
    const address = addressOf(auth)
    // Only the owner wallet or a session key can sign a share: refuse view-only credentials before any RPC.
    const canShare =
      ('privateKey' in auth && auth.privateKey != null) || ('sessionKey' in auth && auth.sessionKey != null)
    if (address == null || !canShare) throw new Error(SHARE_NEEDS_CREDENTIALS)
    const logger = getCLILogger()

    spinner.start('Reading the envelope header...')
    // One read-only client for the whole run, made when first needed.
    let client: ReturnType<typeof readOnlySynapse> | undefined
    const synapse: ReadOnlySynapse = () => {
      client ??= readOnlySynapse(auth, address, logger)
      return client
    }
    // `--rpc-url` leaves the network to be probed.
    const chainId =
      auth.chain?.id ??
      (
        await synapse().catch((error: unknown) => {
          throw new Error(`Could not reach the network: ${reasonOf(error)}`)
        })
      ).chain.id
    // One cid.contact answer for the root, shared by the private lookup and the public fallback.
    const rootLookup = ipniLookup(cid)
    const found = (await findPrivateUpload(cid, rootLookup, piece, auth, address, chainId, logger, synapse)) ?? {
      labels: await findEnvelopeLabels(cid, rootLookup, logger, synapse),
      providers: undefined,
      target: undefined,
    }
    spinner.message('Creating the share...')
    const share = await createShare({
      // Opened only now: createShare zeroes the Grants' keys however it ends, and nothing in between can throw.
      sender: await shareSender(auth, chainId),
      rootCid: cid,
      labels: found.labels,
      mode,
      ...(options.viewer != null && { viewer: options.viewer }),
      ...(found.target != null &&
        found.providers != null && { private: { cid: found.target, providers: found.providers, chainId } }),
    })
    spinner.stop(`${pc.green('✓')} Share link created`)

    outro(shareReminder(mode))
    printShare(share, found.target != null)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    spinner.stop(`${pc.red('✗')} ${message}`)
    cancel('Share link not created')
    throw new CliFatal(message)
  }
}
