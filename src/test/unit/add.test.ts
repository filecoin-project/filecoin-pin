/**
 * Unit tests for add command functionality
 *
 * Tests the add command's ability to:
 * - Create UnixFS CAR files from regular files
 * - Clean up temporary files
 * - Handle errors properly
 * - Integrate with Synapse upload flow
 */

import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { decodeDelivery, decodePresentation } from '@filoz/keysmith'
import { AddPiecesPermission, CreateDataSetPermission } from '@filoz/synapse-core/session-key'
import { CarWriter } from '@ipld/car'
import * as fee from 'filecoin-encryption-envelope'
import { CID } from 'multiformats/cid'
import * as raw from 'multiformats/codecs/raw'
import { sha256 } from 'multiformats/hashes/sha2'
import type { Logger } from 'pino'
import { encodePacked, keccak256, slice } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { resolvePrivate, runAdd, runAddFromCli } from '../../add/add.js'
import type { AddDryRunResult, AddResult } from '../../add/types.js'
import { EXIT_CODE_INCOMPLETE } from '../../common/cli-errors.js'
import { decryptToDirectory } from '../../common/encryption.js'
import { defaultGroupKeyId, oldestValidGroupKey, ownerKeyResolver } from '../../common/group-key.js'
import { parseShareLink } from '../../common/share-link.js'
import type { DataSetSummary } from '../../core/data-set/index.js'
import { groupKeyCommitment, makeGrant, SESSION_KEY } from '../fixtures/group-key-grants.js'

// Lets a test shrink the SDK's upload cap without big files; every other test sees the real one.
const uploadCap = vi.hoisted(() => ({ max: undefined as number | undefined }))
vi.mock('@filoz/synapse-core/utils', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@filoz/synapse-core/utils')>()
  return {
    ...actual,
    SIZE_CONSTANTS: new Proxy(actual.SIZE_CONSTANTS, {
      get: (target, key) =>
        key === 'MAX_UPLOAD_SIZE' && uploadCap.max != null ? uploadCap.max : Reflect.get(target, key),
    }),
  }
})

const { mockCarPath, mockFindDataSets, mockListDataSets } = vi.hoisted(() => ({
  mockCarPath: 'test-add-files/mock.car',
  mockFindDataSets: vi.fn().mockResolvedValue([]),
  mockListDataSets: vi.fn().mockResolvedValue([]),
}))

vi.mock('../../core/data-set/list-data-sets.js', () => ({
  listDataSets: mockListDataSets,
}))

// Mock the external dependencies at module level
vi.mock('../../common/upload-flow.js', () => ({
  validatePaymentSetup: vi.fn(),
  performAutoFunding: vi.fn(),
  promptDataSetSelection: vi.fn().mockRejectedValue(new Error('not interactive')),
  // Mirrors the real no-match path: an unmatched --data-set-metadata filter is
  // carried forward so a newly created data set still gets it.
  resolveUploadTargets: vi.fn(async (_synapse: any, _selection: any, opts: any) => ({
    ...(opts?.dataSetMetadata != null && { dataSetMetadata: opts.dataSetMetadata }),
  })),
  performUpload: vi.fn().mockResolvedValue({
    pieceCid: 'bafkzcibtest1234567890',
    size: 1024,
    copies: [
      {
        providerId: 1n,
        dataSetId: 123n,
        pieceId: 789n,
        role: 'primary',
        retrievalUrl: 'http://test.provider/pdp/piece/bafkzcibtest1234567890',
        isNewDataSet: false,
      },
    ],
    failedAttempts: [],
    network: 'calibration',
  }),
  displayUploadResults: vi.fn(),
  displayDryRunEstimate: vi.fn(),
}))

vi.mock('../../core/payments/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../core/payments/index.js')>()),
  estimateUploadCost: vi.fn().mockResolvedValue({
    requestedCopies: 2,
    newDataSetCount: 0,
    costs: {
      rates: { perEpoch: 100n, perMonth: 3000n },
      fees: { total: 500n },
      lockups: { total: 90000n },
      depositNeeded: 0n,
      needsFwssMaxApproval: false,
      ready: true,
    },
  }),
}))

vi.mock('../../core/synapse/index.js', () => ({
  getClientAddress: vi.fn(() => '0x1234567890123456789012345678901234567890'),
  isSessionKeyMode: vi.fn(() => false),
  initializeSynapse: vi.fn().mockImplementation((config: any) => {
    // Validate auth config (mirrors validateAuthConfig in actual code)
    const hasStandardAuth = config.privateKey != null
    const hasSessionKeyAuth = config.walletAddress != null && config.sessionKey != null
    const hasViewOnlyAuth = config.readOnly === true && config.walletAddress != null

    if (!hasStandardAuth && !hasSessionKeyAuth && !hasViewOnlyAuth) {
      throw new Error(
        'Authentication required: provide either privateKey, walletAddress + sessionKey, view-address, or signer'
      )
    }

    return {
      chain: { name: 'calibration', id: 314159, filbeam: { retrievalDomain: 'calibration.filbeam.io' } },
      client: { account: { address: '0x1234567890123456789012345678901234567890' } },
      storage: {
        upload: vi.fn(),
        findDataSets: mockFindDataSets,
      },
      providers: {
        getProvider: vi.fn(async ({ providerId }: { providerId: bigint }) => ({
          id: providerId,
          pdp: { serviceURL: `https://sp${providerId}.test` },
        })),
      },
    }
  }),
}))

vi.mock('../../common/funds-preflight.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../common/funds-preflight.js')>()),
  assertUploadFunds: vi.fn(async () => undefined),
  estimateInputBytes: vi.fn(async () => 1024),
}))

// The group key a session upload derived, so a test can check it was zeroed.
const grantKeys = vi.hoisted(() => ({ last: undefined as undefined | { target: { key: Uint8Array } } }))
vi.mock('../../common/group-key-grant.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../common/group-key-grant.js')>()
  return {
    ...actual,
    sessionGroupKey: async (...args: Parameters<typeof actual.sessionGroupKey>) => {
      grantKeys.last = await actual.sessionGroupKey(...args)
      return grantKeys.last
    },
  }
})

vi.mock('../../core/unixfs/index.js', () => ({
  createCarFromPath: vi.fn((filePath: string, options: any) => {
    const isDirectory = options?.isDirectory === true
    const cid = isDirectory
      ? 'bafybeihw4ytkqxrq7q7e3p2l5s5di7zjzkhxdmfwvqfylkdamdg3xybpbq'
      : 'bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi'
    const name = basename(filePath)
    return Promise.resolve({
      carPath: mockCarPath,
      rootCid: {
        toString: () => cid,
      },
      name,
    })
  }),
  cleanupTempCar: vi.fn(),
}))

vi.mock('../../utils/cli-helpers.js', () => ({
  isInteractive: vi.fn(() => false),
  intro: vi.fn(),
  outro: vi.fn(),
  cancel: vi.fn(),
  createSpinner: vi.fn(() => ({
    start: vi.fn(),
    stop: vi.fn(),
    message: vi.fn(),
    clear: vi.fn(),
  })),
  formatFileSize: vi.fn((size: number) => `${size} bytes`),
}))

// Test CID constants (defined after vi.mock calls due to hoisting)
const TEST_FILE_CID = 'bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi'
const TEST_PIECE_CID = 'bafkzcibtest1234567890'
const TEST_CAR_CONTENT = Buffer.from('mock-car-data')

describe('resolvePrivate', () => {
  it.each([
    [{}, false, false],
    [{}, true, true],
    [{ private: true }, false, true],
    [{ public: true }, true, false],
    [{ private: true }, true, true],
    [{ public: true }, false, false],
  ])('flags %o with login --private-uploads %s: private is %s', (flags, privateByDefault, expected) => {
    expect(resolvePrivate(flags, privateByDefault)).toBe(expected)
  })

  it('refuses --private with --public', () => {
    expect(() => resolvePrivate({ private: true, public: true }, false)).toThrow(
      'Choose --private or --public, not both'
    )
  })
})

