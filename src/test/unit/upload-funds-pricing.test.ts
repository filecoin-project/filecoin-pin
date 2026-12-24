import {
  calculateAdditionalLockupRequired,
  calculateLifecycleReserveFunding,
  type getPriceList,
} from '@filoz/synapse-core/warm-storage'
import { type Synapse, TIME_CONSTANTS, TOKENS } from '@filoz/synapse-sdk'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { assertUploadFunds } from '../../common/funds-preflight.js'
import { validatePaymentSetup } from '../../common/upload-flow.js'
import { log } from '../../utils/cli-logger.js'

vi.mock('@filoz/synapse-core/pay', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@filoz/synapse-core/pay')>()),
  isFwssMaxApproved: vi.fn().mockResolvedValue(true),
}))
vi.mock('../../login/readiness.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../login/readiness.js')>()),
  checkAccountReadiness: vi.fn(async () => ({ serviceApproval: 'approved', depositUsdfc: 0n })),
}))
// Lets this file also run against code that reads the price list itself.
vi.mock('@filoz/synapse-core/warm-storage', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@filoz/synapse-core/warm-storage')>()),
  getPriceList: vi.fn(async () => priceList),
}))

const USDFC = 10n ** 18n
const MILLI = USDFC / 1000n
const MIB = 1024 ** 2

// Mainnet prices, December 2026.
const priceList: getPriceList.OutputType = {
  token: '0x0000000000000000000000000000000000000000',
  rates: {
    storagePerTibPerMonth: 2500n * MILLI,
    datasetFeePerMonth: 120n * MILLI,
    cdnEgressPerTib: 7n * USDFC,
    cacheMissEgressPerTib: 7n * USDFC,
  },
  fees: {
    createDataSetFee: 25n * MILLI,
    addPiecesBaseFee: 8n * MILLI,
    addPiecesPerPieceFee: 3n * MILLI,
    schedulePieceRemovalsFee: 7n * MILLI,
    terminateFee: 6n * MILLI,
  },
  lockups: {
    lifecycleReserveTarget: 500n * MILLI,
    replenishThreshold: 25n * MILLI,
    defaultLockupPeriod: 30n * TIME_CONSTANTS.EPOCHS_PER_DAY,
    cdnLockupAmount: 700n * MILLI,
    cacheMissLockupAmount: 300n * MILLI,
    cdnLockupPeriod: 14400n,
  },
}

/** An account holding `funds`, `locked` of it by other data sets. Every copy creates a data set, priced by synapse-core. */
function fakeSynapse(funds: bigint, locked = 0n): Synapse {
  const availableFunds = funds - locked
  return {
    chain: { id: 314, name: 'mainnet', contracts: { fwss: { address: '0xfwss' } } },
    client: { account: '0xabc' },
    payments: {
      walletBalance: async ({ token }: { token: string }) => (token === TOKENS.FIL ? USDFC : 1000n * USDFC),
      accountInfo: async () => ({ funds, availableFunds, lockupCurrent: locked }),
      accountSummary: async () => ({ availableFunds }),
      serviceApproval: async () => ({ isApproved: true, lockupUsage: locked }),
    },
    storage: {
      createContexts: async ({ copies }: { copies: number }) => Array.from({ length: copies }, () => ({})),
      calculateMultiContextCosts: async (contexts: unknown[], { pieceSizes }: { pieceSizes: bigint[] }) => {
        const params = { priceList, isNewDataSet: true, pieceSizes }
        const lockup = calculateAdditionalLockupRequired({ ...params, dataSetLeafCount: 0n, withCDN: false })
        const perCopy = lockup.total + calculateLifecycleReserveFunding(params).replenishmentLockup
        const total = perCopy * BigInt(contexts.length)
        const depositNeeded = total > availableFunds ? total - availableFunds : 0n
        return {
          lockups: { total, rateDeltaPerEpoch: lockup.rateDeltaPerEpoch * BigInt(contexts.length) },
          fees: { total: 0n },
          depositNeeded,
          ready: depositNeeded === 0n,
        }
      },
    },
  } as unknown as Synapse
}

describe('upload funds pricing (issue #913)', () => {
  beforeEach(() => {
    vi.spyOn(log, 'line').mockImplementation(() => undefined)
    vi.spyOn(log, 'indent').mockImplementation(() => undefined)
    vi.spyOn(log, 'flush').mockImplementation(() => undefined)
  })
  afterEach(() => {
    vi.restoreAllMocks()
  })

  const printed = () =>
    [...vi.mocked(log.line).mock.calls, ...vi.mocked(log.indent).mock.calls].map((call) => String(call[0])).join('\n')

  // 10 MiB in 2 new data sets needs 2 x (0.12 storage + 0.5 reserve) = 1.24 USDFC.
  it('refuses a deposit that covers storage but not the fee reserve, with the amount still needed', async () => {
    await expect(validatePaymentSetup(fakeSynapse(USDFC), 10 * MIB)).rejects.toThrow('Insufficient payment capacity')

    expect(printed()).toMatch(/Deposit at least 0\.24\d* USDFC/)
    expect(printed()).toContain('payments deposit --amount 1')
  })

  it('refuses a large deposit that is mostly locked by other data sets', async () => {
    await expect(validatePaymentSetup(fakeSynapse(100n * USDFC, 99n * USDFC), 10 * MIB)).rejects.toThrow(
      'Insufficient payment capacity'
    )
    expect(printed()).toMatch(/Deposit at least 0\.24\d* USDFC/)
  })

  it('reports the real size for a covered upload, not the size times copies', async () => {
    const spinner = { start: vi.fn(), message: vi.fn(), stop: vi.fn() }
    await validatePaymentSetup(fakeSynapse(2n * USDFC), 10 * MIB, spinner as never, { copies: 2 })
    expect(spinner.stop).toHaveBeenCalledWith(expect.stringContaining('verified for 10.0 MiB'))
  })

  // 100 GiB costs 1.73 USDFC as one piece and 3.36 as 103, each paying its own add-pieces fee.
  const BACKUP_BYTES = 100 * 1024 * MIB
  const FUNDS = 2n * USDFC

  it.each([
    ['private key', (options: object) => validatePaymentSetup(fakeSynapse(FUNDS), BACKUP_BYTES, undefined, options)],
    ['session key', (options: object) => assertUploadFunds(fakeSynapse(FUNDS), BACKUP_BYTES, options, 'rerun')],
  ])('charges the add-pieces fee for every piece (%s)', async (_, check) => {
    await expect(check({ pieceCount: 1 })).resolves.toBeUndefined()
    await expect(check({ pieceCount: 103 })).rejects.toThrow()
  })
})
