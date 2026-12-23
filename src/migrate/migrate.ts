/**
 * CLI-facing migrate runner: option normalization, Synapse initialization,
 * payment validation, staging-budget setup, and the state DB lifecycle
 * around `runMigrate`.
 */

import { createHash, createHmac } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { deriveGroupKey, type TypedDataSigner } from '@filoz/keysmith'
import { AddPiecesPermission, CreateDataSetPermission } from '@filoz/synapse-core/session-key'
import type { Synapse } from '@filoz/synapse-sdk'
import { CID } from 'multiformats/cid'
import pc from 'picocolors'
import pino, { type Logger } from 'pino'
import { type Address, concat, type Hex, keccak256, slice, toHex } from 'viem'
import { CliFatal, isCliFatal } from '../common/cli-errors.js'
import { assertUploadFunds, rerunHint } from '../common/funds-preflight.js'
import {
  GRANT_LOGIN_COMMAND,
  OWNER_WALLET_REQUIRED,
  type OwnerGroupKey,
  ownerGroupKey,
  ownerSigner,
  READ_KEY,
  READ_RESTRICTED,
} from '../common/group-key.js'
import { sessionGroupKey } from '../common/group-key-grant.js'
import { assertExplicitDataSets, uploadExcludedKeys, validatePaymentSetup } from '../common/upload-flow.js'
import { getDataDirectory } from '../config.js'
import { DEFAULT_COPIES, IPFS_INDEXED_METADATA } from '../core/synapse/constants.js'
import {
  APPLICATION_SOURCE,
  getClientAddress,
  initializeSynapse,
  isSessionKeyConfig,
  isSessionKeyMode,
} from '../core/synapse/index.js'
import { getNetworkSlug } from '../core/upload/index.js'
import { name as packageName, version as packageVersion } from '../core/utils/version.js'
import { privateUploadsByDefault } from '../login/settings-file.js'
import { parseCLIAuth, parseContextSelectionOptions } from '../utils/cli-auth.js'
import {
  cancel,
  createSpinner,
  formatFileSize,
  intro,
  outro,
  parsePositiveInt,
  parseSize,
} from '../utils/cli-helpers.js'
import { log as cliLog } from '../utils/cli-logger.js'
import { chainSupportsFilbeam, printEgressNotice } from '../utils/cli-options-egress.js'
import { MigrationDB } from './db.js'
import { wrapContext } from './direct-upload.js'
import { DEFAULT_ASSUMED_WINDOW_MS } from './gc-window.js'
import { adcFetch, type GcsFetch, gcsHasObjects, gcsSource, listGcsObjects, parseGcsUrl } from './gcs.js'
import { DEFAULT_PACK_TARGET_BYTES, MAX_UPLOAD_BYTES, MIN_UPLOAD_BYTES, sealedBinBuilder } from './pack-cars.js'
import { type MigrateSummary, runMigrate } from './run-migrate.js'
import { storeManifest } from './store-manifest.js'
import { parseCidList } from './util.js'

/**
 * Data-set metadata for migrate runs. Exact key-count matching makes migrate
 * data sets disjoint from add/import data sets by default (intended);
 * `--data-set-id` targets an existing set regardless of its metadata.
 */
export const MIGRATE_DATA_SET_METADATA = {
  ...IPFS_INDEXED_METADATA,
  source: APPLICATION_SOURCE,
  migrate: 'true',
} as const

/** Fraction of the staging filesystem's free space the budget may claim. */

/** Migrate options after CLI-flag normalization and validation. */
export interface NormalizedMigrateOptions {
  packTargetBytes: number
  concurrency: number
  assumedWindowMs: number
  copies: number
  gateways: string[]
  withCDN: boolean
  /** Explicit staging cap; null means derive from free disk space. */
  maxStagedBytes: number | null
  /** `--encrypt`: each object is uploaded as its `add --encrypt` envelope. */
  encrypt: boolean
  /** `--private`: each pack is sealed again as one envelope and stored on private data sets. */
  private: boolean
}

