import { Command } from 'commander'
import { runAddFromCli } from '../add/add.js'
import { EXIT_CODE_INCOMPLETE, isCliIncomplete } from '../common/cli-errors.js'
import {
  addAuthOptions,
  addAutoFundOptions,
  addContextSelectionOptions,
  addUploadOptions,
} from '../utils/cli-options.js'
import { addEgressOptions } from '../utils/cli-options-egress.js'
import { addMetadataOptions } from '../utils/cli-options-metadata.js'

export const addCommand = new Command('add')
  .description('Upload a file or directory to Filecoin')
  .argument('<path>', 'Path to the file or directory to add')
  .option(
    '--include-hidden',
    'Include hidden entries (dotfiles) when packing a directory. Ignored when the target directory itself starts with `.` — its descendants are always traversed in that case.'
  )
  .option('--copies <n>', 'Number of storage copies to create (default: 2)', Number.parseInt)
  .option(
    '--encrypt',
    'Encrypt the file or directory before upload. Readable with the owner wallet (PRIVATE_KEY), a session key holding its group key Grant (see login), or any holder of a Share Link and associated Access Key. The piece is stored as encrypted.fee and the real name stays inside the ciphertext; --metadata name=<label> sets a public label instead.'
  )
  .option(
    '--private',
    'Upload to private data sets (read=restricted): providers serve their pieces only on the authenticated path, to readers the owner authorized. Implies --encrypt. A data set is private from creation and never changes, so private uploads go only to private data sets of your group key.'
  )
  .option('--public', 'Upload this one publicly even though login --private-uploads is on (the opposite of --private)')
  .option(
    '--group <path>',
    'With --encrypt or --private: write under this group (a/b/c: up to 8 names of 1-32 lowercase a-z, 0-9, ".", "_" or "-") of the group key, so Grants for that group (or one above it) can read it. A session key needs a Grant that covers it (login --group). Group names are public in the envelope.'
  )
  .option(
    '--get-share-link',
    'With --encrypt or --private: print a Share link that opens the upload on its own (see get-share-link)'
  )
  .option(
    '--get-share-link-restricted',
    'With --encrypt or --private: print a Share link and its Access key, to send separately'
  )
  .option(
    '--no-ipfs',
    'Do not index the upload in IPFS: use data sets without IPFS indexing (no IPNI announcement) and skip the IPNI wait'
  )
  .addHelpText(
    'after',
    `
Session-key mode: before packing, checks the storage service is approved and
the account can pay for this upload. If not, exits 1 with a pre-filled console
funding link; nothing is uploaded. Session keys cannot deposit.

Retrieving your content after an add:
  filecoin-pin get <root-cid>  download, verify and save it (decrypts --encrypt uploads)
  IPFS Root CID                view in a browser, or fetch from any IPFS gateway
  Piece CID                    download the stored CAR directly from the provider
  Guide: https://github.com/filecoin-project/filecoin-pin/blob/master/documentation/retrieval.md`
  )

addCommand.action(async (path: string, options: any) => {
  try {
    const result = await runAddFromCli(path, options)
    if ('dryRun' in result) return
    if (result.copies.length < result.requestedCopies) {
      process.exitCode = 1
    }
  } catch (error) {
    process.exit(isCliIncomplete(error) ? EXIT_CODE_INCOMPLETE : 1)
  }
})

addAuthOptions(addCommand)
addContextSelectionOptions(addCommand)
addUploadOptions(addCommand)
addAutoFundOptions(addCommand)
addEgressOptions(addCommand)
addMetadataOptions(addCommand, { includePieceMetadata: true, includeDataSetMetadata: true, includeErc8004: true })
