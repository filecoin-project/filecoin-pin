import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CID } from 'multiformats/cid'
import { sha256 } from 'multiformats/hashes/sha2'
import { describe, expect, it } from 'vitest'
import { migrateCommand } from '../../commands/migrate.js'
import { MigrationDB } from '../../migrate/db.js'
import {
  dedupeCids,
  lockStaging,
  MIGRATE_DATA_SET_METADATA,
  normalizeMigrateOptions,
  providerDownHint,
  registerListing,
  resolveMigratePaths,
} from '../../migrate/migrate.js'
import { DEFAULT_PACK_TARGET_BYTES, MAX_UPLOAD_BYTES } from '../../migrate/pack-cars.js'

describe('normalizeMigrateOptions', () => {
  it('defaults: egress none, 1000MiB target, no explicit staging cap', () => {
    const normalized = normalizeMigrateOptions({ gateway: ['https://gw.example'] })
    // Egress defaults to none for migrate: bulk archival should not pay CDN
    // lockup by default (the add/import default is the inverse).
    expect(normalized.withCDN).toBe(false)
    expect(normalized.packTargetBytes).toBe(Number(DEFAULT_PACK_TARGET_BYTES))
    expect(normalized.gateways).toEqual(['https://gw.example'])
    expect(normalized.assumedWindowMs).toBe(60 * 60_000)
    expect(normalized.copies).toBe(2)
    expect(normalized.maxStagedBytes).toBeNull()
  })

  it('requires at least one --gateway', () => {
    expect(() => normalizeMigrateOptions({})).toThrow(/--gateway/)
  })

  it('needs no --gateway for a gs:// source, and refuses one', () => {
    expect(normalizeMigrateOptions({}, true).gateways).toEqual([])
    expect(() => normalizeMigrateOptions({ gateway: ['https://gw.example'] }, true)).toThrow(/--gateway/)
  })

  it('refuses --encrypt for a CID list: that content is already public on IPFS', () => {
    expect(() => normalizeMigrateOptions({ gateway: ['https://gw.example'], encrypt: true })).toThrow(
      /--encrypt applies only to a gs:\/\/ source/
    )
    expect(normalizeMigrateOptions({ encrypt: true }, true).encrypt).toBe(true)
  })

  it('takes --data-set-id with --encrypt, like add --encrypt', () => {
    expect(normalizeMigrateOptions({ encrypt: true, dataSetIds: ['7'] }, true).encrypt).toBe(true)
  })

  it('rejects a --gateway that is not an http(s) URL', () => {
    expect(() => normalizeMigrateOptions({ gateway: ['trustless-gateway.link'] })).toThrow(/--gateway/)
    expect(() => normalizeMigrateOptions({ gateway: ['localhost:8080'] })).toThrow(/--gateway/)
  })

  it('opts into FilBeam egress only with --egress-provider beam', () => {
    expect(normalizeMigrateOptions({ gateway: ['https://gw.example'], egressProvider: 'beam' }).withCDN).toBe(true)
    expect(normalizeMigrateOptions({ gateway: ['https://gw.example'], egressProvider: 'none' }).withCDN).toBe(false)
  })

  it('parses human-readable sizes for the pack target and staging cap', () => {
    const normalized = normalizeMigrateOptions({
      gateway: ['https://gw.example'],
      packTargetSize: '512MiB',
      maxStagedBytes: '8GiB',
    })
    expect(normalized.packTargetBytes).toBe(512 * 1024 * 1024)
    expect(normalized.maxStagedBytes).toBe(8 * 1024 * 1024 * 1024)
  })

  it('rejects a pack target above the per-piece upload cap', () => {
    expect(() =>
      normalizeMigrateOptions({ gateway: ['https://gw.example'], packTargetSize: String(MAX_UPLOAD_BYTES + 1) })
    ).toThrow(/exceeds the per-piece upload cap/)
  })

  it('rejects a staging cap under 3x the pack target', () => {
    expect(() =>
      normalizeMigrateOptions({ gateway: ['https://gw.example'], packTargetSize: '100MiB', maxStagedBytes: '250MiB' })
    ).toThrow(/under 3x the pack target/)
  })
})