/**
 * Validate and normalize the migrate-specific Commander options. Pure, so
 * the flag defaults (egress none, gateway list, pack target) are
 * unit-testable without a network.
 */
export function normalizeMigrateOptions(options: Record<string, unknown>, gcs = false): NormalizedMigrateOptions {
  const packTargetBytes = Number(parseSize(String(options.packTargetSize ?? DEFAULT_PACK_TARGET_BYTES.toString())))
  if (packTargetBytes > MAX_UPLOAD_BYTES) {
    throw new Error(`--pack-target-size ${packTargetBytes} exceeds the per-piece upload cap ${MAX_UPLOAD_BYTES}`)
  }
  if (packTargetBytes < MIN_UPLOAD_BYTES) {
    throw new Error(`--pack-target-size ${packTargetBytes} is under the per-piece upload minimum ${MIN_UPLOAD_BYTES}`)
  }
  const concurrency = parsePositiveInt(String(options.concurrency ?? '8'), '--concurrency')
  const assumedWindowMinutes =
    options.assumedWindowMinutes == null
      ? DEFAULT_ASSUMED_WINDOW_MS / 60_000
      : parsePositiveInt(String(options.assumedWindowMinutes), '--assumed-window-minutes')
  const copies = options.copies == null ? DEFAULT_COPIES : parsePositiveInt(String(options.copies), '--copies')
  const gateways = Array.isArray(options.gateway) ? (options.gateway as string[]) : []
  if (gcs && gateways.length > 0) {
    throw new Error('--gateway does not apply to a gs:// source')
  }
  if (!gcs && gateways.length === 0) {
    throw new Error('--gateway is required: the trustless gateway that serves these CIDs (repeatable, tried in order)')
  }
  for (const gateway of gateways) {
    const protocol = URL.canParse(gateway) ? new URL(gateway).protocol : ''
    if (protocol !== 'http:' && protocol !== 'https:') {
      throw new Error(`--gateway ${gateway} is not an http(s) URL`)
    }
  }
  // Bulk archival should not pay CDN lockup by default; `--egress-provider
  // beam` opts in. Only the explicit flag can set this: the migrate command
  // registers its option without env binding, so an EGRESS_PROVIDER exported
  // for add/import cannot flip a bulk run to beam.
  const egressProvider = (options.egressProvider as string | undefined) ?? 'none'
  const maxStagedBytes = options.maxStagedBytes == null ? null : Number(parseSize(String(options.maxStagedBytes)))
  if (maxStagedBytes != null && maxStagedBytes < 3 * packTargetBytes) {
    throw new Error(
      `--max-staged-bytes ${maxStagedBytes} is under 3x the pack target (${3 * packTargetBytes} bytes); ` +
        `raise it or lower --pack-target-size`
    )
  }
  const isPrivate = options.private === true
  if (isPrivate && options.public === true) throw new Error('--private and --public are mutually exclusive')
  const encrypt = options.encrypt === true || isPrivate
  if (encrypt && !gcs) {
    throw new Error(
      `${isPrivate ? '--private' : '--encrypt'} applies only to a gs:// source: content in a CID list is already public on IPFS`
    )
  }
  if (isPrivate && egressProvider === 'beam') {
    throw new Error("--private can't be used with --egress-provider beam: FilBeam serves pieces publicly")
  }
  if (isPrivate && copies !== 1) {
    throw new Error('--private stores one copy for now: pass --copies 1')
  }
  return {
    packTargetBytes,
    concurrency,
    assumedWindowMs: assumedWindowMinutes * 60_000,
    copies,
    gateways,
    withCDN: egressProvider === 'beam',
    maxStagedBytes,
    encrypt,
    private: isPrivate,
  }
}

/** Keysmith id of the key that keys source ids. Must stay off chain and out of Grants, or source ids could be linked back to bucket names. */
const sourceIdKeyId = (owner: Address): Hex =>
  slice(keccak256(concat([toHex('filecoin/migrate-source-id'), owner])), 0, 16)