describe('Add Command', () => {
  const testDir = join(process.cwd(), 'test-add-files')
  const testFile = join(testDir, 'test.bin')
  // Use random bytes to avoid deduplication and ensure multi-block CAR (>1MiB)
  const testContent = randomBytes(1024 * 1024 * 1.5) // 1.5MB of random data

  beforeEach(async () => {
    // Create test directory and file
    await mkdir(testDir, { recursive: true })
    await writeFile(testFile, testContent)
    await writeFile(join(process.cwd(), mockCarPath), TEST_CAR_CONTENT)
  })

  afterEach(async () => {
    // Clean up test directory
    await rm(testDir, { recursive: true, force: true })
    vi.clearAllMocks()
    const { isSessionKeyMode } = await import('../../core/synapse/index.js')
    vi.mocked(isSessionKeyMode).mockReturnValue(false)
  })

  describe('runAdd command', () => {
    const sessionAuth = () => ({
      filePath: testFile,
      walletAddress: '0x1234567890123456789012345678901234567890',
      sessionKey: `0x${'11'.repeat(32)}`,
      rpcUrl: 'wss://test.rpc.url',
    })

    it('with a session key, checks funds on the size estimate before packing and again on the CAR size', async () => {
      const { isSessionKeyMode } = await import('../../core/synapse/index.js')
      const { assertUploadFunds } = await import('../../common/funds-preflight.js')
      const { createCarFromPath } = await import('../../core/unixfs/index.js')
      vi.mocked(isSessionKeyMode).mockReturnValue(true)

      await runAdd(sessionAuth())

      expect(vi.mocked(createCarFromPath)).toHaveBeenCalledTimes(1)
      const packedAt = vi.mocked(createCarFromPath).mock.invocationCallOrder[0]
      const [beforePacking, afterPacking] = vi.mocked(assertUploadFunds).mock.invocationCallOrder
      expect(beforePacking).toBeLessThan(packedAt as number)
      expect(afterPacking).toBeGreaterThan(packedAt as number)
      // 1024 is the stubbed estimate; the second call carries the packed CAR's size.
      expect(vi.mocked(assertUploadFunds).mock.calls[0]?.[1]).toBe(1024)
      expect(vi.mocked(assertUploadFunds).mock.calls[1]?.[1]).toBe(TEST_CAR_CONTENT.length)
    })

    it('with a session key, --auto-fund is not attempted: the funds check runs instead', async () => {
      const { isSessionKeyMode } = await import('../../core/synapse/index.js')
      const { assertUploadFunds } = await import('../../common/funds-preflight.js')
      const { performAutoFunding } = await import('../../common/upload-flow.js')
      vi.mocked(isSessionKeyMode).mockReturnValue(true)

      await runAdd({ ...sessionAuth(), autoFund: true })

      expect(vi.mocked(assertUploadFunds)).toHaveBeenCalledTimes(2)
      expect(vi.mocked(performAutoFunding)).not.toHaveBeenCalled()
    })

    it('with a session key, packs nothing when the funds check refuses', async () => {
      const { isSessionKeyMode } = await import('../../core/synapse/index.js')
      const { assertUploadFunds } = await import('../../common/funds-preflight.js')
      const { createCarFromPath } = await import('../../core/unixfs/index.js')
      vi.mocked(isSessionKeyMode).mockReturnValue(true)
      vi.mocked(assertUploadFunds).mockRejectedValueOnce(new Error("Account can't pay for this upload"))

      await expect(runAdd(sessionAuth())).rejects.toThrow("Account can't pay")
      expect(vi.mocked(createCarFromPath)).not.toHaveBeenCalled()
    })

    it('should successfully add a file (no directory wrapper)', async () => {
      const result = (await runAdd({
        filePath: testFile,
        privateKey: 'test-private-key',
        rpcUrl: 'wss://test.rpc.url',
      })) as AddResult

      // Verify the result structure (multi-copy format)
      expect(result).toMatchObject({
        filePath: testFile,
        fileSize: expect.any(Number),
        rootCid: TEST_FILE_CID,
        pieceCid: TEST_PIECE_CID,
        size: 1024,
      })
      expect(result.copies).toHaveLength(1)
      expect(result.copies[0]?.role).toBe('primary')
      expect(result.failedAttempts).toHaveLength(0)

      const { createCarFromPath } = await import('../../core/unixfs/index.js')
      expect(vi.mocked(createCarFromPath)).toHaveBeenCalledWith(
        testFile,
        expect.objectContaining({
          logger: expect.any(Object),
        })
      )

      const { performUpload } = await import('../../common/upload-flow.js')
      const uploadData = vi.mocked(performUpload).mock.calls[0]?.[1]
      const uploadOptions = vi.mocked(performUpload).mock.calls[0]?.[3]
      expect(uploadData).toBeInstanceOf(ReadableStream)
      expect(uploadOptions?.fileSize).toBe(TEST_CAR_CONTENT.length)
    })

    it('routes the source basename into piece metadata under "name"', async () => {
      await runAdd({
        filePath: testFile,
        privateKey: 'test-private-key',
        rpcUrl: 'wss://test.rpc.url',
      })

      const { performUpload } = await import('../../common/upload-flow.js')
      expect(vi.mocked(performUpload)).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        expect.anything(),
        expect.objectContaining({
          pieceMetadata: expect.objectContaining({ name: 'test.bin' }),
        })
      )
    })

    it('plain add asks for IPFS-indexed, non-encrypted data sets by default', async () => {
      await runAdd({ filePath: testFile, privateKey: 'test-private-key', rpcUrl: 'wss://test.rpc.url' })

      const { performUpload, resolveUploadTargets } = await import('../../common/upload-flow.js')
      const targetOptions = vi.mocked(resolveUploadTargets).mock.calls[0]?.[2]
      expect(targetOptions?.ipfsIndexing).toBe(true)
      expect(targetOptions).not.toHaveProperty('requiredMetadata')
      expect(vi.mocked(performUpload).mock.calls[0]?.[3]).toMatchObject({ ipfsIndexing: true })
    })

    it('plain add with --no-ipfs leaves IPFS indexing off and skips the IPNI wait', async () => {
      await runAdd({ filePath: testFile, privateKey: 'test-private-key', rpcUrl: 'wss://test.rpc.url', ipfs: false })

      const { performUpload, resolveUploadTargets } = await import('../../common/upload-flow.js')
      expect(vi.mocked(resolveUploadTargets).mock.calls[0]?.[2]?.ipfsIndexing).toBe(false)
      expect(vi.mocked(performUpload).mock.calls[0]?.[3]).toMatchObject({
        ipfsIndexing: false,
        skipIpniVerification: true,
      })
    })

    it('preserves user-supplied name over the derived basename', async () => {
      await runAdd({
        filePath: testFile,
        privateKey: 'test-private-key',
        rpcUrl: 'wss://test.rpc.url',
        pieceMetadata: { name: 'custom-name.bin' },
      })

      const { performUpload } = await import('../../common/upload-flow.js')
      expect(vi.mocked(performUpload)).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        expect.anything(),
        expect.objectContaining({
          pieceMetadata: expect.objectContaining({ name: 'custom-name.bin' }),
        })
      )
    })

    it('passes metadata options through to upload', async () => {
      await runAdd({
        filePath: testFile,
        privateKey: 'test-private-key',
        rpcUrl: 'wss://test.rpc.url',
        pieceMetadata: { region: 'us-west', note: '' },
        dataSetMetadata: { purpose: 'erc8004' },
      })
      const { initializeSynapse } = await import('../../core/synapse/index.js')
      const { performUpload } = await import('../../common/upload-flow.js')

      expect(vi.mocked(initializeSynapse)).toHaveBeenCalledWith(
        expect.objectContaining({
          dataSetMetadata: { purpose: 'erc8004' },
          requiredPermissions: [CreateDataSetPermission, AddPiecesPermission],
        }),
        expect.anything()
      )

      // pieceMetadata goes through to performUpload
      expect(vi.mocked(performUpload)).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        expect.anything(),
        expect.objectContaining({
          pieceMetadata: { region: 'us-west', note: '', name: 'test.bin' },
          metadata: { purpose: 'erc8004' },
        })
      )
    })

    it('passes data set selection options to performUpload', async () => {
      await runAdd({
        filePath: testFile,
        privateKey: 'test-private-key',
        rpcUrl: 'wss://test.rpc.url',
        dataSetIds: ['123'],
      })

      const { performUpload } = await import('../../common/upload-flow.js')

      // --data-set-id is parsed and passed through to performUpload
      expect(vi.mocked(performUpload)).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        expect.anything(),
        expect.objectContaining({
          dataSetIds: [123n],
          copies: 1,
        })
      )
    })

    it('routes --data-set-metadata through resolveUploadTargets to performUpload', async () => {
      const { resolveUploadTargets, performUpload } = await import('../../common/upload-flow.js')
      vi.mocked(resolveUploadTargets).mockResolvedValueOnce({ dataSetIds: [13260n, 13261n] })

      await runAdd({
        filePath: testFile,
        privateKey: 'test-private-key',
        rpcUrl: 'wss://test.rpc.url',
        dataSetMetadata: { source: 'storacha-migration', 'space-did': 'did:key:abc' },
      })

      expect(vi.mocked(resolveUploadTargets)).toHaveBeenCalledWith(
        expect.anything(),
        expect.any(Object),
        expect.objectContaining({ dataSetMetadata: { source: 'storacha-migration', 'space-did': 'did:key:abc' } })
      )
      expect(vi.mocked(performUpload)).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        expect.anything(),
        expect.objectContaining({ dataSetIds: [13260n, 13261n] })
      )
      const lastCall = vi.mocked(performUpload).mock.calls.at(-1)
      expect(lastCall?.[3]).not.toHaveProperty('metadata')
    })

    it('routes data set IDs from resolveUploadTargets to performUpload when no targeting is given', async () => {
      const { resolveUploadTargets, performUpload } = await import('../../common/upload-flow.js')
      vi.mocked(resolveUploadTargets).mockResolvedValueOnce({ dataSetIds: [7n, 9n] })

      await runAdd({
        filePath: testFile,
        privateKey: 'test-private-key',
        rpcUrl: 'wss://test.rpc.url',
      })

      expect(vi.mocked(resolveUploadTargets)).toHaveBeenCalledWith(
        expect.anything(),
        expect.any(Object),
        expect.objectContaining({ withCDN: false })
      )
      expect(vi.mocked(performUpload)).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        expect.anything(),
        expect.objectContaining({ dataSetIds: [7n, 9n], copies: 2 })
      )
    })

    it('hands explicit --data-set-id targeting to resolveUploadTargets', async () => {
      await runAdd({
        filePath: testFile,
        privateKey: 'test-private-key',
        rpcUrl: 'wss://test.rpc.url',
        dataSetIds: ['123'],
      })

      const { resolveUploadTargets } = await import('../../common/upload-flow.js')
      expect(vi.mocked(resolveUploadTargets)).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ dataSetIds: [123n] }),
        expect.any(Object)
      )
    })

    it('passes upload targeting options through to auto-funding', async () => {
      await runAdd({
        filePath: testFile,
        privateKey: 'test-private-key',
        rpcUrl: 'wss://test.rpc.url',
        autoFund: true,
        providerIds: ['7', '8'],
        dataSetMetadata: { purpose: 'erc8004' },
      })

      const { performAutoFunding } = await import('../../common/upload-flow.js')

      expect(vi.mocked(performAutoFunding)).toHaveBeenCalledWith(
        expect.anything(),
        expect.any(Number),
        expect.anything(),
        expect.objectContaining({
          providerIds: [7n, 8n],
          copies: 2,
          metadata: { purpose: 'erc8004' },
        })
      )
    })

    it('should reject when file does not exist', async () => {
      const mockExit = vi.spyOn(process, 'exit')

      await expect(
        runAdd({
          filePath: '/non/existent/file.txt',
          privateKey: 'test-key',
        })
      ).rejects.toThrow('Path not found')

      expect(mockExit).not.toHaveBeenCalled()
      mockExit.mockRestore()
    })

    it('should reject when private key is missing', async () => {
      const mockExit = vi.spyOn(process, 'exit')

      await expect(
        runAdd({
          filePath: testFile,
          // No private key
        })
      ).rejects.toThrow()

      expect(mockExit).not.toHaveBeenCalled()
      mockExit.mockRestore()
    })

    it('passes filbeamUrl to displayUploadResults when withCDN is true and chain.filbeam is set', async () => {
      await runAdd({
        filePath: testFile,
        privateKey: 'test-private-key',
        rpcUrl: 'wss://test.rpc.url',
        egressProvider: 'beam',
      })
      const { displayUploadResults } = await import('../../common/upload-flow.js')
      expect(vi.mocked(displayUploadResults)).toHaveBeenCalledWith(
        expect.anything(),
        'Add',
        expect.anything(),
        expect.anything(),
        expect.objectContaining({
          filbeamUrl: expect.stringMatching(
            /^https:\/\/0x[0-9a-fA-F]+\.calibration\.filbeam\.io\/bafkzcibtest1234567890$/
          ),
        })
      )
    })

    it('omits egress arg to displayUploadResults when withCDN is false', async () => {
      await runAdd({
        filePath: testFile,
        privateKey: 'test-private-key',
        rpcUrl: 'wss://test.rpc.url',
        egressProvider: 'none',
      })
      const { displayUploadResults } = await import('../../common/upload-flow.js')
      const calls = vi.mocked(displayUploadResults).mock.calls
      const last = calls[calls.length - 1]
      expect(last?.[4]).toBeUndefined()
    })

    it('omits egress arg when chain.filbeam is null (devnet)', async () => {
      const { initializeSynapse } = await import('../../core/synapse/index.js')
      vi.mocked(initializeSynapse).mockImplementationOnce(async (config: any) => {
        if (config.privateKey == null) throw new Error('auth required')
        return {
          chain: { name: 'devnet', id: 31337, filbeam: null },
          client: { account: { address: '0x1234567890123456789012345678901234567890' } },
          storage: { upload: vi.fn(), findDataSets: mockFindDataSets },
        } as any
      })
      await runAdd({
        filePath: testFile,
        privateKey: 'test-private-key',
        rpcUrl: 'wss://test.rpc.url',
        egressProvider: 'beam',
      })
      const { displayUploadResults } = await import('../../common/upload-flow.js')
      const calls = vi.mocked(displayUploadResults).mock.calls
      const last = calls[calls.length - 1]
      expect(last?.[4]).toBeUndefined()
    })

    describe('dry-run', () => {
      it('returns AddDryRunResult and skips upload, funding, and payment validation', async () => {
        const result = (await runAdd({
          filePath: testFile,
          privateKey: 'test-private-key',
          rpcUrl: 'wss://test.rpc.url',
          dryRun: true,
        })) as AddDryRunResult

        expect(result).toMatchObject({
          dryRun: true,
          filePath: testFile,
          fileSize: expect.any(Number),
          rootCid: TEST_FILE_CID,
          requestedCopies: 2,
          newDataSetCount: 0,
          costs: expect.objectContaining({ ready: true }),
        })

        const { performUpload, performAutoFunding, validatePaymentSetup } = await import('../../common/upload-flow.js')
        expect(vi.mocked(performUpload)).not.toHaveBeenCalled()
        expect(vi.mocked(performAutoFunding)).not.toHaveBeenCalled()
        expect(vi.mocked(validatePaymentSetup)).not.toHaveBeenCalled()
      })

      it('passes copies to estimateUploadCost', async () => {
        await runAdd({
          filePath: testFile,
          privateKey: 'test-private-key',
          rpcUrl: 'wss://test.rpc.url',
          dryRun: true,
          copies: 3,
        })

        const { estimateUploadCost } = await import('../../core/payments/index.js')
        expect(vi.mocked(estimateUploadCost)).toHaveBeenCalledWith(
          expect.anything(),
          expect.any(Number),
          expect.objectContaining({ copies: 3 })
        )
      })

      it('passes providerIds to estimateUploadCost', async () => {
        await runAdd({
          filePath: testFile,
          privateKey: 'test-private-key',
          rpcUrl: 'wss://test.rpc.url',
          dryRun: true,
          providerIds: ['7', '8'],
        })

        const { estimateUploadCost } = await import('../../core/payments/index.js')
        expect(vi.mocked(estimateUploadCost)).toHaveBeenCalledWith(
          expect.anything(),
          expect.any(Number),
          expect.objectContaining({ providerIds: [7n, 8n] })
        )
      })

      it('passes dataSetIds to estimateUploadCost', async () => {
        await runAdd({
          filePath: testFile,
          privateKey: 'test-private-key',
          rpcUrl: 'wss://test.rpc.url',
          dryRun: true,
          dataSetIds: ['123', '456'],
        })

        const { estimateUploadCost } = await import('../../core/payments/index.js')
        expect(vi.mocked(estimateUploadCost)).toHaveBeenCalledWith(
          expect.anything(),
          expect.any(Number),
          expect.objectContaining({ dataSetIds: [123n, 456n] })
        )
      })

      it('passes withCDN to estimateUploadCost based on egressProvider', async () => {
        await runAdd({
          filePath: testFile,
          privateKey: 'test-private-key',
          rpcUrl: 'wss://test.rpc.url',
          dryRun: true,
          egressProvider: 'none',
        })

        const { estimateUploadCost } = await import('../../core/payments/index.js')
        expect(vi.mocked(estimateUploadCost)).toHaveBeenCalledWith(
          expect.anything(),
          expect.any(Number),
          expect.objectContaining({ withCDN: false })
        )
      })
    })
  })

  describe('runAddFromCli egress glue', () => {
    it('defaults to no egress (withCDN unset) when --egress-provider is omitted', async () => {
      await runAddFromCli(testFile, { privateKey: 'test-private-key', rpcUrl: 'wss://test.rpc.url' })
      const { initializeSynapse } = await import('../../core/synapse/index.js')
      const calls = vi.mocked(initializeSynapse).mock.calls
      const lastConfig = calls[calls.length - 1]?.[0] as { withCDN?: boolean }
      expect(lastConfig.withCDN).toBeUndefined()
    })

    it('opts in (withCDN: true) when --egress-provider beam is passed', async () => {
      await runAddFromCli(testFile, {
        privateKey: 'test-private-key',
        rpcUrl: 'wss://test.rpc.url',
        egressProvider: 'beam',
      })
      const { initializeSynapse } = await import('../../core/synapse/index.js')
      expect(vi.mocked(initializeSynapse)).toHaveBeenCalledWith(
        expect.objectContaining({ withCDN: true }),
        expect.anything()
      )

      // Reuse is gated on the same flag: with beam requested, only CDN-enabled
      // data sets qualify, so the egress request is never silently dropped.
      const { resolveUploadTargets } = await import('../../common/upload-flow.js')
      expect(vi.mocked(resolveUploadTargets)).toHaveBeenCalledWith(
        expect.anything(),
        expect.any(Object),
        expect.objectContaining({ withCDN: true })
      )
    })

    it('opts out (withCDN unset) when --egress-provider none is passed', async () => {
      await runAddFromCli(testFile, {
        privateKey: 'test-private-key',
        rpcUrl: 'wss://test.rpc.url',
        egressProvider: 'none',
      })
      const { initializeSynapse } = await import('../../core/synapse/index.js')
      const calls = vi.mocked(initializeSynapse).mock.calls
      const lastConfig = calls[calls.length - 1]?.[0] as { withCDN?: boolean }
      expect(lastConfig.withCDN).toBeUndefined()
    })
  })

  describe('--encrypt', () => {
    // The well-known Anvil development keys #0 and #1, as in Keysmith's pinned vectors.
    const OWNER = privateKeyToAccount('0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80')
    const STRANGER = privateKeyToAccount('0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d')
    const VECTOR_GROUP_KEY = '0x00112233445566778899aabbccddeeff'
    const VECTOR_COMMITMENT = 'v2.577089220f63dc662b4fc4a60abe1b48'
    // defaultGroupKeyId(OWNER), cross-checked with @noble/hashes keccak_256 and `cast keccak`.
    const OWNER_DEFAULT_GROUP_KEY = '0x02ca08cf7e0222c8432adc159232b7eb'
    const GRANT_GROUP_KEY = OWNER_DEFAULT_GROUP_KEY
    const STRANGER_KEY_HEX = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d'
    const auth = { privateKey: 'test-private-key', rpcUrl: 'wss://test.rpc.url' }

    let packed: { path: string; bytes: Buffer } | undefined
    const packedFile = () => {
      if (packed == null) throw new Error('nothing was packed')
      return packed
    }

    let baseInit: (...args: any[]) => any
    beforeEach(async () => {
      packed = undefined
      mockListDataSets.mockResolvedValue([])
      const { createCarFromPath } = await import('../../core/unixfs/index.js')
      const original = vi.mocked(createCarFromPath).getMockImplementation() as typeof createCarFromPath
      vi.mocked(createCarFromPath).mockImplementationOnce(async (path, options) => {
        packed = { path, bytes: await readFile(path) }
        return original(path, options)
      })
      // The owner wallet signs for the group key, so the client account must be a real signer.
      const { initializeSynapse } = await import('../../core/synapse/index.js')
      baseInit = vi.mocked(initializeSynapse).getMockImplementation() as typeof baseInit
      vi.mocked(initializeSynapse).mockImplementation(async (config: any, logger: any) => {
        const synapse = await baseInit(config, logger)
        return { ...synapse, client: { account: OWNER } }
      })
    })

    const scratch: string[] = []
    afterEach(async () => {
      const { initializeSynapse } = await import('../../core/synapse/index.js')
      vi.mocked(initializeSynapse).mockImplementation(baseInit)
      vi.restoreAllMocks()
      for (const dir of scratch.splice(0)) await rm(dir, { recursive: true, force: true })
    })

    // Decrypt the packed envelope the way `filecoin-pin decrypt` does and return the single child it restores.
    async function decrypt(bytes: Uint8Array, account = OWNER) {
      const { appMetadata, contentType } = await fee.parse(new Uint8Array(bytes))
      const dir = await mkdtemp(join(tmpdir(), 'filecoin-pin-add-test-'))
      scratch.push(dir)
      const envelope = join(dir, 'encrypted.fee')
      await writeFile(envelope, bytes)
      const outDir = join(dir, 'out')
      await decryptToDirectory(envelope, outDir, ownerKeyResolver(account))
      const [name] = await readdir(outDir)
      if (name == null) throw new Error('nothing was restored')
      const restored = join(outDir, name)
      return {
        appMetadata,
        contentType,
        name,
        restored,
        plaintext: await readFile(restored).catch(() => Buffer.alloc(0)),
      }
    }

    it('uploads an envelope the owner wallet decrypts back to the file, by name', async () => {
      await runAdd({ ...auth, filePath: testFile, encrypt: true })

      const { plaintext, name, contentType } = await decrypt(packedFile().bytes)
      expect(packedFile().bytes.includes(testContent.subarray(0, 64))).toBe(false)
      expect(name).toBe('test.bin')
      expect(plaintext.equals(testContent)).toBe(true)
      expect(contentType).toBe('application/vnd.ipld.car')
    })

    it('cannot be read with another wallet', async () => {
      await runAdd({ ...auth, filePath: testFile, encrypt: true })

      await expect(decrypt(packedFile().bytes, STRANGER)).rejects.toThrow(/belongs to/)
    })

    it('records exactly the Keysmith labels in appMetadata', async () => {
      await runAdd({ ...auth, filePath: testFile, encrypt: true })

      const { appMetadata } = await decrypt(packedFile().bytes)
      expect({ ...appMetadata }).toEqual({
        'foc/v': 2,
        'foc/own': OWNER.address.toLowerCase(),
        'foc/gkid': expect.stringMatching(/^0x[0-9a-f]{32}$/),
        'foc/salt': expect.stringMatching(/^0x[0-9a-f]{32}$/),
      })
    })

    it('tags the data sets it writes to with foc/enc, the group key id and commitment', async () => {
      await runAdd({ ...auth, filePath: testFile, encrypt: true })

      const { resolveUploadTargets } = await import('../../common/upload-flow.js')
      const { appMetadata } = await fee.parse(new Uint8Array(packedFile().bytes))
      expect(vi.mocked(resolveUploadTargets).mock.calls[0]?.[2]).toMatchObject({
        ipfsIndexing: true,
        requiredMetadata: {
          'foc/enc': '1',
          'foc/gkid': appMetadata?.['foc/gkid'],
          'foc/kc': expect.stringMatching(/^v2\.[0-9a-f]{32}$/),
          withIPFSIndexing: '',
        },
      })
    })

    const groupKeySet = (dataSetId: bigint, metadata: Record<string, string>) => ({
      dataSetId,
      isLive: true,
      metadata: { 'foc/enc': '1', 'foc/gkid': VECTOR_GROUP_KEY, 'foc/kc': VECTOR_COMMITMENT, ...metadata },
    })
    const OTHER_GROUP_KEY = `0x${'ab'.repeat(16)}`

    it('reuses the group key an existing data set records, after checking its commitment', async () => {
      mockListDataSets.mockResolvedValue([groupKeySet(7n, {})])

      await runAdd({ ...auth, filePath: testFile, encrypt: true })

      const { appMetadata } = await fee.parse(new Uint8Array(packedFile().bytes))
      expect(appMetadata?.['foc/gkid']).toBe(VECTOR_GROUP_KEY)
      const { resolveUploadTargets } = await import('../../common/upload-flow.js')
      expect(vi.mocked(resolveUploadTargets).mock.calls[0]?.[2]).toMatchObject({
        requiredMetadata: { 'foc/gkid': VECTOR_GROUP_KEY, 'foc/kc': VECTOR_COMMITMENT },
      })
    })

    it('stops when the recorded commitment does not match this wallet', async () => {
      mockListDataSets.mockResolvedValue([groupKeySet(7n, { 'foc/kc': `v2.${'0'.repeat(32)}` })])

      await expect(runAdd({ ...auth, filePath: testFile, encrypt: true })).rejects.toThrow(/commitment/)
      expect(packed).toBeUndefined()
    })

    it('with two group keys, uses the one holding the oldest data set', async () => {
      mockListDataSets.mockResolvedValue([
        groupKeySet(9n, { 'foc/gkid': OTHER_GROUP_KEY, 'foc/kc': `v2.${'0'.repeat(32)}` }),
        groupKeySet(12n, {}),
        groupKeySet(3n, {}),
      ])

      await runAdd({ ...auth, filePath: testFile, encrypt: true })

      const { appMetadata } = await fee.parse(new Uint8Array(packedFile().bytes))
      expect(appMetadata?.['foc/gkid']).toBe(VECTOR_GROUP_KEY)
    })

    it('skips a group key whose data sets disagree on foc/kc, and uses the next oldest', async () => {
      mockListDataSets.mockResolvedValue([
        groupKeySet(2n, { 'foc/gkid': OTHER_GROUP_KEY }),
        groupKeySet(4n, { 'foc/gkid': OTHER_GROUP_KEY, 'foc/kc': `v2.${'0'.repeat(32)}` }),
        groupKeySet(8n, {}),
      ])

      await runAdd({ ...auth, filePath: testFile, encrypt: true })

      const { appMetadata } = await fee.parse(new Uint8Array(packedFile().bytes))
      expect(appMetadata?.['foc/gkid']).toBe(VECTOR_GROUP_KEY)
    })

    it('uses the default group key when the only one recorded is not foc/enc "1"', async () => {
      mockListDataSets.mockResolvedValue([groupKeySet(7n, { 'foc/enc': '2' })])

      await runAdd({ ...auth, filePath: testFile, encrypt: true })

      const { appMetadata } = await fee.parse(new Uint8Array(packedFile().bytes))
      expect(appMetadata?.['foc/gkid']).toBe(OWNER_DEFAULT_GROUP_KEY)
    })

    it('with no group key on chain, writes under the default group key id derived from the owner', async () => {
      await runAdd({ ...auth, filePath: testFile, encrypt: true })

      const { appMetadata } = await fee.parse(new Uint8Array(packedFile().bytes))
      expect(appMetadata?.['foc/gkid']).toBe(OWNER_DEFAULT_GROUP_KEY)
      const { performUpload, resolveUploadTargets } = await import('../../common/upload-flow.js')
      expect(vi.mocked(resolveUploadTargets).mock.calls[0]?.[2]).toMatchObject({
        requiredMetadata: { 'foc/enc': '1', 'foc/gkid': OWNER_DEFAULT_GROUP_KEY },
      })
      expect(vi.mocked(performUpload).mock.calls[0]?.[3]).toMatchObject({ encrypted: true })
    })

    it('stops when the default group key is on chain but its data sets disagree on foc/kc', async () => {
      mockListDataSets.mockResolvedValue([
        groupKeySet(2n, { 'foc/gkid': OWNER_DEFAULT_GROUP_KEY }),
        groupKeySet(4n, { 'foc/gkid': OWNER_DEFAULT_GROUP_KEY, 'foc/kc': `v2.${'0'.repeat(32)}` }),
      ])

      await expect(runAdd({ ...auth, filePath: testFile, encrypt: true })).rejects.toThrow(
        /default group key 0x02ca08cf7e0222c8432adc159232b7eb .*data sets 2, 4/
      )
      expect(packed).toBeUndefined()
    })

    it('does not treat a mixed-case lookalike of the default group key as the default', async () => {
      const lookalike = `0x${OWNER_DEFAULT_GROUP_KEY.slice(2).toUpperCase()}`
      mockListDataSets.mockResolvedValue([
        groupKeySet(2n, { 'foc/gkid': lookalike }),
        groupKeySet(4n, { 'foc/gkid': lookalike, 'foc/kc': `v2.${'0'.repeat(32)}` }),
      ])

      await runAdd({ ...auth, filePath: testFile, encrypt: true })

      const { appMetadata } = await fee.parse(new Uint8Array(packedFile().bytes))
      expect(appMetadata?.['foc/gkid']).toBe(OWNER_DEFAULT_GROUP_KEY)
    })

    describe('oldestValidGroupKey', () => {
      const summaries = (...sets: ReturnType<typeof groupKeySet>[]) => sets as unknown as DataSetSummary[]
      const OTHER_COMMITMENT = `v2.${'0'.repeat(32)}`

      it('returns the canonical group key holding the oldest data set', () => {
        const dataSets = summaries(groupKeySet(5n, { 'foc/gkid': OTHER_GROUP_KEY }), groupKeySet(3n, {}))
        expect(oldestValidGroupKey(dataSets)).toEqual({ groupKeyId: VECTOR_GROUP_KEY, commitment: VECTOR_COMMITMENT })
      })

      it('skips a mixed-case id rather than merging it with its lowercase form', () => {
        const dataSets = summaries(
          groupKeySet(1n, {
            'foc/gkid': OTHER_GROUP_KEY.toUpperCase().replace('0X', '0x'),
            'foc/kc': OTHER_COMMITMENT,
          }),
          groupKeySet(5n, { 'foc/gkid': OTHER_GROUP_KEY })
        )
        expect(oldestValidGroupKey(dataSets)).toEqual({ groupKeyId: OTHER_GROUP_KEY, commitment: VECTOR_COMMITMENT })
      })

      it.each([
        ['too short', '0xabcd'],
        ['too long', `0x${'ab'.repeat(17)}`],
        ['not hex', `0x${'zz'.repeat(16)}`],
        ['missing 0x', 'ab'.repeat(16)],
        ['uppercase 0X', `0X${'ab'.repeat(16)}`],
      ])('skips and logs a %s id when it holds the oldest data set', (_label, groupKeyId) => {
        const warn = vi.fn()
        const dataSets = summaries(groupKeySet(1n, { 'foc/gkid': groupKeyId }), groupKeySet(9n, {}))

        expect(oldestValidGroupKey(dataSets, { warn } as unknown as Logger)).toEqual({
          groupKeyId: VECTOR_GROUP_KEY,
          commitment: VECTOR_COMMITMENT,
        })
        expect(warn).toHaveBeenCalledWith(
          { event: 'group-key.skipped', groupKeyId, dataSetIds: ['1'] },
          expect.stringMatching(/not 0x and 32 lowercase hex/)
        )
      })
    })

    describe('defaultGroupKeyId', () => {
      it('matches the pinned vector for Anvil #0', () => {
        expect(OWNER.address).toBe('0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266')
        expect(defaultGroupKeyId(OWNER.address)).toBe(OWNER_DEFAULT_GROUP_KEY)
        // Same formula through a different encoding path: abi.encodePacked(string, address).
        const packedPreimage = encodePacked(['string', 'address'], ['filecoin/default-group-key', OWNER.address])
        expect(slice(keccak256(packedPreimage), 0, 16)).toBe(OWNER_DEFAULT_GROUP_KEY)
      })

      it('is the same for the same owner, in any letter case', () => {
        expect(defaultGroupKeyId(OWNER.address.toLowerCase() as `0x${string}`)).toBe(OWNER_DEFAULT_GROUP_KEY)
        expect(defaultGroupKeyId(`0x${OWNER.address.slice(2).toUpperCase()}`)).toBe(OWNER_DEFAULT_GROUP_KEY)
      })

      it('rejects a value that is not an address', () => {
        expect(() => defaultGroupKeyId('0x1234')).toThrow(/Not an address/)
      })
    })

    it('with --no-ipfs, targets data sets without withIPFSIndexing and skips the IPNI wait', async () => {
      await runAdd({ ...auth, filePath: testFile, encrypt: true, ipfs: false })

      const { performUpload, resolveUploadTargets } = await import('../../common/upload-flow.js')
      const targetOptions = vi.mocked(resolveUploadTargets).mock.calls[0]?.[2]
      expect(targetOptions?.ipfsIndexing).toBe(false)
      expect(targetOptions?.requiredMetadata).not.toHaveProperty('withIPFSIndexing')
      expect(targetOptions?.requiredMetadata).toMatchObject({ 'foc/enc': '1' })
      expect(vi.mocked(performUpload).mock.calls[0]?.[3]).toMatchObject({
        ipfsIndexing: false,
        skipIpniVerification: true,
      })
    })

    describe('--private', () => {
      it('encrypts without --encrypt', async () => {
        await runAdd({ ...auth, filePath: testFile, private: true })

        const { plaintext } = await decrypt(packedFile().bytes)
        expect(plaintext.equals(testContent)).toBe(true)
      })

      it('prints no /piece/ URL, and the get command that reads it back', async () => {
        const { log } = await import('../../utils/cli-logger.js')
        const lines = vi.spyOn(log, 'line')
        const { displayUploadResults } = await import('../../common/upload-flow.js')

        const result = await runAdd({ ...auth, filePath: testFile, private: true })

        const shown = vi.mocked(displayUploadResults).mock.calls.at(-1)?.[0] as { copies: { retrievalUrl: string }[] }
        expect(shown.copies.map((copy) => copy.retrievalUrl)).toEqual([''])
        expect(lines.mock.calls.map(([text]) => String(text))).toContain(
          `  Read it back: filecoin-pin get ${result.rootCid}`
        )
      })

      it('requires read=restricted next to the owner group key on every data set', async () => {
        await runAdd({ ...auth, filePath: testFile, private: true })

        const { resolveUploadTargets } = await import('../../common/upload-flow.js')
        expect(vi.mocked(resolveUploadTargets).mock.calls[0]?.[2]?.requiredMetadata).toEqual({
          'foc/enc': '1',
          'foc/gkid': OWNER_DEFAULT_GROUP_KEY,
          'foc/kc': expect.stringMatching(/^v2\.[0-9a-f]{32}$/),
          read: 'restricted',
          withIPFSIndexing: '',
        })
      })

      it.each([
        ['private', {}, 'restricted'],
        ['private', { public: true }, undefined],
        ['public', {}, undefined],
      ])('from the CLI with FILECOIN_PIN_UPLOADS=%s and %j, uploads with read=%s', async (value, flags, read) => {
        vi.stubEnv('FILECOIN_PIN_UPLOADS', value)
        try {
          await runAddFromCli(testFile, { ...auth, ...flags })
        } finally {
          vi.unstubAllEnvs()
        }

        const { resolveUploadTargets } = await import('../../common/upload-flow.js')
        expect(vi.mocked(resolveUploadTargets).mock.calls[0]?.[2]?.requiredMetadata?.read).toBe(read)
      })

      it('skips the IPNI wait, as private pieces are not announced in a form it reads', async () => {
        await runAdd({ ...auth, filePath: testFile, private: true })

        const { performUpload } = await import('../../common/upload-flow.js')
        expect(vi.mocked(performUpload).mock.calls[0]?.[3]).toMatchObject({ skipIpniVerification: true })
      })

      it('with --no-ipfs, prints the get command that reads it back by its piece', async () => {
        const { log } = await import('../../utils/cli-logger.js')
        const lines = vi.spyOn(log, 'line')

        const result = await runAdd({ ...auth, filePath: testFile, private: true, ipfs: false })

        expect('pieceCid' in result && result.pieceCid).toBeTruthy()
        expect(lines.mock.calls.map(([text]) => String(text))).toContain(
          `  Read it back: filecoin-pin get ${result.rootCid} --piece ${'pieceCid' in result ? result.pieceCid : ''}`
        )
      })

      it('with --no-ipfs, requires read=restricted but not withIPFSIndexing', async () => {
        await runAdd({ ...auth, filePath: testFile, private: true, ipfs: false })

        const { resolveUploadTargets } = await import('../../common/upload-flow.js')
        const targetOptions = vi.mocked(resolveUploadTargets).mock.calls[0]?.[2]
        expect(targetOptions?.ipfsIndexing).toBe(false)
        expect(targetOptions?.requiredMetadata).not.toHaveProperty('withIPFSIndexing')
        expect(targetOptions?.requiredMetadata).toMatchObject({ 'foc/enc': '1', read: 'restricted' })
      })

      it.each([
        [{ dataSetMetadata: { read: 'restricted' } }, /--data-set-metadata cannot set read/],
        [{ egressProvider: 'beam' as const }, /--private can't be used with --egress-provider beam/],
      ])('refuses %o before signing or uploading', async (flags, message) => {
        const signTypedData = vi.spyOn(OWNER, 'signTypedData')
        const { performUpload, resolveUploadTargets } = await import('../../common/upload-flow.js')
        await expect(runAdd({ ...auth, filePath: testFile, private: true, ...flags })).rejects.toThrow(message)
        expect(signTypedData).not.toHaveBeenCalled()
        expect(resolveUploadTargets).not.toHaveBeenCalled()
        expect(performUpload).not.toHaveBeenCalled()
      })

      it('with --get-share-link, prints a link that carries the right to fetch it, and its providers', async () => {
        const PIECE = 'bafkzcibcgmcfzo4vnay2rysh5udpp4ut7lprug3enpwikqvmnjgnekjjcnrwsjy'
        const { performUpload } = await import('../../common/upload-flow.js')
        vi.mocked(performUpload).mockResolvedValueOnce({
          pieceCid: PIECE,
          size: 1024,
          copies: [
            {
              providerId: 1n,
              dataSetId: 123n,
              pieceId: 789n,
              role: 'primary',
              // The Synapse 3.1 shape: the provider's service URL is not parsed from it.
              retrievalUrl: `https://sp1.test/public/${PIECE}`,
              isNewDataSet: false,
            },
          ],
          failedAttempts: [],
        } as never)
        const printed = vi.spyOn(console, 'log').mockImplementation(() => undefined)

        const { log } = await import('../../utils/cli-logger.js')
        const warned = vi.spyOn(log, 'warn')
        // The owner wallet shares: the real key behind the mocked client's signer.
        const ownerKey = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80'
        await runAdd({ ...auth, privateKey: ownerKey, filePath: testFile, private: true, getShareLink: true })
        expect(warned.mock.calls.flat().join('\n')).not.toContain('No share link')

        const link = printed.mock.calls.map(([text]) => String(text)).find((text) => text.includes('#v1/'))
        const share = parseShareLink(link?.split('\n').at(-1) ?? '')
        expect(share.providers).toEqual(['https://sp1.test'])
        expect(printed.mock.calls.flat().join('\n')).toContain('opens it with: filecoin-pin get --share <link>')
        // A Delivery (a CBOR array), whose final claim names the piece and is borne by the link's key.
        const { chain } = decodeDelivery(share.payload)
        const final = chain.links.at(-1)
        expect(final?.node).toMatch(/^piece:0x[0-9a-f]{32}$/)
        // Located at the root, like every link: the piece CID appears only with --piece.
        expect(CID.decode(final?.pieceCid ?? new Uint8Array()).toString()).toBe(share.rootCid.toString())
        expect(final?.bearer).toBe(privateKeyToAccount(share.accessKey ?? '0x').address)
      })

      it('signs pull grants for secondary copies with a claim for this piece only, fresh on every call', async () => {
        await runAdd({ ...auth, filePath: testFile, private: true })

        const { performUpload } = await import('../../common/upload-flow.js')
        const pullAuthorization = vi.mocked(performUpload).mock.calls[0]?.[3]?.pullAuthorization
        expect(pullAuthorization).toBeTypeOf('function')
        vi.useFakeTimers({ toFake: ['Date'] })
        let first: string | undefined
        let second: string | undefined
        try {
          first = await pullAuthorization?.()
          // A retry minutes later gets its own grant, not one about to expire
          vi.advanceTimersByTime(200_000)
          second = await pullAuthorization?.()
        } finally {
          vi.useRealTimers()
        }
        expect(first).toMatch(/^FOC-Grant [A-Za-z0-9_-]+$/)
        const decode = (header: string | undefined) =>
          decodePresentation(Buffer.from(header?.slice('FOC-Grant '.length) ?? '', 'base64url'))
        const { chain, request } = decode(first)
        expect(decode(second).request.expires - request.expires).toBe(200)
        // A scope request (no CID), under the owner's root claim for this upload's piece
        expect(request.pieceCid).toBeUndefined()
        expect(chain.links).toHaveLength(1)
        expect(chain.links[0]?.node).toMatch(/^piece:/)
        expect(chain.links[0]?.bearer).toBe(OWNER.address)
      })

      it('signs the group key once for the pull claim, checked against its commitment', async () => {
        const signTypedData = vi.spyOn(OWNER, 'signTypedData')
        await runAdd({ ...auth, filePath: testFile, private: true })
        const groupKeySignatures = signTypedData.mock.calls.filter(([args]) => args.primaryType === 'GroupKey')
        // Two for the upload's own derivation (no recorded commitment yet), one for the pull claim
        expect(groupKeySignatures).toHaveLength(3)
      })

      it('passes no pullAuthorization when there is only one copy', async () => {
        await runAdd({ ...auth, filePath: testFile, private: true, copies: 1 })

        const { performUpload } = await import('../../common/upload-flow.js')
        expect(vi.mocked(performUpload).mock.calls[0]?.[3]).not.toHaveProperty('pullAuthorization')
      })

      it('passes no pullAuthorization for an encrypted upload that is not private', async () => {
        await runAdd({ ...auth, filePath: testFile, encrypt: true })

        const { performUpload } = await import('../../common/upload-flow.js')
        expect(vi.mocked(performUpload).mock.calls[0]?.[3]).not.toHaveProperty('pullAuthorization')
      })

      it('refuses read in --data-set-metadata on a plain upload too', async () => {
        const { performUpload } = await import('../../common/upload-flow.js')
        await expect(runAdd({ ...auth, filePath: testFile, dataSetMetadata: { read: 'restricted' } })).rejects.toThrow(
          /--data-set-metadata cannot set read/
        )
        expect(performUpload).not.toHaveBeenCalled()
      })
    })

    describe('with a session key', () => {
      const session = { walletAddress: OWNER.address, sessionKey: SESSION_KEY, rpcUrl: 'wss://test.rpc.url' }
      /** The owner's data sets, filtered as the real listDataSets does. */
      const onChain = (dataSets: ReturnType<typeof groupKeySet>[]) =>
        mockListDataSets.mockImplementation(async (_synapse: unknown, options?: { filter?: (d: any) => boolean }) =>
          dataSets.filter((dataSet) => options?.filter?.(dataSet) ?? true)
        )

      beforeEach(async () => {
        // Session mode: the client account is the owner's bare address, which cannot sign.
        const { initializeSynapse, getClientAddress } = await import('../../core/synapse/index.js')
        vi.mocked(initializeSynapse).mockImplementation(async (config: any, logger: any) => ({
          ...(await baseInit(config, logger)),
          client: { account: OWNER.address },
        }))
        vi.mocked(getClientAddress).mockReturnValue(OWNER.address)
        vi.stubEnv('GROUP_KEY_GRANT', await makeGrant())
        vi.stubEnv('GROUP_KEY_ID', GRANT_GROUP_KEY)
      })

      afterEach(async () => {
        vi.unstubAllEnvs()
        const { getClientAddress } = await import('../../core/synapse/index.js')
        vi.mocked(getClientAddress).mockReturnValue('0x1234567890123456789012345678901234567890')
      })

      it('encrypts under the Grant, and the owner wallet decrypts the upload', async () => {
        await runAdd({ ...session, filePath: testFile, encrypt: true })

        const { plaintext, appMetadata } = await decrypt(packedFile().bytes)
        expect(plaintext.equals(testContent)).toBe(true)
        expect(appMetadata).toMatchObject({ 'foc/own': OWNER.address.toLowerCase(), 'foc/gkid': GRANT_GROUP_KEY })
      })

      it("tags new data sets with the Grant's group key and its foc/kc in metadata form", async () => {
        await runAdd({ ...session, filePath: testFile, encrypt: true })

        const { resolveUploadTargets } = await import('../../common/upload-flow.js')
        expect(vi.mocked(resolveUploadTargets).mock.calls[0]?.[2]?.requiredMetadata).toEqual({
          'foc/enc': '1',
          'foc/gkid': GRANT_GROUP_KEY,
          // The claim carries 0x<32 hex>; data sets record v2.<32 hex>, as owner mode does.
          'foc/kc': await groupKeyCommitment(),
          withIPFSIndexing: '',
        })
      })

      it("with --private, tags new data sets with the Grant's group key and read=restricted", async () => {
        await runAdd({ ...session, filePath: testFile, private: true })

        const { resolveUploadTargets } = await import('../../common/upload-flow.js')
        expect(vi.mocked(resolveUploadTargets).mock.calls[0]?.[2]?.requiredMetadata).toEqual({
          'foc/enc': '1',
          'foc/gkid': GRANT_GROUP_KEY,
          'foc/kc': await groupKeyCommitment(),
          read: 'restricted',
          withIPFSIndexing: '',
        })
      })

      /** The claim chain in the pull grant a private upload hands to performUpload. */
      const pullChain = async () => {
        const { performUpload } = await import('../../common/upload-flow.js')
        const header = await vi.mocked(performUpload).mock.calls[0]?.[3]?.pullAuthorization?.()
        expect(header).toMatch(/^FOC-Grant [A-Za-z0-9_-]+$/)
        return decodePresentation(Buffer.from(header?.slice('FOC-Grant '.length) ?? '', 'base64url')).chain
      }

      it('with --private, delegates a claim for just this piece from a Grant that allows it', async () => {
        vi.stubEnv('GROUP_KEY_GRANT', await makeGrant({ maxDepth: 1 }))
        await runAdd({ ...session, filePath: testFile, private: true })

        const chain = await pullChain()
        expect(chain.links.map((link) => link.node)).toEqual(['groupKey', expect.stringMatching(/^piece:/)])
        expect(chain.links[1]?.bearer).toBe(privateKeyToAccount(SESSION_KEY).address)
      })

      it('with --private, falls back to the Grant itself when it allows no delegation', async () => {
        await runAdd({ ...session, filePath: testFile, private: true })

        const chain = await pullChain()
        expect(chain.links.map((link) => link.node)).toEqual(['groupKey'])
      })

      it("reuses only the Grant's group key, and only when its data sets agree with the Grant", async () => {
        onChain([
          groupKeySet(3n, { 'foc/gkid': OTHER_GROUP_KEY }),
          groupKeySet(5n, { 'foc/gkid': GRANT_GROUP_KEY, 'foc/kc': await groupKeyCommitment() }),
        ])

        await runAdd({ ...session, filePath: testFile, encrypt: true })

        const { appMetadata } = await fee.parse(new Uint8Array(packedFile().bytes))
        expect(appMetadata?.['foc/gkid']).toBe(GRANT_GROUP_KEY)
      })

      it("stops before packing when the group key's data sets disagree with the Grant on foc/kc", async () => {
        onChain([
          groupKeySet(5n, { 'foc/gkid': GRANT_GROUP_KEY, 'foc/kc': await groupKeyCommitment() }),
          groupKeySet(6n, { 'foc/gkid': GRANT_GROUP_KEY, 'foc/kc': `v2.${'0'.repeat(32)}` }),
        ])

        await expect(runAdd({ ...session, filePath: testFile, encrypt: true })).rejects.toThrow(
          /data sets 6, which disagree with the Grant on foc\/kc/
        )
        expect(packed).toBeUndefined()
      })

      it("ignores a mixed-case copy of the Grant's group key id that disagrees on foc/kc", async () => {
        const lookalike = `0x${GRANT_GROUP_KEY.slice(2).toUpperCase()}`
        onChain([groupKeySet(6n, { 'foc/gkid': lookalike, 'foc/kc': `v2.${'0'.repeat(32)}` })])

        await runAdd({ ...session, filePath: testFile, encrypt: true })

        const { appMetadata } = await fee.parse(new Uint8Array(packedFile().bytes))
        expect(appMetadata?.['foc/gkid']).toBe(GRANT_GROUP_KEY)
      })

      it('zeroes the group key when the upload fails before encrypting', async () => {
        const { resolveUploadTargets } = await import('../../common/upload-flow.js')
        vi.mocked(resolveUploadTargets).mockRejectedValueOnce(new Error('provider down'))
        grantKeys.last = undefined

        await expect(runAdd({ ...session, filePath: testFile, encrypt: true })).rejects.toThrow('provider down')

        expect(packed).toBeUndefined()
        // Read through a function: TypeScript would narrow the property to the undefined set above.
        const derived = (): { target: { key: Uint8Array } } | undefined => grantKeys.last
        expect(derived()?.target.key.every((byte) => byte === 0)).toBe(true)
      })

      it('without a Grant, fails before packing or uploading, with the login to run', async () => {
        vi.stubEnv('GROUP_KEY_GRANT', '')

        await expect(runAdd({ ...session, filePath: testFile, encrypt: true })).rejects.toThrow(
          /no group key Grant\. Run `filecoin-pin login --scopes createDataSet,addPieces,encrypt`/
        )
        const { performUpload } = await import('../../common/upload-flow.js')
        expect(packed).toBeUndefined()
        expect(vi.mocked(performUpload)).not.toHaveBeenCalled()
      })

      it('with a Grant that fails a check, fails before packing or uploading', async () => {
        vi.stubEnv('GROUP_KEY_GRANT', await makeGrant({ sessionKey: STRANGER_KEY_HEX }))

        await expect(runAdd({ ...session, filePath: testFile, encrypt: true })).rejects.toThrow(
          /Grant in GROUP_KEY_GRANT was ignored: .*another session key/
        )
        const { performUpload } = await import('../../common/upload-flow.js')
        expect(packed).toBeUndefined()
        expect(vi.mocked(performUpload)).not.toHaveBeenCalled()
      })
    })

    it.each([
      [{ group: 'team' }, /✗\S* Add failed: --group needs --encrypt or --private/],
      [{ encrypt: true, group: ' bad' }, /✗\S* Add failed: \S/],
    ])('prints why --group is refused: %o', async (flags, message) => {
      await expect(runAdd({ ...auth, filePath: testFile, ...flags })).rejects.toThrow()

      const { createSpinner } = await import('../../utils/cli-helpers.js')
      const stops = vi.mocked(createSpinner).mock.results[0]?.value.stop.mock.calls.flat()
      expect(stops).toContainEqual(expect.stringMatching(message))
      const { performUpload } = await import('../../common/upload-flow.js')
      expect(vi.mocked(performUpload)).not.toHaveBeenCalled()
    })

    it('with view-only credentials, fails before packing or uploading', async () => {
      const { initializeSynapse } = await import('../../core/synapse/index.js')
      vi.mocked(initializeSynapse).mockImplementation(baseInit)

      await expect(runAdd({ viewAddress: OWNER.address, filePath: testFile, encrypt: true })).rejects.toThrow(
        'Encrypted uploads need the owner wallet (set PRIVATE_KEY) or a session key with a group key Grant'
      )

      const { createSpinner } = await import('../../utils/cli-helpers.js')
      const stops = vi.mocked(createSpinner).mock.results[0]?.value.stop.mock.calls.flat()
      expect(stops).toContainEqual(expect.stringMatching(/✗\S* Add failed: Encrypted uploads need the owner wallet/))
      const { performUpload } = await import('../../common/upload-flow.js')
      expect(packed).toBeUndefined()
      expect(vi.mocked(performUpload)).not.toHaveBeenCalled()
    })

    it('uses a neutral name so the original filename is not stored', async () => {
      await runAdd({ ...auth, filePath: testFile, encrypt: true })

      const { performUpload } = await import('../../common/upload-flow.js')
      expect(basename(packedFile().path)).toBe('encrypted.fee')
      expect(vi.mocked(performUpload).mock.calls[0]?.[3]?.pieceMetadata).toEqual({ name: 'encrypted.fee' })
    })

    it('encrypts a CAR file instead of redirecting it to import', async () => {
      const cid = CID.create(1, raw.code, await sha256.digest(new Uint8Array([1])))
      const { writer, out } = CarWriter.create([cid])
      const chunks: Uint8Array[] = []
      const drain = (async () => {
        for await (const chunk of out) chunks.push(chunk)
      })()
      await writer.close()
      await drain
      const car = Buffer.concat(chunks)
      const carFile = join(testDir, 'archive.car')
      await writeFile(carFile, car)

      await runAdd({ ...auth, filePath: carFile, encrypt: true })

      expect((await decrypt(packedFile().bytes)).plaintext.equals(car)).toBe(true)
    })

    it('encrypts a directory and restores it with its name and contents', async () => {
      await mkdir(join(testDir, 'nested'), { recursive: true })
      await writeFile(join(testDir, 'nested', 'note.txt'), 'hello')

      await runAdd({ ...auth, filePath: testDir, encrypt: true })

      const { name, restored } = await decrypt(packedFile().bytes)
      expect(name).toBe(basename(testDir))
      expect((await readFile(join(restored, 'test.bin'))).equals(testContent)).toBe(true)
      expect(await readFile(join(restored, 'nested', 'note.txt'), 'utf8')).toBe('hello')
      expect(basename(packedFile().path)).toBe('encrypted.fee')
    })

    it.each(['SIGINT', 'SIGTERM', 'SIGHUP'] as const)(
      'on %s, the handler itself removes the private temp dir and exits as incomplete',
      async (signal) => {
        const exit = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never)
        const { performUpload } = await import('../../common/upload-flow.js')
        let goneBeforeFinally: boolean | undefined
        vi.mocked(performUpload).mockImplementationOnce(async () => {
          process.emit(signal)
          // Checked before the error reaches runAdd's finally, so only the signal handler can have removed it.
          goneBeforeFinally = !existsSync(dirname(packedFile().path))
          throw new Error('interrupted')
        })
        const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const
        const before = signals.map((s) => process.listeners(s))

        await expect(runAdd({ ...auth, filePath: testFile, encrypt: true })).rejects.toThrow('interrupted')

        expect(goneBeforeFinally).toBe(true)
        expect(exit).toHaveBeenCalledWith(EXIT_CODE_INCOMPLETE)
        expect(signals.map((s) => process.listeners(s))).toEqual(before)
      }
    )

    it("refuses an input over the SDK's upload cap before encrypting or uploading", async () => {
      uploadCap.max = 1024
      try {
        await expect(runAdd({ ...auth, filePath: testFile, encrypt: true })).rejects.toThrow(
          /more than the 1024 bytes one upload can hold/
        )
      } finally {
        uploadCap.max = undefined
      }
      const { performUpload } = await import('../../common/upload-flow.js')
      expect(packed).toBeUndefined()
      expect(vi.mocked(performUpload)).not.toHaveBeenCalled()
    })

    it('says the encrypted envelope, not the input, was packed', async () => {
      await runAdd({ ...auth, filePath: testDir, encrypt: true })

      const { createSpinner } = await import('../../utils/cli-helpers.js')
      const stops = vi.mocked(createSpinner).mock.results[0]?.value.stop.mock.calls.flat()
      expect(stops).toContainEqual(expect.stringContaining('Encrypted envelope packed with root CID: '))
      expect(stops).not.toContainEqual(expect.stringContaining('Directory packed'))
    })

    it.skipIf(process.platform === 'win32')(
      'counts skipped symlinks and special files without naming them',
      async () => {
        await symlink(testFile, join(testDir, 'link-name'))
        execFileSync('mkfifo', [join(testDir, 'pipe-name')])

        await runAdd({ ...auth, filePath: testDir, encrypt: true })

        const { createSpinner } = await import('../../utils/cli-helpers.js')
        const stops: string[] = vi.mocked(createSpinner).mock.results[0]?.value.stop.mock.calls.flat()
        expect(stops).toContainEqual(expect.stringContaining('Directory encrypted (1 symlink, 1 special file skipped)'))
        expect(stops.join('\n')).not.toMatch(/link-name|pipe-name/)
      }
    )

    it('packs dotfiles when asked to include hidden entries', async () => {
      await writeFile(join(testDir, '.hidden'), 'dot')

      await runAdd({ ...auth, filePath: testDir, encrypt: true, includeHidden: true })

      const { restored } = await decrypt(packedFile().bytes)
      expect(await readFile(join(restored, '.hidden'), 'utf8')).toBe('dot')
    })

    it('leaves dotfiles out by default', async () => {
      await writeFile(join(testDir, '.hidden'), 'dot')

      await runAdd({ ...auth, filePath: testDir, encrypt: true })

      const { restored } = await decrypt(packedFile().bytes)
      expect(existsSync(join(restored, '.hidden'))).toBe(false)
    })

    it('ignores a data set that is no longer live when choosing the group key', async () => {
      const fixtures = [
        {
          dataSetId: 1n,
          isLive: false,
          metadata: { ...groupKeySet(1n, {}).metadata, 'foc/kc': `v2.${'0'.repeat(32)}` },
        },
      ]
      mockListDataSets.mockImplementation(async (_synapse: unknown, opts?: { filter?: (d: any) => boolean }) =>
        fixtures.filter((d) => opts?.filter?.(d) ?? true)
      )

      await runAdd({ ...auth, filePath: testFile, encrypt: true })

      const { appMetadata } = await fee.parse(new Uint8Array(packedFile().bytes))
      expect(appMetadata?.['foc/gkid']).toBe(OWNER_DEFAULT_GROUP_KEY)
    })

    it('has no option that takes a password or a key on the command line', async () => {
      const { addCommand } = await import('../../commands/add.js')
      const flags = addCommand.options.map((o) => o.long)
      expect(flags).toContain('--encrypt')
      expect(flags).toContain('--no-ipfs')
      expect(flags).toContain('--private')
      expect(flags).not.toContain('--password-file')
      expect(flags).not.toContain('--password')
    })
  })
})
