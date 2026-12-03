/**
 * Account readiness for uploads: the three-line scorecard `login` ends
 * with and `add` prints when it refuses an unfunded upload.
 *
 * Copy rule: plain words only. The storage service is "approved", "approved
 * with limits" or "not approved yet"; the deposit is a USDFC amount. No contract or operator
 * vocabulary, since the reader may never have seen the console.
 */

import type { Synapse } from '@filoz/synapse-sdk'
import pc from 'picocolors'
import { DEFAULT_LOCKUP_DAYS } from '../core/payments/constants.js'
import { checkAllowances, getDepositedBalance } from '../core/payments/index.js'
import { formatUSDFC } from '../core/utils/format.js'

/** `limited`: approved, but below the unlimited allowances uploads need. */
export type ServiceApproval = 'approved' | 'limited' | 'none'

export const SERVICE_APPROVAL_COPY: Record<ServiceApproval, string> = {
  approved: 'approved',
  limited: 'approved with limits (uploads need unlimited)',
  none: 'not approved yet',
}

/** The line printed above the approve link. */
export const approvePrompt = (approval: ServiceApproval): string =>
  `${approval === 'limited' ? 'Lift the limits' : 'Approve the storage service'} in the console:`

export function serviceApproval(allowances: Awaited<ReturnType<typeof checkAllowances>>): ServiceApproval {
  if (!allowances.needsUpdate) return 'approved'
  return allowances.currentAllowances.isApproved ? 'limited' : 'none'
}

export interface AccountReadiness {
  /** Uploads need `approved`. */
  serviceApproval: ServiceApproval
  /** USDFC deposited into Filecoin Cloud, in wei-scale units. */
  depositUsdfc: bigint
}

/** Read the readiness of `synapse`'s account (owner address) for uploads. */
export async function checkAccountReadiness(synapse: Synapse): Promise<AccountReadiness> {
  const [allowances, depositUsdfc] = await Promise.all([checkAllowances(synapse), getDepositedBalance(synapse)])
  return { serviceApproval: serviceApproval(allowances), depositUsdfc }
}

const OK = pc.green('✓')
const NO = pc.red('✗')

/** Funds line for a specific upload: what is available against what the upload needs. */
export interface UploadFunds {
  /** USDFC available for new lockups, wei-scale. */
  available: bigint
  /** USDFC the upload needs, reserve included, wei-scale. */
  needed: bigint
  /** Whether the account can pay, as judged by the SDK's own deposit check. */
  covered: boolean
}

/**
 * The scorecard lines, indented for printing under a heading. The session
 * line is always the first; the caller says whether the key is authorized.
 * With `funds`, the third line compares available funds to an upload's
 * needs instead of showing the bare deposit.
 */
export function formatReadinessLines(
  readiness: AccountReadiness,
  sessionAuthorized: boolean,
  funds?: UploadFunds
): string[] {
  const lines = [
    sessionAuthorized ? `${OK} session key authorized` : `${NO} session key not authorized`,
    `${readiness.serviceApproval === 'approved' ? OK : NO} storage service ${SERVICE_APPROVAL_COPY[readiness.serviceApproval]}`,
  ]
  if (funds === undefined) {
    const deposit = `USDFC deposit — ${formatUSDFC(readiness.depositUsdfc, 2)}`
    lines.push(readiness.depositUsdfc > 0n ? `${OK} ${deposit}` : `${NO} ${deposit}`)
  } else {
    const detail = `available funds ${formatUSDFC(funds.available, 2)} USDFC — this upload needs ~${formatUSDFC(funds.needed, 2)} USDFC (incl. ${DEFAULT_LOCKUP_DAYS}-day reserve)`
    lines.push(funds.covered ? `${OK} ${detail}` : `${NO} ${detail}`)
  }
  return lines.map((line) => `    ${line}`)
}
