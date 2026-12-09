/**
 * CLI-facing migrate runner: option normalization, Synapse initialization,
 * payment validation, staging-budget setup, and the state DB lifecycle
 * around `runMigrate`.
 */

import { createHash } from 'node:crypto'
import { mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { AddPiecesPermission, CreateDataSetPermission } from '@filoz/synapse-core/session-key'
import type { Synapse } from '@filoz/synapse-sdk'
import { CID } from 'multiformats/cid'
import pc from 'picocolors'
import pino, { type Logger } from 'pino'
import { type Hex, sha256, slice, toHex } from 'viem'
import { CliFatal, isCliFatal } from '../common/cli-errors.js'
import { assertUploadFunds, rerunHint } from '../common/funds-preflight.js'
import { type OwnerGroupKey, ownerGroupKey, ownerSigner } from '../common/group-key.js'
import { grantGroupKey, loadGroupKeyGrants } from '../common/group-key-grant.js'
import { assertExplicitDataSets, uploadExcludedKeys, validatePaymentSetup } from '../common/upload-flow.js'
import { getDataDirectory } from '../config.js'
import { DEFAULT_COPIES, IPFS_INDEXED_METADATA } from '../core/synapse/constants.js'
import {
  APPLICATION_SOURCE,
  getClientAddress,
  initializeSynapse,
  isSessionKeyMode,
  type SynapseSetupConfig,
} from '../core/synapse/index.js'
import { getNetworkSlug } from '../core/upload/index.js'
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
import { DEFAULT_ASSUMED_WINDOW_MS } from './gc-window.js'
import { adcFetch, type GcsFetch, type GcsObject, gcsSource, listGcsObjects, parseGcsUrl } from './gcs.js'
import { DEFAULT_PACK_TARGET_BYTES, MAX_UPLOAD_BYTES, MIN_UPLOAD_BYTES } from './pack-cars.js'
import { type MigrateSummary, runMigrate } from './run-migrate.js'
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
  const encrypt = options.encrypt === true
  if (encrypt && !gcs) {
    throw new Error('--encrypt applies only to a gs:// source: content in a CID list is already public on IPFS')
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
  }
}

/** A gs:// source's group key id: `sha256(source URL)[0:16]`, with `gs://bucket/` read as `gs://bucket`. */
export function sourceGroupKeyId(source: string): Hex {
  return slice(sha256(toHex(source.replace(/^(gs:\/\/[^/]+)\/$/, '$1'))), 0, 16)
}

/**
 * The source's group key (see {@link sourceGroupKeyId}), derived as `add --encrypt` derives
 * one: by the owner wallet, else from a session key's Grant for that group key. Never plaintext.
 */
export async function migrateGroupKey(
  synapse: Synapse,
  config: SynapseSetupConfig,
  source: string,
  logger?: Logger
): Promise<OwnerGroupKey> {
  const groupKeyId = sourceGroupKeyId(source)
  const signer = ownerSigner(synapse)
  if (signer != null) return ownerGroupKey(synapse, signer, logger, undefined, groupKeyId)
  if ('sessionKey' in config && config.sessionKey != null) {
    const session = { sessionKey: config.sessionKey as Hex, walletAddress: getClientAddress(synapse) }
    // Every Grant loaded is for GROUP_KEY_ID, so the first names them all.
    const grants = await loadGroupKeyGrants(session, synapse.chain.id)
    const held = grants[0]?.groupKeyId
    if (held !== groupKeyId) {
      for (const g of grants) g.key.fill(0)
      throw new Error(
        `This session key's Grant is for group key ${held}, but ${source} encrypts under group key ${groupKeyId}; run with the owner wallet (set PRIVATE_KEY): login cannot yet issue a Grant for a source's group key.`
      )
    }
    if (grants.length > 1 && grants.every((g) => g.group != null)) {
      for (const g of grants) g.key.fill(0)
      throw new Error(
        `This session key holds Grants for several groups of group key ${groupKeyId} (${grants.map((g) => g.group).join(', ')}); migrate needs the owner wallet (set PRIVATE_KEY), a Grant for the whole group key, or exactly one group Grant.`
      )
    }
    return grantGroupKey(synapse, grants, undefined, logger)
  }
  throw new Error(
    "migrate --encrypt needs the owner wallet (set PRIVATE_KEY): login cannot yet issue a Grant for a source's group key."
  )
}

/** `add`'s check: explicit data sets must be IPFS-indexed, and in this group key or, without one, plain. */
export async function assertMigrateDataSets(
  synapse: Synapse,
  dataSetIds: bigint[],
  groupKey: OwnerGroupKey | undefined,
  logger: Logger
): Promise<void> {
  await assertExplicitDataSets(
    synapse,
    dataSetIds,
    { ...groupKey?.dataSetMetadata, ...IPFS_INDEXED_METADATA },
    uploadExcludedKeys({ encrypted: groupKey != null, ipfsIndexing: true }),
    logger
  )
}

type GcsScope = { bucket: string; prefix: string }

const gcsSourceKey = (gcs: GcsScope): string => `gs://${gcs.bucket}/${gcs.prefix}`