/** backup has no --group: with Grants for several groups, it needs the whole group key's. */
const MIGRATE_WHOLE_GROUP_KEY_GRANT = `backup needs one for the whole group key, run \`${GRANT_LOGIN_COMMAND}\``

export const MIGRATE_PRIVATE_BY_DEFAULT =
  'Uploads are private by default, use --private --copies 1 for gs:// or pass --public to allow public uploads'

/**
 * A gs:// source's group key id: `hmac-sha256(idKey, "foc/migrate/source/v1" ‖ source)[0:16]`, with the
 * source named as the database scope names it (`gs://bucket/prefix`). `idKey` is the owner's keysmith
 * key under a fixed id: the HMAC's secret key keeps `foc/gkid` unlinkable to a bucket name.
 */
export async function sourceGroupKeyId(signer: TypedDataSigner, owner: Address, source: string): Promise<Hex> {
  const { groupKey: idKey } = await deriveGroupKey(
    signer,
    { owner, groupKeyId: sourceIdKeyId(owner) },
    { verifySigner: false }
  )
  try {
    const gcs = parseGcsUrl(source)
    const url = gcs == null ? source : gcsSourceKey(gcs)
    return toHex(createHmac('sha256', idKey).update(`foc/migrate/source/v1${url}`).digest().subarray(0, 16))
  } finally {
    idKey.fill(0)
  }
}

/** The source's group key (see {@link sourceGroupKeyId}), derived by the owner wallet as `add --encrypt` derives one. */
export async function migrateGroupKey(synapse: Synapse, source: string, logger?: Logger): Promise<OwnerGroupKey> {
  const signer = ownerSigner(synapse)
  if (signer == null) throw new Error(OWNER_WALLET_REQUIRED)
  return ownerGroupKey(synapse, signer, logger, undefined, await sourceGroupKeyId(signer, signer.address, source))
}

/** `add`'s check: explicit data sets must be IPFS-indexed, and in this group key or, without one, plain. */
export async function assertMigrateDataSets(
  synapse: Synapse,
  dataSetIds: bigint[],
  groupKey: OwnerGroupKey | undefined,
  logger: Logger,
  isPrivate = false
): Promise<void> {
  await assertExplicitDataSets(
    synapse,
    dataSetIds,
    { ...groupKey?.dataSetMetadata, ...(isPrivate && { [READ_KEY]: READ_RESTRICTED }), ...IPFS_INDEXED_METADATA },
    uploadExcludedKeys({ encrypted: groupKey != null, restricted: isPrivate, ipfsIndexing: true }),
    logger
  )
}

type GcsScope = { bucket: string; prefix: string }

const gcsSourceKey = (gcs: GcsScope): string => `gs://${gcs.bucket}/${gcs.prefix}`

export function migrateDbPath(dataDir: string, dbFlag: string | undefined, gcs: boolean): string {
  return dbFlag ?? join(dataDir, 'migrate', gcs ? 'migrate-gcs.db' : 'migrate.db')
}

/**
 * Resolve the migrate state paths under the platform data directory:
 * `<dataDir>/migrate/migrate.db` (unless `--db` overrides it), and per
 * network and owner, `<dataDir>/migrate/<network>/<owner>/members` for
 * verified member CARs and `.../cars` for assembled pieces. The DB scopes
 * rows by network and owner; the directories follow, or a run for one wallet
 * would sweep away files another wallet's run is still using. A gs:// source
 * gets its own `migrate-gcs.db`, and rows and staging dirs per bucket and prefix.
 */
