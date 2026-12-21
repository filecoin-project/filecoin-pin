import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MigrationDB } from '../../migrate/db.js'
import { MIGRATE_OWNER_WALLET_REQUIRED, MIGRATE_PRIVATE_BY_DEFAULT, runMigrateFromCli } from '../../migrate/migrate.js'
import { OTHER_SESSION_KEY, OWNER } from '../fixtures/group-key-grants.js'

const fake = vi.hoisted(() => ({ dataDir: '', initializeSynapse: vi.fn(), adcFetch: vi.fn() }))
vi.mock('../../config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../config.js')>()),
  getDataDirectory: () => fake.dataDir,
}))
vi.mock('../../core/synapse/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../core/synapse/index.js')>()),
  initializeSynapse: fake.initializeSynapse,
}))
// A fake bucket whose listing comes back empty.
vi.mock('../../migrate/gcs.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../migrate/gcs.js')>()),
  adcFetch: fake.adcFetch,
}))

describe('migrate gs:// with an empty listing', () => {
  beforeEach(async () => {
    fake.dataDir = await mkdtemp(join(tmpdir(), 'fp-empty-listing-'))
    fake.initializeSynapse.mockReset().mockRejectedValue(new Error('wallet work started'))
    fake.adcFetch.mockReset().mockResolvedValue(async () => Response.json({}))
  })
  afterEach(async () => {
    await rm(fake.dataDir, { recursive: true, force: true })
  })

  it('fails before any wallet or payment work when the source has no saved state', async () => {
    await expect(runMigrateFromCli('gs://empty/', {})).rejects.toThrow(/no objects found under gs:\/\/empty\//)
    expect(fake.initializeSynapse).not.toHaveBeenCalled()
  })

  it('goes on to reconcile when the source has saved state', async () => {
    const dbPath = join(fake.dataDir, 'migrate', 'migrate-gcs.db')
    await mkdir(join(fake.dataDir, 'migrate'), { recursive: true })
    const db = new MigrationDB(dbPath, 'calibration:0xabc:gs://empty/')
    db.addSources([{ url: 'gs://empty/a', size: 1, generation: '1', crc32c: null }])
    db.close()
    await expect(runMigrateFromCli('gs://empty/', {})).rejects.toThrow(/wallet work started/)
  })

  it('refuses while uploads are private by default, --encrypt too, before the bucket is listed', async () => {
    vi.stubEnv('FILECOIN_PIN_UPLOADS', 'private')
    try {
      await expect(runMigrateFromCli('gs://empty/', {})).rejects.toThrow(MIGRATE_PRIVATE_BY_DEFAULT)
      await expect(runMigrateFromCli('gs://empty/', { encrypt: true })).rejects.toThrow(MIGRATE_PRIVATE_BY_DEFAULT)
      expect(fake.adcFetch).not.toHaveBeenCalled()
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('rejects conflicting visibility flags before listing', async () => {
    await expect(runMigrateFromCli('gs://empty/', { private: true, public: true, copies: '1' })).rejects.toThrow(
      /mutually exclusive/
    )
    expect(fake.adcFetch).not.toHaveBeenCalled()
  })

  it('allows sealed packs when uploads are private by default', async () => {
    vi.stubEnv('FILECOIN_PIN_UPLOADS', 'private')
    try {
      await expect(runMigrateFromCli('gs://empty/', { private: true, copies: '1' })).rejects.toThrow(/no objects found/)
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('backs up with --public while uploads are private by default', async () => {
    vi.stubEnv('FILECOIN_PIN_UPLOADS', 'private')
    try {
      await expect(runMigrateFromCli('gs://empty/', { public: true })).rejects.toThrow(/no objects found under/)
      expect(fake.adcFetch).toHaveBeenCalled()
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('refuses --encrypt with a session key before the bucket is listed', async () => {
    const auth = { sessionKey: OTHER_SESSION_KEY, walletAddress: OWNER.address }
    await expect(runMigrateFromCli('gs://empty/', { encrypt: true, ...auth })).rejects.toThrow(
      MIGRATE_OWNER_WALLET_REQUIRED
    )
    expect(fake.adcFetch).not.toHaveBeenCalled()
  })
})
