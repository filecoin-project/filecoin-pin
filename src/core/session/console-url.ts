/**
 * Console URL helpers: the canonical builder for Filecoin Cloud console
 * deep links. Session-key pairing/login work builds on these same helpers.
 */

import { DEVNET_CHAIN_ID } from '../../common/constants.js'
import { telemetryConfig } from '../telemetry/index.js'

/**
 * One console deployment serves both networks and switches network in-app,
 * so the network travels in the `network` query parameter rather than in
 * the base URL. `CONSOLE_URL` overrides for local or preview consoles.
 */
export const DEFAULT_CONSOLE_URL = 'https://pay.filecoin.cloud'

/** Console base URL: `CONSOLE_URL` when set, otherwise the production deployment. */
export function resolveConsoleUrl(): string {
  return process.env.CONSOLE_URL ?? DEFAULT_CONSOLE_URL
}

/**
 * Append `utm_source/medium/term[/content]` so the console's analytics
 * can attribute the visit (affordance, flow, human vs which agent). Returns
 * `url` unchanged when telemetry is disabled. `utm_campaign` is left for
 * marketing campaign names.
 */
function withUtm(url: string, flow: 'login' | 'fund' | 'revoke' | 'dashboard'): string {
  const { disabled, affordance, driver } = telemetryConfig()
  if (disabled) return url
  const medium = affordance.toLowerCase().replace(/ /g, '-')
  const content = driver === undefined ? '' : `&utm_content=${encodeURIComponent(driver)}`
  return `${url}${url.includes('?') ? '&' : '?'}utm_source=filecoin-pin&utm_medium=${medium}&utm_term=${flow}${content}`
}

/** Console network slug by chain id; the console validates and guards on it. */
const CONSOLE_NETWORK_SLUG: Record<number, string> = {
  314: 'mainnet',
  314159: 'calibration',
}

/**
 * Whether `consoleUrl` is a hosted console: production, its preview deployments, or staging. None of
 * them serves a local foc-devnet; only a console you run yourself (`CONSOLE_URL`) can.
 */
function isHostedConsole(consoleUrl: string): boolean {
  let host: string
  try {
    host = new URL(consoleUrl).hostname
  } catch {
    return false
  }
  return host === 'pay.filecoin.cloud' || host.endsWith('.pay.filecoin.cloud') || host === STAGING_CONSOLE_HOST
}

/** The hosted staging console. */
const STAGING_CONSOLE_HOST = 'filecoin-pay-explorer-staging.vercel.app'

/**
 * The console's name for a chain, or undefined when the console has no page for it (a custom RPC).
 * The production console serves mainnet and calibration. A console you run yourself (`CONSOLE_URL`)
 * may also serve a local foc-devnet, as `devnet`; it refuses a link for a network it does not serve.
 */
export function consoleNetworkSlug(chainId: number, consoleUrl: string = resolveConsoleUrl()): string | undefined {
  const slug = CONSOLE_NETWORK_SLUG[chainId]
  if (slug !== undefined) return slug
  return chainId === DEVNET_CHAIN_ID && !isHostedConsole(consoleUrl) ? 'devnet' : undefined
}

/**
 * Build the console setup link that pre-fills the session address and the
 * scopes it needs. Carries the network the request is for so the console can
 * refuse to prefill when the connected wallet is on a different chain —
 * without it, a calibration link approved by a mainnet-connected wallet
 * silently grants the scopes on mainnet.
 *
 * `keyAgreement` (`login --scopes …,encrypt`) adds `pubkey` and `pubkeysig`:
 * the console then also issues a group key Grant wrapped to `pubkey`, once it
 * has checked `pubkeysig` recovers to the session address. `node` is `groupKey`
 * (the whole group key, the default) or `group:<path>`; `maxdepth` (0–7) limits
 * the links the session key may add below its Grant. A console refuses a node it
 * does not issue.
 *
 * The address is lowercased: the console validates it with viem's strict
 * `isAddress`, which accepts all-lowercase or a correct EIP-55 checksum but
 * silently rejects mixed-case with a wrong checksum. Lowercase always passes.
 */
