import { readdirSync } from 'node:fs'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { privateKeyToAccount } from 'viem/accounts'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { EXIT_CODE_INCOMPLETE } from '../../common/cli-errors.js'
import { MigrationDB } from '../../migrate/db.js'
import { runRestoreFromCli } from '../../migrate/restore.js'

vi.mock('../../utils/cli-helpers.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../utils/cli-helpers.js')>()),
  intro: vi.fn(),
  outro: vi.fn(),
  cancel: vi.fn(),
}))

vi.mock('../../core/synapse/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../core/synapse/index.js')>()),
  initializeSynapse: vi.fn(async () => ({ chain: { id: 314159 } })),
}))

vi.mock('../../common/ipfs-car-fetch.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../common/ipfs-car-fetch.js')>()),
  ownProviderUrls: vi.fn(async () => ['https://sp']),
}))

// Anvil development key #0.
const OWNER_KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80'
const PIECE = 'bafkzcibpack'

describe('restore on a signal', () => {
  let dir: string
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'fp-restore-signal-'))
  })
  afterEach(async () => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    await rm(dir, { recursive: true, force: true })
  })

  it('removes its work directory from the output directory before exiting', async () => {
    const dbPath = join(dir, 'state.db')
    const owner = privateKeyToAccount(OWNER_KEY).address.toLowerCase()
    const db = new MigrationDB(dbPath, `calibration:${owner}:gs://bk/`)
    db.addSources([{ url: 'gs://bk/a.bin', size: 1, generation: 'g1', crc32c: null }])
    db.recordSourceSuccess('gs://bk/a.bin', {
      cid: 'bafkreia',
      pieceCid: 'bafkzcibpiece',
      rawSize: 1,
      gateway: 'gcs',
      url: 'gs://bk/a.bin',
      memberCarPath: join(dir, 'a.car'),
      memberSha256: 'aa'.repeat(32),
    })
    db.recordBuiltSubPiece({
      subPieceCid: PIECE,
      assembledCarLength: 1,
      targetSizeBytes: 1,
      carPath: join(dir, 'pack.car'),
      assembledSha256: 'bb'.repeat(32),
      members: [{ cid: 'bafkreia', rawSize: 1, sha256: 'aa'.repeat(32) }],
    })
    db.recordUploadParked(PIECE, '9', 'primary', '1')
    db.markUploadCommitted(PIECE, '9', { dataSetId: '1', pieceId: '1', txHash: null })
    db.close()

    const out = join(dir, 'out')
    const listeners = process.listenerCount('SIGTERM')
    // What the output directory holds when the process would have ended.
    let atExit: string[] | undefined
    const exit = vi.spyOn(process, 'exit').mockImplementation(() => {
      atExit = readdirSync(out)
      throw new Error('exit')
    })
    let duringDownload: string[] = []
    vi.stubGlobal('fetch', async () => {
      duringDownload = await readdir(out)
      try {
        process.emit('SIGTERM')
      } catch {
        // The mocked exit threw; the real one never returns.
      }
      return new Response('not the pack')
    })

    // The real exit never returns; with it mocked the run carries on, so its outcome is moot.
    await runRestoreFromCli('gs://bk/', out, { privateKey: OWNER_KEY, network: 'calibration', db: dbPath }).catch(
      () => undefined
    )

    expect(duringDownload).toEqual([expect.stringMatching(/^\.restore-/)])
    expect(exit).toHaveBeenCalledWith(EXIT_CODE_INCOMPLETE)
    expect(atExit).toEqual([])
    expect(process.listenerCount('SIGTERM')).toBe(listeners)
  })
})
