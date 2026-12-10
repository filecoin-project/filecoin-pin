import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { runMigrateFromCli } from '../../migrate/migrate.js'

const mocks = vi.hoisted(() => ({
  listDataSets: vi.fn(),
  validatePaymentSetup: vi.fn(),
}))

vi.mock('../../core/data-set/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../core/data-set/index.js')>()),
  listDataSets: mocks.listDataSets,
}))

vi.mock('../../common/upload-flow.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../common/upload-flow.js')>()),
  validatePaymentSetup: mocks.validatePaymentSetup,
}))

vi.mock('../../core/synapse/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../core/synapse/index.js')>()),
  isSessionKeyMode: vi.fn(() => false),
  initializeSynapse: vi.fn(async () => ({ chain: { name: 'calibration', id: 314159 } })),
}))

const groupKey = { 'foc/enc': '1', 'foc/gkid': '0x00112233445566778899aabbccddeeff' }
const dataSets = [
  { dataSetId: 1n, metadata: { withIPFSIndexing: '', source: 'filecoin-pin' } },
  { dataSetId: 2n, metadata: { withIPFSIndexing: '', source: 'filecoin-pin', ...groupKey } },
  { dataSetId: 3n, metadata: { withIPFSIndexing: '', source: 'filecoin-pin', ...groupKey, read: 'restricted' } },
]

describe('migrate --data-set-id', () => {
  let dir: string
  let cidList: string
  const migrate = (id: string) =>
    runMigrateFromCli(cidList, {
      privateKey: '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80',
      gateway: ['https://gw.example'],
      dataSetIds: [id],
    })

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'migrate-data-set-checks-'))
    cidList = join(dir, 'cids.txt')
    await writeFile(cidList, 'bafkreigh2akiscaildcqabsyg3dfr6chu3fgpregiymsck7e7aqa4s52zy\n')
  })
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  beforeEach(() => {
    mocks.listDataSets.mockImplementation(async (_synapse, options: { filter: (d: unknown) => boolean }) =>
      dataSets.filter(options.filter)
    )
    // Stops the run right after the data set checks: nothing is downloaded or uploaded.
    mocks.validatePaymentSetup.mockReset().mockRejectedValue(new Error('stop after checks'))
  })

  it.each([
    ['2', 'Data set 2 is public encrypted, this upload is public'],
    ['3', 'Data set 3 is private, this upload is public'],
  ])('refuses data set %s before any upload', async (id, message) => {
    await expect(migrate(id)).rejects.toThrow(message)
    expect(mocks.validatePaymentSetup).not.toHaveBeenCalled()
  })

  it('accepts a public data set', async () => {
    await expect(migrate('1')).rejects.toThrow('stop after checks')
    expect(mocks.validatePaymentSetup).toHaveBeenCalled()
  })
})
