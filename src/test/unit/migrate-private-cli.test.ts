import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CarReader } from '@ipld/car'
import { CID } from 'multiformats/cid'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DirectUploadDeps, UploadContextLike } from '../../migrate/direct-upload.js'
import { runMigrateFromCli } from '../../migrate/migrate.js'
import { OWNER_KEY } from '../fixtures/group-key-grants.js'

// `backup --private` from the command line down to the provider: everything runs for real except
// the bucket, the wallet's chain calls and the provider, which records what it is sent.

const SECRET = 'top secret scan '
const OBJECTS: Record<string, string> = { 'a.txt': SECRET.repeat(64), 'b.txt': SECRET.repeat(96) }

const fake = vi.hoisted(() => ({
  dataDir: '',
  dataSetMetadata: undefined as Record<string, string> | undefined,
  stored: [] as Uint8Array[],
  objectCids: [] as string[],
}))
vi.mock('../../config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../config.js')>()),
  getDataDirectory: () => fake.dataDir,
}))
vi.mock('../../common/upload-flow.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../common/upload-flow.js')>()),
  validatePaymentSetup: async () => undefined,
}))
vi.mock('../../core/data-set/list-data-sets.js', () => ({ listDataSets: async () => [] }))
vi.mock('../../core/synapse/index.js', async (importOriginal) => {
  // The Anvil development key #0, as OWNER_KEY in the fixtures (which import this module, so not imported here).
  const { privateKeyToAccount } = await import('viem/accounts')
  const OWNER = privateKeyToAccount('0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80')
  return {
    ...(await importOriginal<typeof import('../../core/synapse/index.js')>()),
    isSessionKeyMode: () => false,
    getClientAddress: () => OWNER.address,
    initializeSynapse: async () => ({ chain: { name: 'calibration', id: 314159 }, client: { account: OWNER } }),
  }
})
vi.mock('../../migrate/gcs.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../migrate/gcs.js')>()),
  adcFetch: async () => async (url: string) => {
    const name = decodeURIComponent(new URL(url).pathname.split('/o/')[1] ?? '')
    if (name !== '') return new Response(OBJECTS[name] ?? null)
    return Response.json({
      items: Object.entries(OBJECTS).map(([n, body]) => ({ name: n, size: String(body.length), generation: '1' })),
    })
  },
}))
vi.mock('../../migrate/run-migrate.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../migrate/run-migrate.js')>()
  const { defaultDirectUploadDeps } = await import('../../migrate/direct-upload.js')
  const ctx: UploadContextLike = {
    providerId: 'p1',
    serviceURL: 'fake://p1',
    dataSetId: '7',
    async store(data, opts) {
      const bytes = new Uint8Array(await new Response(data as BodyInit).arrayBuffer())
      fake.stored.push(bytes)
      return { pieceCid: opts.pieceCid, size: bytes.length }
    },
    presignForCommit: async () => '0xfake',
    pull: async (opts) => ({
      status: 'complete',
      pieces: opts.pieces.map((p) => ({ pieceCid: p, status: 'complete' as const })),
    }),
    commit: async (opts) => ({ txHash: '0xtx', pieceIds: opts.pieces.map((_, i) => BigInt(i)), dataSetId: 7n }),
    getPieceUrl: (pieceCid) => `fake://p1/piece/${String(pieceCid)}`,
    hasPiece: async () => true,
  }
  const deps: DirectUploadDeps = {
    ...defaultDirectUploadDeps,
    async setup(opts) {
      fake.dataSetMetadata = opts.dataSetMetadata
      return { contexts: [ctx] }
    },
    txLanded: async () => false,
    fetchAddPiecesEvent: async () => null,
    dataSetPieceId: async () => null,
    contextForDataSet: async () => ctx,
  }
  const runMigrate: typeof real.runMigrate = async (db, opts) => {
    const summary = await real.runMigrate(db, opts, deps)
    fake.objectCids = db.sources().flatMap((s) => (s.cid == null ? [] : [s.cid]))
    return summary
  }
  return { ...real, runMigrate }
})

describe('backup --private from the command line', () => {
  beforeEach(async () => {
    fake.dataDir = await mkdtemp(join(tmpdir(), 'fp-private-cli-'))
    fake.dataSetMetadata = undefined
    fake.stored = []
    fake.objectCids = []
  })
  afterEach(async () => {
    await rm(fake.dataDir, { recursive: true, force: true })
  })

  const backup = (flags: Record<string, unknown>) =>
    runMigrateFromCli('gs://bk/', {
      privateKey: OWNER_KEY,
      copies: '1',
      packTargetSize: '1MiB',
      maxStagedBytes: '8MiB',
      ...flags,
    })
  const holds = (piece: Uint8Array, bytes: Uint8Array): boolean => Buffer.from(piece).includes(bytes)

  it('stores one sealed piece on a restricted data set, with no object readable or named in it', async () => {
    const summary = await backup({ private: true })
    expect(summary.pieces).toMatchObject({ total: 2, succeeded: 2, failed: 0, pending: 0 })

    // Providers gate downloads on this; without it the piece is served to anyone.
    expect(fake.dataSetMetadata).toMatchObject({ read: 'restricted', 'foc/enc': '1' })

    expect(fake.stored).toHaveLength(1)
    const [piece] = fake.stored
    if (piece == null) throw new Error('nothing stored')
    expect(await (await CarReader.fromBytes(piece)).getRoots()).toHaveLength(1)
    expect(fake.objectCids).toHaveLength(2)
    // A pack stored unsealed lists each object's CID as a root.
    for (const cid of fake.objectCids) expect(holds(piece, CID.parse(cid).bytes)).toBe(false)
    expect(holds(piece, new TextEncoder().encode(SECRET))).toBe(false)
  })

  it('differs from --encrypt, whose public pack names every object', async () => {
    await backup({ encrypt: true, public: true })
    expect(fake.dataSetMetadata).not.toHaveProperty('read')
    const [piece] = fake.stored
    if (piece == null) throw new Error('nothing stored')
    for (const cid of fake.objectCids) expect(holds(piece, CID.parse(cid).bytes)).toBe(true)
  })
})