export function resolveMigratePaths(
  dataDir: string,
  scope: { network: string; owner: string },
  dbFlag?: string,
  gcs?: GcsScope | null
): { migrateDir: string; dbPath: string; dbScope: string; stagingDir: string; memberDir: string; carStore: string } {
  const migrateDir = join(dataDir, 'migrate')
  const owner = scope.owner.toLowerCase()
  const source = gcs == null ? null : gcsSourceKey(gcs)
  const sourceDir = source == null ? '' : join('gcs', createHash('sha256').update(source).digest('hex').slice(0, 16))
  const stagingDir = join(migrateDir, scope.network, owner, sourceDir)
  return {
    migrateDir,
    dbPath: migrateDbPath(dataDir, dbFlag, gcs != null),
    dbScope: source == null ? `${scope.network}:${owner}` : `${scope.network}:${owner}:${source}`,
    stagingDir,
    memberDir: join(stagingDir, 'members'),
    carStore: join(stagingDir, 'cars'),
  }
}

/**
 * Take `stagingDir` for this run and return the release. A second run's startup sweep would delete
 * this run's in-flight files, so it is refused. SQLite holds the lock, so it ends with the process.
 */
export function lockStaging(stagingDir: string): () => void {
  mkdirSync(stagingDir, { recursive: true })
  const lock = new DatabaseSync(join(stagingDir, 'run.lock'))
  try {
    lock.exec('BEGIN EXCLUSIVE')
  } catch (err) {
    lock.close()
    if ((err as { errcode?: number }).errcode !== 5) throw err // 5 = SQLITE_BUSY
    throw new Error(`another backup is using ${stagingDir}; wait for it to finish, then re-run`)
  }
  return () => lock.close()
}

/**
 * List the bucket into the DB page by page, resuming an interrupted listing, and reconcile once it
 * completes. Fails only when nothing is left to resume. Returns how many objects are registered.
 */
export async function registerListing(
  db: MigrationDB,
  sourceArg: string,
  gcs: GcsScope,
  fetchFn: GcsFetch,
  groupKeyId?: string,
  isPrivate = false
): Promise<number> {
  // Up front: a resumed listing can come back empty, and `stage` holds every object to the recorded mode.
  db.recordSourceMode(groupKeyId, { private: isPrivate })
  const cursor = db.listingCursor()
  if (cursor != null) cliLog.line(`Resuming the interrupted listing of ${sourceArg} at ${cursor}`)
  for await (const page of listGcsObjects(gcs, fetchFn, cursor)) db.addSources(page, groupKeyId)
  const registered = db.finishListing()
  if (registered === 0) throw new Error(`no objects found under ${sourceArg}`)
  return registered
}

/**
 * Deduplicate a CID list by parsed bytes: CIDv0 and CIDv1 encodings of the
 * same content are one migration item, and letting both through would stage
 * the same bytes twice and collide inside a packed piece.
 */
export function dedupeCids(cids: string[]): { unique: string[]; duplicates: string[] } {
  const seen = new Set<string>()
  const unique: string[] = []
  const duplicates: string[] = []
  for (const cid of cids) {
    let key: string
    try {
      key = CID.parse(cid).toV1().toString()
    } catch {
      // Not parseable as a CID; keep it so the download stage reports it
      // as a per-CID failure instead of silently dropping the line.
      key = cid
    }
    if (seen.has(key)) {
      duplicates.push(cid)
      continue
    }
    seen.add(key)
    unique.push(cid)
  }
  return { unique, duplicates }
}

/** Read and dedupe a CID list file. */
async function readCids(cidListFile: string): Promise<string[]> {
  const { unique, duplicates } = dedupeCids(parseCidList(await readFile(cidListFile, 'utf8')))
  if (unique.length === 0) {
    throw new Error(`no CIDs found in ${cidListFile} (one CID per line; # comments and blank lines are ignored)`)
  }
  if (duplicates.length > 0) {
    cliLog.message(`ignoring ${duplicates.length} duplicate CID(s) in ${cidListFile}: ${duplicates.join(', ')}`)
  }
  return unique
}

/**
 * Normalize Commander options and run the migrate flow.
 *
 * Commander wiring calls this so option validation errors are displayed by
 * the command UI layer and command files only own exit-code handling.
 */
