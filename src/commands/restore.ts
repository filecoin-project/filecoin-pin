import { Command, Option } from 'commander'
import { runRestoreFromCli, runRestoreList } from '../migrate/restore.js'
import { addAuthOptions } from '../utils/cli-options.js'

export const restoreCommand = new Command('restore')
  .description('Restore objects that `backup` stored from a GCS bucket into a directory')
  .argument('<source>', 'gs://bucket/object for one object, or gs://bucket[/prefix] for every object under it')
  .argument(
    '[output-dir]',
    'Directory to restore into (created if missing); existing files are never replaced. Required without --list'
  )
  .addOption(
    new Option(
      '--manifest <piece-cid>',
      'Restore from the manifest stored with the backup, whose piece CID `backup` printed, instead of the state database'
    ).conflicts('db')
  )
  .option('--list', 'Print the CID, size and URL of each backed-up object, separated by tabs, and restore nothing')
  .option('--json', 'With --list: print one JSON object per line, with the checksum and the pack too')
  .option('--db <file>', 'Backup state database (default: migrate-gcs.db in the filecoin-pin data directory)')
  .addHelpText(
    'after',
    `
Restore reads the state database the backup wrote, so run it where that file is, pass --db with a
copy, or pass --manifest on any other machine. It needs the same wallet and --network as the backup. Whole packs are downloaded
(about 1000 MiB each) and checked against their piece CID before anything is written. A file
already in <output-dir> with the object's content is skipped, so re-running after a failure
resumes; one with other content fails that object. Exits 0 only when every matching object is
on disk.`
  )
  .action(async (source: string, outputDir: string | undefined, options, command: Command) => {
    if (options.list === true && outputDir != null)
      command.error('error: --list restores nothing, so it takes no <output-dir>')
    if (options.list !== true && options.json === true) command.error('error: --json needs --list')
    if (options.list === true) {
      try {
        await runRestoreList(source, options)
      } catch (error) {
        console.error(`Listing failed: ${error instanceof Error ? error.message : String(error)}`)
        process.exitCode = 1
      }
      return
    }
    if (outputDir == null) command.error("error: missing required argument 'output-dir'")
    try {
      if (!(await runRestoreFromCli(source, outputDir, options))) process.exitCode = 1
    } catch {
      process.exit(1)
    }
  })

addAuthOptions(restoreCommand)