describe('resolveMigratePaths', () => {
  const scope = { network: 'calibration', owner: '0xABC' }
  const bucketA = { bucket: 'county-a', prefix: '' }

  it('keeps one DB per data dir and stages files per network and owner', () => {
    const paths = resolveMigratePaths('/data/filecoin-pin', scope)
    expect(paths.dbPath).toBe(join('/data/filecoin-pin', 'migrate', 'migrate.db'))
    expect(paths.stagingDir).toBe(join('/data/filecoin-pin', 'migrate', 'calibration', '0xabc'))
    expect(paths.memberDir).toBe(join(paths.stagingDir, 'members'))
    expect(paths.carStore).toBe(join(paths.stagingDir, 'cars'))
  })

  it('gives two owners on one network disjoint staging dirs', () => {
    const a = resolveMigratePaths('/data', scope)
    const b = resolveMigratePaths('/data', { ...scope, owner: '0xDEF' })
    expect(a.dbPath).toBe(b.dbPath)
    expect(a.stagingDir).not.toBe(b.stagingDir)
  })

  it('gives a gs:// source its own default DB and staging dirs', () => {
    const cids = resolveMigratePaths('/data', scope)
    const gcs = resolveMigratePaths('/data', scope, undefined, bucketA)
    expect(gcs.dbPath).toBe(join('/data', 'migrate', 'migrate-gcs.db'))
    expect(gcs.memberDir.startsWith(cids.memberDir)).toBe(false)
    expect(gcs.carStore.startsWith(cids.carStore)).toBe(false)
    expect(resolveMigratePaths('/data', scope, '/elsewhere/x.db', bucketA).dbPath).toBe('/elsewhere/x.db')
  })

  it('scopes state and staging per bucket and prefix so one listing never ships another', () => {
    const a = resolveMigratePaths('/data', scope, undefined, bucketA)
    const b = resolveMigratePaths('/data', scope, undefined, { bucket: 'county-b', prefix: '' })
    const sub = resolveMigratePaths('/data', scope, undefined, { bucket: 'county-a', prefix: 'scans/' })
    expect(new Set([a.dbScope, b.dbScope, sub.dbScope]).size).toBe(3)
    expect(new Set([a.memberDir, b.memberDir, sub.memberDir]).size).toBe(3)
    expect(resolveMigratePaths('/data', scope).dbScope).toBe('calibration:0xabc')
  })

  it('lets --db override the database path but keeps the staging dirs', () => {
    const paths = resolveMigratePaths('/data/filecoin-pin', scope, '/elsewhere/migrate.db')
    expect(paths.dbPath).toBe('/elsewhere/migrate.db')
    expect(paths.carStore).toBe(join('/data/filecoin-pin', 'migrate', 'calibration', '0xabc', 'cars'))
  })
})

describe('dedupeCids', () => {
  it('collapses CIDv0 and CIDv1 encodings of the same content', async () => {
    const digest = await sha256.digest(new TextEncoder().encode('same dag'))
    const v0Cid = CID.createV0(digest)
    const v0 = v0Cid.toString()
    const v1 = v0Cid.toV1().toString()
    const { unique, duplicates } = dedupeCids([v0, v1])
    expect(unique).toEqual([v0])
    expect(duplicates).toEqual([v1])
  })

  it('keeps unparseable lines so the download stage reports them', () => {
    const { unique, duplicates } = dedupeCids(['not-a-cid', 'not-a-cid'])
    expect(unique).toEqual(['not-a-cid'])
    expect(duplicates).toEqual(['not-a-cid'])
  })
})

describe('MIGRATE_DATA_SET_METADATA', () => {
  it('carries the exact keys that keep migrate data sets disjoint from add/import', () => {
    expect(MIGRATE_DATA_SET_METADATA).toEqual({
      withIPFSIndexing: '',
      source: 'filecoin-pin',
      migrate: 'true',
    })
  })
})

describe('migrateCommand', () => {
  it('is named backup and answers to migrate', () => {
    expect(migrateCommand.name()).toBe('backup')
    expect(migrateCommand.aliases()).toContain('migrate')
  })
})