export async function runMigrateFromCli(sourceArg: string, options: Record<string, unknown>): Promise<MigrateSummary> {
  intro(pc.bold('Filecoin Pin Backup'))
  const spinner = createSpinner()

  const logger = pino({ level: process.env.LOG_LEVEL || 'silent' })
  let groupKey: OwnerGroupKey | undefined

  try {
    const gcs = parseGcsUrl(sourceArg)
    const normalized = normalizeMigrateOptions(options, gcs != null)
    const { packTargetBytes, concurrency, assumedWindowMs, copies, gateways, withCDN, maxStagedBytes } = normalized

    const contextSelection = parseContextSelectionOptions(options)

    // Encryption alone still uploads public ciphertext.
    if (!normalized.private && options.public !== true && privateUploadsByDefault())
      throw new Error(MIGRATE_PRIVATE_BY_DEFAULT)

    const config = parseCLIAuth(options)

    // Read the source before any Synapse work so a bad path or missing credentials fail fast.
    let cids: string[] = []
    let gcsFetch: GcsFetch | null = null
    if (gcs == null) {
      cids = await readCids(sourceArg)
    } else {
      gcsFetch = await adcFetch()
      const dbPath = migrateDbPath(getDataDirectory(), options.db as string | undefined, true)
      if (!(await gcsHasObjects(gcs, gcsFetch)) && !MigrationDB.hasSourceState(dbPath, gcsSourceKey(gcs))) {
        throw new Error(`no objects found under ${sourceArg}`)
      }
    }

    spinner.start('Initializing Synapse SDK...')
    config.dataSetMetadata = { ...MIGRATE_DATA_SET_METADATA }
    if (withCDN) config.withCDN = true
    // Same permissions as add/import: migrate creates data sets and adds pieces.
    config.requiredPermissions = [CreateDataSetPermission, AddPiecesPermission]
    const synapse = await initializeSynapse(config, logger)
    const networkSlug = getNetworkSlug(synapse.chain)
    spinner.stop(`${pc.green('✓')} Connected to ${pc.bold(synapse.chain.name)}`)

    if (withCDN && chainSupportsFilbeam(synapse)) {
      printEgressNotice('beam')
    }

    // Settled before any data set is chosen: encrypted objects land in data sets tagged with it.
    if (normalized.encrypt) {
      spinner.start('Deriving the encryption key...')
      groupKey = isSessionKeyConfig(config)
        ? await sessionGroupKey(synapse, config.sessionKey, undefined, logger, MIGRATE_WHOLE_GROUP_KEY_GRANT)
        : await migrateGroupKey(synapse, sourceArg, logger)
      spinner.stop(`${pc.green('✓')} Encryption key derived`)
    }
    if (contextSelection.dataSetIds != null) {
      await assertMigrateDataSets(synapse, contextSelection.dataSetIds, groupKey, logger, normalized.private)
    }
    const dataSetMetadata = {
      ...MIGRATE_DATA_SET_METADATA,
      ...groupKey?.dataSetMetadata,
      ...(normalized.private && { [READ_KEY]: READ_RESTRICTED }),
    }

    // The total upload size is unknown until CIDs download, so the check
    // here is "can the account pay for one packed piece"; per-batch capacity
    // failures come out of the commit path with the payments hints. (A zero
    // size is rejected by the SDK's lockup math, so it cannot be the probe.)
    const checkFunds = async (bytes: number): Promise<void> => {
      if (!isSessionKeyMode(synapse)) {
        spinner.start('Checking payment setup...')
        // This check prices one copy, so price each copy's bytes.
        await validatePaymentSetup(synapse, bytes * copies, spinner)
        return
      }
      // A session key cannot deposit, so check the account can pay before
      // any download happens and point at the console when it cannot.
      spinner.start('Checking the account can pay for this backup...')
      await assertUploadFunds(
        synapse,
        bytes,
        {
          copies,
          ...(contextSelection.providerIds && { providerIds: contextSelection.providerIds }),
          ...(contextSelection.dataSetIds && { dataSetIds: contextSelection.dataSetIds }),
          ...(contextSelection.dataSetIds == null && { metadata: dataSetMetadata }),
          withCDN,
        },
        rerunHint(),
        spinner
      )
      spinner.stop(`${pc.green('✓')} Account can pay for this backup`)
    }
    // Before the listing, so an empty account fails fast; the listed total is checked below.
    await checkFunds(packTargetBytes)

    // State is scoped per network AND owner, rows and staging files alike:
    // two wallets on one machine must not resume or sweep each other's work.
    const owner = getClientAddress(synapse).toLowerCase()
    const { dbPath, dbScope, stagingDir, memberDir, carStore } = resolveMigratePaths(
      getDataDirectory(),
      { network: networkSlug, owner },
      options.db as string | undefined,
      gcs
    )
    const unlock = lockStaging(stagingDir)
    await mkdir(memberDir, { recursive: true })
    await mkdir(carStore, { recursive: true })
    const db = new MigrationDB(dbPath, dbScope)
    try {
      db.addCids(cids)
      const groupKeyId = groupKey?.target.ref.groupKeyId
      const listedAt = new Date()
      const objects =
        gcs != null && gcsFetch != null
          ? await registerListing(db, sourceArg, gcs, gcsFetch, groupKeyId, normalized.private)
          : 0
      cliLog.line(`Registered ${cids.length + objects} item(s) from ${sourceArg} (state: ${db.path})`)
      cliLog.flush()
      const pendingBytes = db.uncommittedSourceBytes(MAX_UPLOAD_BYTES)
      if (pendingBytes > 0) {
        cliLog.line(`${formatFileSize(pendingBytes)} to back up`)
        cliLog.flush()
      }
      if (pendingBytes > packTargetBytes) await checkFunds(pendingBytes)

      const summary = await runMigrate(db, {
        synapse,
        gateways,
        memberDir,
        carStore,
        packTargetBytes,
        concurrency,
        stagingDir,
        maxStagedBytes,
        copies,
        providerIds: contextSelection.providerIds,
        dataSetIds: contextSelection.dataSetIds,
        assumedWindowMs,
        dataSetMetadata: contextSelection.dataSetIds == null ? dataSetMetadata : undefined,
        withCDN,
        source: gcsFetch == null ? undefined : gcsSource(db, gcsFetch, groupKey?.target),
        ...(normalized.private && groupKey != null && { buildBin: sealedBinBuilder(groupKey.target) }),
      })

      printSummary(summary)
      if (gcs != null && options.manifest !== false) {
        summary.manifestFailed = !(await storeRunManifest(db, synapse, summary, {
          source: gcsSourceKey(gcs),
          listedAt,
          encrypted: normalized.encrypt,
        }))
      }

      if (migrateIncomplete(summary)) {
        outro('Backup finished with CIDs not backed up; see the summary above')
      } else {
        outro('Backup completed successfully')
      }
      return summary
    } finally {
      db.close()
      unlock()
    }
  } catch (error) {
    if (isCliFatal(error)) {
      spinner.stop()
      logger.error({ event: 'migrate.failed', error }, 'Backup failed')
      throw error
    }
    const msg = providerDownHint(error instanceof Error ? error.message : 'Unknown error')
    spinner.stop(`${pc.red('✗')} Backup failed: ${msg}`)
    logger.error({ event: 'migrate.failed', error }, 'Backup failed')
    cancel('Backup failed')
    throw new CliFatal(msg, { cause: error instanceof Error ? error : undefined })
  } finally {
    groupKey?.target.key.fill(0)
  }
}

