import type { Command } from 'commander'
import { balanceCommand, dashboardCommand } from './account.js'
import { addCommand } from './add.js'
import { dataSetCommand } from './data-set.js'
import { decryptCommand } from './decrypt.js'
import { getCommand } from './get.js'
import { getShareLinkCommand } from './get-share-link.js'
import { importCommand } from './import.js'
import { loginCommand, logoutCommand } from './login.js'
import { migrateCommand } from './migrate.js'
import { paymentsCommand } from './payments.js'
import { providerCommand } from './provider.js'
import { removeCommand } from './remove.js'
import { restoreCommand } from './restore.js'
import { serverCommand } from './server.js'
import { sessionCommand } from './session.js'

export {
  addCommand,
  balanceCommand,
  dashboardCommand,
  dataSetCommand,
  decryptCommand,
  getCommand,
  getShareLinkCommand,
  importCommand,
  loginCommand,
  logoutCommand,
  migrateCommand,
  paymentsCommand,
  providerCommand,
  removeCommand,
  restoreCommand,
  serverCommand,
  sessionCommand,
}

interface CliCommandGroup {
  heading: string
  commands: readonly Command[]
}

/** Every top-level CLI command, grouped and ordered for help output. */
export const CLI_COMMAND_GROUPS: readonly CliCommandGroup[] = [
  { heading: 'ACCOUNT', commands: [loginCommand, logoutCommand, balanceCommand, dashboardCommand] },
  {
    heading: 'UPLOAD',
    commands: [
      addCommand,
      importCommand,
      getCommand,
      getShareLinkCommand,
      decryptCommand,
      migrateCommand,
      restoreCommand,
    ],
  },
  { heading: 'PAYMENTS', commands: [paymentsCommand] },
  { heading: 'MANAGEMENT', commands: [dataSetCommand, providerCommand, removeCommand] },
  { heading: 'ADVANCED', commands: [sessionCommand, serverCommand] },
]
