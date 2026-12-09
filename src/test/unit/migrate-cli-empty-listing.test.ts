import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MigrationDB } from '../../migrate/db.js'
import { runMigrateFromCli } from '../../migrate/migrate.js'

const fake = vi.hoisted(() => ({ dataDir: '', initializeSynapse: vi.fn() }))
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
  adcFetch: async () => async () => Response.json({}),
}))

describe('migrate gs:// with an empty listing', () => {
  beforeEach(async () => {
    fake.dataDir = await mkdtemp(join(tmpdir(), 'fp-empty-listing-'))
    fake.initializeSynapse.mockReset().mockRejectedValue(new Error('wallet work started'))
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
})