/**
 * Store the source's manifest and print how to restore from it. False when it could not be stored: the
 * objects are safe, but only this machine's state database can restore them until a re-run stores it.
 */
async function storeRunManifest(
  db: MigrationDB,
  synapse: Synapse,
  summary: MigrateSummary,
  { source, listedAt, encrypted }: { source: string; listedAt: Date; encrypted: boolean }
): Promise<boolean> {
  if (encrypted) {
    // Unsealed, it would publish every object name and checksum.
    cliLog.line(`No manifest is stored for an encrypted backup yet: keep ${db.path} to restore from`)
    cliLog.flush()
    return true
  }
  try {
    const manifest = await storeManifest(db, {
      source,
      owner: getClientAddress(synapse),
      chainId: synapse.chain.id,
      network: getNetworkSlug(synapse.chain),
      listedAt,
      writer: `${packageName}/${packageVersion}`,
      dataSetIds: summary.providers.flatMap(({ dataSetId }) => dataSetId ?? []),
      contextFor: async (dataSetId) =>
        wrapContext(await synapse.storage.createContext({ dataSetId: BigInt(dataSetId) })),
    })
    if (manifest != null) {
      cliLog.line(`Manifest: ${manifest.pieceCid}${manifest.stored ? '' : ' (nothing changed since it was stored)'}`)
      cliLog.line(
        `Restore on any machine with this wallet: filecoin-pin restore ${source} <output-dir> --manifest ${manifest.pieceCid}`
      )
      for (const reason of manifest.failed) {
        cliLog.line(pc.yellow(`One copy of the manifest was not stored (re-run to retry): ${reason}`))
      }
    }
    return manifest == null || manifest.failed.length === 0
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    cliLog.line(pc.yellow(`The manifest was not stored (re-run to retry): ${reason}`))
    return false
  } finally {
    cliLog.flush()
  }
}

