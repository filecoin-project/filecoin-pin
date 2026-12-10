import { createHmac } from 'node:crypto'
import { deriveGroupKey } from '@filoz/keysmith'
import type { Synapse } from '@filoz/synapse-sdk'
import pino from 'pino'
import { concat, type Hex, keccak256, sha256, slice, toHex } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import { ownerGroupKey } from '../../common/group-key.js'
import type { DataSetSummary } from '../../core/data-set/index.js'
import {
  assertMigrateDataSets,
  MIGRATE_OWNER_WALLET_REQUIRED,
  migrateGroupKey,
  sourceGroupKeyId,
} from '../../migrate/migrate.js'
import { groupKeyCommitment, OTHER_SESSION_KEY, OWNER } from '../fixtures/group-key-grants.js'

const { mockListDataSets } = vi.hoisted(() => ({ mockListDataSets: vi.fn() }))
vi.mock('../../core/data-set/list-data-sets.js', () => ({ listDataSets: mockListDataSets }))

const FIXED_VECTOR = '0xb32b3a772232d14d5d5505c7b2ef23fd'
const OLDER = '0x00112233445566778899aabbccddeeff'
/** listDataSets over these data sets, applying the caller's filter as the real one does. */
const onChain = (dataSets: Array<Partial<DataSetSummary>>): void => {
  mockListDataSets.mockImplementation(async (_synapse, opts?: { filter?: (d: Partial<DataSetSummary>) => boolean }) =>
    dataSets.filter(opts?.filter ?? (() => true))
  )
}
const asOwner = { client: { account: OWNER }, chain: { id: 314159 } } as unknown as Synapse

describe('sourceGroupKeyId', () => {
  const OTHER_OWNER = privateKeyToAccount(OTHER_SESSION_KEY)

  it('is keyed by the owner wallet, so the URL alone does not give it away', async () => {
    const id = await sourceGroupKeyId(OWNER, OWNER.address, 'gs://bk/scans')
    expect(id).toMatch(/^0x[0-9a-f]{32}$/)
    expect(id).not.toBe(slice(sha256(toHex('gs://bk/scans')), 0, 16))
  })

  it('is the same on every run with the same wallet', async () => {
    expect(await sourceGroupKeyId(OWNER, OWNER.address, 'gs://bk/scans')).toBe(
      await sourceGroupKeyId(OWNER, OWNER.address, 'gs://bk/scans')
    )
  })

  it('differs per owner and per URL', async () => {
    const id = await sourceGroupKeyId(OWNER, OWNER.address, 'gs://bk/scans')
    expect(await sourceGroupKeyId(OTHER_OWNER, OTHER_OWNER.address, 'gs://bk/scans')).not.toBe(id)
    expect(await sourceGroupKeyId(OWNER, OWNER.address, 'gs://bk/invoices')).not.toBe(id)
  })

  // The derivation written out by hand, so a dropped prefix or a public HMAC key fails here.
  const byHand = async (url: string): Promise<Hex> => {
    const idKeyId = slice(keccak256(concat([toHex('filecoin/migrate-source-id'), OWNER.address])), 0, 16)
    const { groupKey: idKey } = await deriveGroupKey(OWNER, { owner: OWNER.address, groupKeyId: idKeyId })
    return toHex(createHmac('sha256', idKey).update(`foc/migrate/source/v1${url}`).digest().subarray(0, 16))
  }

  it('is hmac-sha256 of the versioned URL under the owner-derived id key', async () => {
    const id = await sourceGroupKeyId(OWNER, OWNER.address, 'gs://bk/scans')
    expect(id).toBe(await byHand('gs://bk/scans'))
    expect(id).toBe(FIXED_VECTOR)
  })

  it('names the source as the database scope does, so a bucket root is gs://bucket/', async () => {
    expect(await sourceGroupKeyId(OWNER, OWNER.address, 'gs://bk')).toBe(await byHand('gs://bk/'))
  })

  it('reads gs://bucket/ as gs://bucket', async () => {
    expect(await sourceGroupKeyId(OWNER, OWNER.address, 'gs://bk/')).toBe(
      await sourceGroupKeyId(OWNER, OWNER.address, 'gs://bk')
    )
  })
})

