import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { lockStaging, resolveMigratePaths, runMigrateFromCli } from '../../migrate/migrate.js'

const fake = vi.hoisted(() => ({ dataDir: '' }))
vi.mock('../../config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../config.js')>()),
  getDataDirectory: () => fake.dataDir,
}))
vi.mock('../../common/upload-flow.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../common/upload-flow.js')>()),
  validatePaymentSetup: async () => undefined,
}))
vi.mock('../../core/synapse/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../core/synapse/index.js')>()),
  isSessionKeyMode: () => false,
  getClientAddress: () => '0xabc',
  initializeSynapse: async () => ({ chain: { name: 'calibration', id: 314159 } }),
}))
// A fake bucket holding one object.
vi.mock('../../migrate/gcs.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../migrate/gcs.js')>()),
  adcFetch: async () => async () =>
    Response.json({ items: [{ name: 'a', size: '1', generation: '1', crc32c: 'AAAAAA==' }] }),
}))

describe('backup run lock', () => {
  beforeEach(async () => {
    fake.dataDir = await mkdtemp(join(tmpdir(), 'fp-run-lock-'))
  })
  afterEach(async () => {
    await rm(fake.dataDir, { recursive: true, force: true })
  })

  it('refuses to start while another run holds the staging directory', async () => {
    const scope = { network: 'calibration', owner: '0xabc' }
    const { stagingDir } = resolveMigratePaths(fake.dataDir, scope, undefined, { bucket: 'bk', prefix: '' })
    const release = lockStaging(stagingDir)
    try {
      const privateKey = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80'
      await expect(runMigrateFromCli('gs://bk/', { privateKey })).rejects.toThrow(/another backup is using/)
    } finally {
      release()
    }
  })
})
