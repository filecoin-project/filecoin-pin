/**
 * Commander wiring for the `session` command tree.
 *
 * Parses arguments, dispatches to runners in `src/session/`, and maps thrown
 * errors to exit codes. All user-facing output lives in the runners.
 */

import { Command } from 'commander'
import { runSessionAuthorize, runSessionCreate, runSessionRevoke } from '../session/index.js'
import { addOwnerAuthOptions, scopesOption, sessionKeyOption } from '../utils/cli-options.js'

export const sessionCommand = new Command('session').description(
  'Owner-signed session key management (advanced; needs the wallet private key). On an interactive machine, use `login` instead'
)

// session create — single-party: owner generates (or reuses) a session key and
// authorizes it on-chain.
const createCommand = new Command('create')
  .description('Generate (or reuse) a session key and authorize it on-chain')
  .option('--validity-days <days>', 'Number of days the session key should be valid (max 365)', '10')
  .addOption(scopesOption('Comma-separated scopes to grant (default: all)'))
  .addOption(sessionKeyOption('Reuse an existing session private key'))
  .action(async (options) => {
    try {
      await runSessionCreate(options)
    } catch {
      process.exit(1)
    }
  })
addOwnerAuthOptions(createCommand)
sessionCommand.addCommand(createCommand)

// session authorize <session-address> — two-party owner side: sign login() for
// an externally generated session address.
const authorizeCommand = new Command('authorize')
  .description('Authorize an externally generated session address on-chain (two-party flow)')
  .argument('<session-address>', 'Session address to authorize')
  .option('--validity-days <days>', 'Number of days the authorization is valid (max 365)', '10')
  .addOption(scopesOption('Comma-separated scopes to grant (default: all)'))
  .action(async (sessionAddress, options) => {
    try {
      await runSessionAuthorize({ ...options, sessionAddress })
    } catch {
      process.exit(1)
    }
  })
addOwnerAuthOptions(authorizeCommand)
sessionCommand.addCommand(authorizeCommand)

// session revoke <session-address> — owner side: revoke Filecoin Pin FWSS
// permissions for a previously authorized session address.
const revokeCommand = new Command('revoke')
  .description('Revoke Filecoin Pin permissions for an authorized session address')
  .argument('<session-address>', 'Session address to revoke')
  .addOption(scopesOption('Comma-separated scopes to revoke (default: all)'))
  .action(async (sessionAddress, options) => {
    try {
      await runSessionRevoke({ ...options, sessionAddress })
    } catch {
      process.exit(1)
    }
  })
addOwnerAuthOptions(revokeCommand)
sessionCommand.addCommand(revokeCommand)

// session generate — deprecated. `login` now produces the same keypair.
// Hidden from help; remove in the next major.
const generateCommand = new Command('generate').description('Deprecated; use `filecoin-pin login`').action(() => {
  console.error('`session generate` is deprecated; use `filecoin-pin login`')
  process.exitCode = 1
})
sessionCommand.addCommand(generateCommand, { hidden: true })