describe('registerListing', () => {
  const member = {
    pieceCid: 'bafkzcibpiece',
    rawSize: 100,
    gateway: 'gcs',
    url: 'gs://b/a.pdf',
    memberCarPath: '/m/a.car',
    memberSha256: 'sha',
    cid: 'bafkreia',
  }

  const gcs = { bucket: 'b', prefix: '' }
  /** A fake listing API over `names`, two per page; `failAfter` requests it answers 403. */
  function fakeListing(names: string[], failAfter = Infinity) {
    const requests: string[] = []
    const fetchFn = async (url: string) => {
      const params = new URL(url).searchParams
      requests.push(params.get('startOffset') ?? '')
      if (requests.length > failAfter) return new Response('{}', { status: 403 })
      const matching = names.filter((n) => n >= (params.get('startOffset') ?? ''))
      const start = Number(params.get('pageToken') ?? 0)
      return Response.json({
        items: matching.slice(start, start + 2).map((name) => ({ name, size: '10', generation: '1' })),
        ...(start + 2 < matching.length && { nextPageToken: String(start + 2) }),
      })
    }
    return { fetchFn, requests }
  }
  const urls = (db: MigrationDB) => db.sources().map((s) => s.url)

  it('fails an empty listing when the scope holds nothing to resume', async () => {
    const db = new MigrationDB(':memory:', 'test:0xabc:gs://b/')
    await expect(registerListing(db, 'gs://b/', gcs, fakeListing([]).fetchFn)).rejects.toThrow(
      /no objects found under gs:\/\/b\//
    )
    db.close()
  })

  it('reconciles an empty listing and keeps staged work resumable', async () => {
    const db = new MigrationDB(':memory:', 'test:0xabc:gs://b/')
    await registerListing(db, 'gs://b/', gcs, fakeListing(['a.pdf', 'never.pdf']).fetchFn)
    db.recordSourceSuccess('gs://b/a.pdf', member)
    // Both objects are deleted after an interrupted run.
    await registerListing(db, 'gs://b/', gcs, fakeListing([]).fetchFn)
    expect(urls(db)).toEqual(['gs://b/a.pdf'])
    expect(db.donePiecesFreeForPacking().map((p) => p.cid)).toEqual(['bafkreia'])
    db.close()
  })

  it('resumes an interrupted listing after the last stored object and drops nothing until it completes', async () => {
    const db = new MigrationDB(':memory:', 'test:0xabc:gs://b/')
    await registerListing(db, 'gs://b/', gcs, fakeListing(['a', 'b', 'c', 'd', 'old']).fetchFn)
    // `old` is deleted and `e` added; the next listing dies after its first page.
    const now = ['a', 'b', 'c', 'd', 'e']
    await expect(registerListing(db, 'gs://b/', gcs, fakeListing(now, 1).fetchFn)).rejects.toThrow(/403/)
    expect(urls(db)).toContain('gs://b/old')

    const resumed = fakeListing(now)
    expect(await registerListing(db, 'gs://b/', gcs, resumed.fetchFn)).toBe(5)
    expect(resumed.requests).toEqual(['b', 'b'])
    expect(urls(db)).toEqual(now.map((name) => `gs://b/${name}`))
    db.close()
  })

  it('records the mode of a run whose resumed listing comes back empty', async () => {
    const db = new MigrationDB(':memory:', 'test:0xabc:gs://b/')
    await expect(registerListing(db, 'gs://b/', gcs, fakeListing(['a', 'b', 'c'], 1).fetchFn)).rejects.toThrow(/403/)
    // The listing stopped at `b`; `b` and `c` are deleted and the next run adds --encrypt.
    const key = `0x${'aa'.repeat(16)}`
    expect(await registerListing(db, 'gs://b/', gcs, fakeListing(['a']).fetchFn, key)).toBe(2)
    expect(db.sources().map((s) => s.groupKeyId)).toEqual([key, key])
    expect(() => db.assertSourceMode(key, { staging: true })).not.toThrow()
    db.close()
  })
})

describe('lockStaging', () => {
  it('lets one run at a time use a staging directory', () => {
    const dir = mkdtempSync(join(tmpdir(), 'fp-lock-'))
    try {
      const release = lockStaging(dir)
      expect(() => lockStaging(dir)).toThrow(`another backup is using ${dir}; wait for it to finish, then re-run`)
      release()
      lockStaging(dir)()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('is not blocked by the lock file a killed run left behind', () => {
    const dir = mkdtempSync(join(tmpdir(), 'fp-lock-'))
    try {
      writeFileSync(join(dir, 'run.lock'), '')
      lockStaging(dir)()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('providerDownHint', () => {
  const down =
    'StorageContext smartSelect failed: No endorsed provider available — all endorsed provider(s) failed health check - Provider 0x25f7 (ID: 9): 503 - '

  it('tells the user how to pick providers when every default provider fails its health check', () => {
    const msg = providerDownHint(down)
    expect(msg.startsWith(down)).toBe(true)
    expect(msg).toContain('filecoin-pin provider list')
    expect(msg).toContain('--provider-id')
  })

  it('leaves other errors alone', () => {
    expect(providerDownHint('insufficient funds')).toBe('insufficient funds')
  })
})