function migrateDbPath(dataDir: string, dbFlag: string | undefined, gcs: boolean): string {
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

/** Register a bucket listing. An empty one still reconciles, and fails only when nothing is left to resume. */
export function registerListing(db: MigrationDB, sourceArg: string, objects: GcsObject[], groupKeyId?: string): void {
  db.dropUnlistedSources(new Set(objects.map((o) => o.url)))
  db.addSources(objects, groupKeyId)
  if (db.sources().length === 0) throw new Error(`no objects found under ${sourceArg}`)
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
  intro(pc.bold('Filecoin Pin Migrate'))
  const spinner = createSpinner()

  const logger = pino({ level: process.env.LOG_LEVEL || 'silent' })
  let groupKey: OwnerGroupKey | undefined

  try {
    const gcs = parseGcsUrl(sourceArg)
    const normalized = normalizeMigrateOptions(options, gcs != null)
    const { packTargetBytes, concurrency, assumedWindowMs, copies, gateways, withCDN, maxStagedBytes } = normalized

    const contextSelection = parseContextSelectionOptions(options)

    // Read the source before any Synapse work so a bad path or missing credentials fail fast.
    let cids: string[] = []
    let objects: GcsObject[] = []
    let gcsFetch: GcsFetch | null = null
    if (gcs == null) {
      cids = await readCids(sourceArg)
    } else {
      gcsFetch = await adcFetch()
      objects = await listGcsObjects(gcs, gcsFetch)
      const dbPath = migrateDbPath(getDataDirectory(), options.db as string | undefined, true)
      if (objects.length === 0 && !MigrationDB.hasSourceState(dbPath, gcsSourceKey(gcs))) {
        throw new Error(`no objects found under ${sourceArg}`)
      }
    }

    spinner.start('Initializing Synapse SDK...')
    const config = parseCLIAuth(options)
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
      groupKey = await migrateGroupKey(synapse, config, sourceArg, logger)
      spinner.stop(`${pc.green('✓')} Encryption key derived`)
    }
    if (contextSelection.dataSetIds != null) {
      await assertMigrateDataSets(synapse, contextSelection.dataSetIds, groupKey, logger)
    }
    const dataSetMetadata = { ...MIGRATE_DATA_SET_METADATA, ...groupKey?.dataSetMetadata }

    // The total upload size is unknown until CIDs download, so the check
    // here is "can the account pay for one packed piece"; per-batch capacity
    // failures come out of the commit path with the payments hints. (A zero
    // size is rejected by the SDK's lockup math, so it cannot be the probe.)
    if (isSessionKeyMode(synapse)) {
      // A session key cannot deposit, so check the account can pay before
      // any download happens and point at the console when it cannot.
      spinner.start('Checking the account can pay for this migration...')
      await assertUploadFunds(
        synapse,
        packTargetBytes,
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
      spinner.stop(`${pc.green('✓')} Account can pay for this migration`)
    } else {
      spinner.start('Checking payment setup...')
      await validatePaymentSetup(synapse, packTargetBytes, spinner)
    }

    // State is scoped per network AND owner, rows and staging files alike:
    // two wallets on one machine must not resume or sweep each other's work.
    const owner = getClientAddress(synapse).toLowerCase()
    const { dbPath, dbScope, stagingDir, memberDir, carStore } = resolveMigratePaths(
      getDataDirectory(),
      { network: networkSlug, owner },
      options.db as string | undefined,
      gcs
    )
    await mkdir(memberDir, { recursive: true })
    await mkdir(carStore, { recursive: true })
    const db = new MigrationDB(dbPath, dbScope)
    try {
      db.addCids(cids)
      // Before anything changes: a refused mode switch must leave the rows as they were.
      db.assertSourceMode(groupKey?.target.ref.groupKeyId)
      if (gcs != null) registerListing(db, sourceArg, objects, groupKey?.target.ref.groupKeyId)
      cliLog.line(`Registered ${cids.length + objects.length} item(s) from ${sourceArg} (state: ${db.path})`)
      cliLog.flush()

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
      })

      printSummary(summary)

      if (migrateIncomplete(summary)) {
        outro('Migrate finished with unmigrated CIDs; see the summary above')
      } else {
        outro('Migrate completed successfully')
      }
      return summary
    } finally {
      db.close()
    }
  } catch (error) {
    if (isCliFatal(error)) {
      spinner.stop()
      logger.error({ event: 'migrate.failed', error }, 'Migrate failed')
      throw error
    }
    const msg = error instanceof Error ? error.message : 'Unknown error'
    spinner.stop(`${pc.red('✗')} Migrate failed: ${msg}`)
    logger.error({ event: 'migrate.failed', error }, 'Migrate failed')
    cancel('Migrate failed')
    throw new CliFatal(msg, { cause: error instanceof Error ? error : undefined })
  } finally {
    groupKey?.target.key.fill(0)
  }
}

/**
 * Print the run summary in the same `log.line` block style the data-set
 * command uses. Problem CIDs are listed by name; everything else is counts.
 * The full record lives in migrate.db, and a `--json` output mode is a
 * possible follow-up for scripted consumption.
 */
function printSummary(summary: MigrateSummary): void {
  cliLog.line('')
  cliLog.line(pc.bold('Migration summary'))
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
    summary.providers.some((p) => p.failed > 0 || p.collected > 0 || p.addUnconfirmed > 0)
  )
}
