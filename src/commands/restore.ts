import { Command, Option } from 'commander'
import { runRestoreFromCli } from '../migrate/restore.js'
import { addAuthOptions } from '../utils/cli-options.js'

export const restoreCommand = new Command('restore')
  .description('Restore objects that `backup` stored from a GCS bucket into a directory')
  .argument('<source>', 'gs://bucket/object for one object, or gs://bucket[/prefix] for every object under it')
  .argument('<output-dir>', 'Directory to restore into (created if missing); existing files are never replaced')
  .addOption(
    new Option(
      '--manifest <piece-cid>',
      'Restore from the manifest stored with the backup, whose piece CID `backup` printed, instead of the state database'
    ).conflicts('db')
  )
  .option('--db <file>', 'Backup state database (default: migrate-gcs.db in the filecoin-pin data directory)')
  .addHelpText(
    'after',
    `
Restore reads the state database the backup wrote, so run it where that file is, pass --db with a
copy, or pass --manifest on any other machine (unencrypted backups only for now). It needs the same wallet and --network as the backup. Whole packs are downloaded
(about 1000 MiB each) and checked against their piece CID before anything is written. A file
already in <output-dir> with the object's content is skipped, so re-running after a failure
resumes; one with other content fails that object. Exits 0 only when every matching object is
on disk.`
  )
  .action(async (source: string, outputDir: string, options) => {
    try {
      if (!(await runRestoreFromCli(source, outputDir, options))) process.exitCode = 1
    } catch {
      process.exit(1)
    }
  })

addAuthOptions(restoreCommand)
