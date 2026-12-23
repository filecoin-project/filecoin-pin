import { Command, Option } from 'commander'
import { migrateIncomplete, runMigrateFromCli } from '../migrate/migrate.js'
import { addAuthOptions, addContextSelectionOptions } from '../utils/cli-options.js'
import { EGRESS_PROVIDERS } from '../utils/cli-options-egress.js'

export const migrateCommand = new Command('backup')
  .alias('migrate')
  .description(
    'Back up or migrate IPFS content to Filecoin from a CID list or a GCS bucket, packing items into batched pieces'
  )
  .argument(
    '<source>',
    'A file with one CID per line (# comments and blank lines ignored), or gs://bucket[/prefix] to import every object under it'
  )
  .option(
    '--gateway <url>',
    'Trustless gateway to fetch CARs from; repeatable, tried in order (CID lists only)',
    collect
  )
  .option('--pack-target-size <size>', 'Target raw size for one packed piece, e.g. 1000MiB (default: 1000MiB)')
  .option('--concurrency <n>', 'Download concurrency for CIDs or bucket objects (default: 8)')
  .option(
    '--max-staged-bytes <size>',
    'Cap on staged bytes on disk, e.g. 8GiB (default: 80% of free space in the staging directory)'
  )
  .option(
    '--assumed-window-minutes <n>',
    'Starting guess for the provider GC window; commits flush before it expires (default: 60)'
  )
  .option('--copies <n>', 'Number of storage copies to create (default: 2)')
  .option(
    '--encrypt',
    'Encrypt each object as add --encrypt does, so providers and gateways hold only ciphertext; get <cid> restores it. gs:// sources only.'
  )
  .option(
    '--private',
    'Implies --encrypt, and stores each pack as one sealed file on private data sets: providers serve it only to readers the owner authorized. Needs --copies 1 for now. gs:// sources only.'
  )
  .option(
    '--public',
    'Back up even though uploads are private by default (login --private-uploads, FILECOIN_PIN_UPLOADS). Cannot be combined with --private.'
  )
  .option(
    '--no-manifest',
    'Do not store the manifest, the list of object names and where each is stored, with a gs:// backup. It is encrypted when the backup is, and as public as the objects otherwise; without it, only the state database can restore.'
  )
  .option(
    '--db <file>',
    'Migrate state database path (default: migrate.db in the filecoin-pin data directory, migrate-gcs.db for gs:// sources)'
  )
  .action(async (source: string, options) => {
    try {
      const summary = await runMigrateFromCli(source, options)
      if (migrateIncomplete(summary)) {
        process.exitCode = 1
      }
    } catch {
      process.exit(1)
    }
  })

function collect(value: string, previous: string[] = []): string[] {
  previous.push(value)
  return previous
}

addAuthOptions(migrateCommand)
addContextSelectionOptions(migrateCommand)
// Deliberately not addEgressOptions: that variant reads EGRESS_PROVIDER from
// the environment, and a variable exported for add/import would silently opt
// a bulk migration into CDN lockup. Migrate pays egress only on an explicit
// flag, and its help states its own `none` default.
migrateCommand.addOption(
  new Option(
    '--egress-provider <provider>',
    'Egress provider for piece retrieval: beam (FilBeam CDN; egress drawn from the owner lockup) or none (default).'
  ).choices(EGRESS_PROVIDERS as readonly string[])
)