/** Says how to pick providers when no default one is available. */
export function providerDownHint(msg: string): string {
  if (!msg.includes('No endorsed provider available')) return msg
  return `${msg}\nList providers with \`filecoin-pin provider list\`, then re-run with --provider-id <id> for each one to use.`
}

/**
 * Print the run summary in the same `log.line` block style the data-set
 * command uses. Problem CIDs are listed by name; everything else is counts.
 * The full record lives in migrate.db, and a `--json` output mode is a
 * possible follow-up for scripted consumption.
 */
function printSummary(summary: MigrateSummary): void {
  cliLog.line('')
  cliLog.line(pc.bold('Backup summary'))
  const p = summary.pieces
  cliLog.line(
    `CIDs: ${p.total} total, ${pc.green(String(p.succeeded))} downloaded, ${p.failed} failed, ` +
      `${p.pending} pending, ${p.oversized} oversized`
  )
  cliLog.line(`Stored: ${formatFileSize(summary.storedBytes)}`)
  for (const prov of summary.providers) {
    cliLog.line(
      `Provider ${prov.providerId} (${prov.role}${prov.dataSetId == null ? '' : `, data set ${prov.dataSetId}`}): ` +
        `${prov.committed} committed, ${prov.collected} collected, ${prov.failed} failed, ` +
        `${prov.addUnconfirmed} unconfirmed`
    )
  }
  for (const f of summary.failures) {
    cliLog.line(pc.yellow(`Failed (re-run to retry): ${f.cid}: ${f.error}`))
  }
  if (summary.overCap.length > 0) {
    cliLog.line(pc.yellow(`Over the per-piece cap (cannot migrate on this path): ${summary.overCap.join(', ')}`))
  }
  if (summary.unpacked.length > 0) {
    cliLog.line(pc.yellow(`Downloaded but not yet packed (re-run to retry): ${summary.unpacked.join(', ')}`))
  }
  if (summary.unstored.length > 0) {
    cliLog.line(pc.yellow(`Packed but not stored on the primary (re-run to retry): ${summary.unstored.join(', ')}`))
  }
  cliLog.flush()
}

/** Whether a completed migrate run left anything unmigrated (exit-code input). */
export function migrateIncomplete(summary: MigrateSummary): boolean {
  return (
    summary.pieces.failed > 0 ||
    summary.pieces.pending > 0 ||
    summary.pieces.oversized > 0 ||
    summary.overCap.length > 0 ||
    summary.unpacked.length > 0 ||
    summary.unstored.length > 0 ||
    summary.manifestFailed === true ||
    summary.providers.some((p) => p.failed > 0 || p.collected > 0 || p.addUnconfirmed > 0)
  )
}
