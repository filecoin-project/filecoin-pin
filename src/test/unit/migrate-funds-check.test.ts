import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { runMigrateFromCli } from '../../migrate/migrate.js'

const fake = vi.hoisted(() => ({ dataDir: '', validatePaymentSetup: vi.fn() }))
vi.mock('../../config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../config.js')>()),
  getDataDirectory: () => fake.dataDir,
}))
vi.mock('../../common/upload-flow.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../common/upload-flow.js')>()),
  validatePaymentSetup: fake.validatePaymentSetup,
}))
vi.mock('../../core/synapse/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../core/synapse/index.js')>()),
  isSessionKeyMode: () => false,
  getClientAddress: () => '0xabc',
  initializeSynapse: async () => ({ chain: { name: 'calibration', id: 314159 } }),
}))
const GIB = 1024 ** 3
// A fake bucket: two 3 GiB objects, more than one 1000 MiB pack.
vi.mock('../../migrate/gcs.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../migrate/gcs.js')>()),
  adcFetch: async () => async () =>
    Response.json({
      items: ['a', 'b'].map((name) => ({ name, size: String(3 * GIB), generation: '1', crc32c: 'AAAAAA==' })),
    }),
}))

describe('backup funds check', () => {
  beforeEach(async () => {
    fake.dataDir = await mkdtemp(join(tmpdir(), 'fp-funds-'))
  })
  afterEach(async () => {
    await rm(fake.dataDir, { recursive: true, force: true })
  })

  it('checks the account against the whole listing before any download', async () => {
    fake.validatePaymentSetup
      .mockReset()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('cannot pay for the listing'))
    const privateKey = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80'
    await expect(runMigrateFromCli('gs://bk/', { privateKey })).rejects.toThrow('cannot pay for the listing')
    // The real size, with copies and pieces priced separately.
    expect(fake.validatePaymentSetup.mock.calls.map((call) => [call[1], call[3]])).toEqual([
      [1000 * 1024 ** 2, expect.objectContaining({ copies: 2, pieceCount: 1 })],
      [6 * GIB, expect.objectContaining({ copies: 2, pieceCount: 2 })],
    ])
  })
})