export function buildAuthorizeUrl(
  consoleUrl: string,
  sessionAddress: string,
  scopeIds: string[],
  chainId: number,
  keyAgreement?: { pubkey: string; pubkeysig: string; node?: string; maxDepth?: number }
): string {
  const depth = keyAgreement?.maxDepth == null ? '' : `&maxdepth=${keyAgreement.maxDepth}`
  const pubkey = keyAgreement
    ? `&pubkey=${keyAgreement.pubkey}&pubkeysig=${keyAgreement.pubkeysig}&node=${encodeURIComponent(keyAgreement.node ?? 'groupKey')}${depth}`
    : ''
  return withUtm(
    `${trimSlash(consoleUrl)}/console/setup?authorize=${sessionAddress.toLowerCase()}&scopes=${scopeIds.join(',')}${networkParam(chainId, consoleUrl)}${pubkey}`,
    'login'
  )
}

/** Console network slugs, for placing a link the session file recorded by name. */
const CONSOLE_NETWORKS = new Set(Object.values(CONSOLE_NETWORK_SLUG))

/**
 * Revoke deep link: the console opens its revoke dialog on this key, so the
 * owner does not have to find it in the list. `logout` prints it for the key
 * it just dropped locally.
 *
 * Falls back to the plain Session keys page for a network the console has no
 * page for (devnet, a custom RPC) or a session file that never recorded one:
 * the console refuses a revoke link it cannot place.
 */
export function buildRevokeUrl(consoleUrl: string, sessionAddress: string, network: string | undefined): string {
  const page = `${trimSlash(consoleUrl)}/console/session-keys`
  const placed =
    network !== undefined && (CONSOLE_NETWORKS.has(network) || (network === 'devnet' && !isHostedConsole(consoleUrl)))
  if (!placed) return withUtm(page, 'revoke')
  // Lowercased for the same reason as buildAuthorizeUrl: strict isAddress.
  return withUtm(`${page}?revoke=${sessionAddress.toLowerCase()}&network=${network}`, 'revoke')
}

/** `&network=<slug>` for a chain the console knows, empty otherwise: the console refuses a link it cannot place. */
function networkParam(chainId: number, consoleUrl: string): string {
  const network = consoleNetworkSlug(chainId, consoleUrl)
  return network ? `&network=${network}` : ''
}

/** Deposit the CLI suggests when the account has no funds yet, in whole USDFC. */
export const DEFAULT_SUGGESTED_DEPOSIT_USDFC = 2

function trimSlash(consoleUrl: string): string {
  return consoleUrl.endsWith('/') ? consoleUrl.slice(0, -1) : consoleUrl
}

/** The console home (billing) page. */
export function buildConsoleUrl(consoleUrl: string): string {
  return withUtm(`${trimSlash(consoleUrl)}/console`, 'dashboard')
}

/**
 * Funding deep link: the console pre-fills a deposit-and-approve dialog
 * for the storage service with `deposit` whole USDFC, so topping up and
 * approving the service is one wallet transaction. Carries the network so
 * the console refuses to prefill a deposit for a wallet on another chain.
 */
export function buildFundingUrl(consoleUrl: string, depositUsdfc: number, chainId: number): string {
  return withUtm(
    `${trimSlash(consoleUrl)}/console?deposit=${depositUsdfc}&operator=fwss&approval=unlimited${networkParam(chainId, consoleUrl)}`,
    'fund'
  )
}

/**
 * Approval link for an account that has funds but has not approved the
 * storage service: the funding link without a deposit, so the console opens
 * the add-service dialog for the storage service with nothing to deposit.
 */
export function buildApproveUrl(consoleUrl: string, chainId: number): string {
  return withUtm(
    `${trimSlash(consoleUrl)}/console?operator=fwss&approval=unlimited${networkParam(chainId, consoleUrl)}`,
    'fund'
  )
}