describe('migrateGroupKey', () => {
  const SOURCE = 'gs://bk/scans'
  let SOURCE_KEY: Hex
  beforeAll(async () => {
    SOURCE_KEY = await sourceGroupKeyId(OWNER, OWNER.address, SOURCE)
  })

  it("writes under the source's group key, not the oldest one add --encrypt picks", async () => {
    const { commitment } = await deriveGroupKey(OWNER, { owner: OWNER.address, groupKeyId: OLDER })
    onChain([{ dataSetId: 5n, isLive: true, metadata: { 'foc/gkid': OLDER, 'foc/kc': commitment, 'foc/enc': '1' } }])
    const picked = await migrateGroupKey(asOwner, SOURCE)
    expect(picked.dataSetMetadata['foc/gkid']).toBe(SOURCE_KEY)
  })

  it("add --encrypt does not adopt a migrate source's group key when migrate ran first", async () => {
    const { commitment } = await deriveGroupKey(OWNER, { owner: OWNER.address, groupKeyId: SOURCE_KEY })
    onChain([
      {
        dataSetId: 5n,
        isLive: true,
        metadata: { migrate: 'true', 'foc/gkid': SOURCE_KEY, 'foc/kc': commitment, 'foc/enc': '1' },
      },
    ])
    const picked = await ownerGroupKey(asOwner, OWNER)
    expect(picked.dataSetMetadata['foc/gkid']).not.toBe(SOURCE_KEY)
    // migrate itself still finds its own data sets.
    expect((await migrateGroupKey(asOwner, SOURCE)).dataSetMetadata['foc/kc']).toBe(commitment)
  })

  it('records the group key in keysmith format 2, ignoring a 0.1.0 data set of the same id', async () => {
    onChain([{ dataSetId: 5n, isLive: true, metadata: { 'foc/ks': SOURCE_KEY, 'foc/kc': 'v1.00', 'foc/enc': '1' } }])
    const picked = await migrateGroupKey(asOwner, SOURCE)
    expect(picked.dataSetMetadata).toEqual({
      'foc/enc': '1',
      'foc/gkid': SOURCE_KEY,
      'foc/kc': await groupKeyCommitment(SOURCE_KEY),
    })
    expect(picked.dataSetMetadata['foc/kc']).toMatch(/^v2\.[0-9a-f]{32}$/)
    expect(picked.target.group).toBeUndefined()
  })

  it('re-running a source reuses the data sets already tagged with its group key', async () => {
    mockListDataSets.mockResolvedValue([])
    const first = await migrateGroupKey(asOwner, SOURCE)
    onChain([{ dataSetId: 7n, isLive: true, metadata: first.dataSetMetadata }])
    const again = await migrateGroupKey(asOwner, SOURCE)
    expect(again.dataSetMetadata).toEqual(first.dataSetMetadata)
  })

  it('gives another source another group key, so it lands in other data sets', async () => {
    mockListDataSets.mockResolvedValue([])
    const scans = await migrateGroupKey(asOwner, SOURCE)
    const other = await migrateGroupKey(asOwner, 'gs://bk/invoices')
    expect(other.dataSetMetadata['foc/gkid']).not.toBe(scans.dataSetMetadata['foc/gkid'])
    expect(other.dataSetMetadata['foc/kc']).not.toBe(scans.dataSetMetadata['foc/kc'])
  })

  it("stops when the source's group key is on chain with another commitment", async () => {
    onChain([
      { dataSetId: 3n, isLive: true, metadata: { 'foc/gkid': SOURCE_KEY, 'foc/kc': 'one', 'foc/enc': '1' } },
      { dataSetId: 4n, isLive: true, metadata: { 'foc/gkid': SOURCE_KEY, 'foc/kc': 'two', 'foc/enc': '1' } },
    ])
    await expect(migrateGroupKey(asOwner, SOURCE)).rejects.toThrow(
      new RegExp(`group key ${SOURCE_KEY} .*data sets 3, 4`)
    )
  })

  it('needs the owner wallet, failing before any lookup for a session key or read-only client', async () => {
    const noOwner = { client: { account: OWNER.address }, chain: { id: 314159 } } as unknown as Synapse
    mockListDataSets.mockClear()
    await expect(migrateGroupKey(noOwner, SOURCE)).rejects.toThrow(MIGRATE_OWNER_WALLET_REQUIRED)
    expect(mockListDataSets).not.toHaveBeenCalled()
  })
})

describe('assertMigrateDataSets', () => {
  it('takes an explicit data set only in this group key, as add --encrypt does', async () => {
    const groupKey = await ownerGroupKey(asOwner, OWNER)
    const logger = pino({ level: 'silent' })
    const encrypted = { ...groupKey.dataSetMetadata, withIPFSIndexing: '' }
    mockListDataSets.mockResolvedValue([
      { dataSetId: 1n, isLive: true, metadata: { withIPFSIndexing: '' } },
      { dataSetId: 2n, isLive: true, metadata: { ...encrypted, 'foc/gkid': `0x${'ff'.repeat(16)}` } },
      { dataSetId: 3n, isLive: true, metadata: encrypted },
    ])
    await expect(assertMigrateDataSets(asOwner, [1n], groupKey, logger)).rejects.toThrow(
      'Data set 1 is public, this upload is public encrypted'
    )
    await expect(assertMigrateDataSets(asOwner, [2n], groupKey, logger)).rejects.toThrow(/Data set 2 .*foc\/gkid/)
    await expect(assertMigrateDataSets(asOwner, [3n], groupKey, logger)).resolves.toBeUndefined()
  })

  it('keeps a plain migrate out of an encrypted data set, as add does', async () => {
    const logger = pino({ level: 'silent' })
    mockListDataSets.mockResolvedValue([
      { dataSetId: 1n, isLive: true, metadata: { withIPFSIndexing: '' } },
      {
        dataSetId: 3n,
        isLive: true,
        metadata: { 'foc/enc': '1', 'foc/gkid': `0x${'ff'.repeat(16)}`, withIPFSIndexing: '' },
      },
    ])
    await expect(assertMigrateDataSets(asOwner, [3n], undefined, logger)).rejects.toThrow(
      'Data set 3 is public encrypted, this upload is public'
    )
    await expect(assertMigrateDataSets(asOwner, [1n], undefined, logger)).resolves.toBeUndefined()
  })
})
