import { Command } from 'commander'
import { runDecrypt } from '../decrypt/decrypt.js'
import type { CLIAuthOptions } from '../utils/cli-auth.js'
import { addAuthOptions } from '../utils/cli-options.js'

export const decryptCommand = new Command('decrypt')
  .description('Decrypt an upload made with `add --encrypt` into a directory')
  .argument('<file>', 'Encrypted file downloaded from its IPFS Root CID: the bare envelope or the CAR a gateway serves')
  .argument(
    '<output-dir>',
    'Directory to save the decrypted file or folder into (created if missing; may hold other files)'
  )
  .addHelpText(
    'after',
    `
Download the encrypted file by its IPFS Root CID first.
  Guide: https://github.com/filecoin-project/filecoin-pin/blob/master/documentation/retrieval.md

The key comes from the owner wallet (PRIVATE_KEY), or from a session key's group key Grant
(\`filecoin-pin login --group <group>\`); either way no network connection is made.
The upload is restored under its original name inside <output-dir>: a file becomes
<output-dir>/<name>, a directory becomes <output-dir>/<name>/... with its contents.
Nothing in <output-dir> is overwritten: when the name is taken it is numbered like a browser
download (report.pdf -> "report(1).pdf", archive.tar.gz -> "archive(1).tar.gz", photos -> "photos(1)").`
  )

addAuthOptions(decryptCommand)

decryptCommand.action(async (file: string, outputDir: string, options: CLIAuthOptions) => {
  try {
    await runDecrypt(file, outputDir, options)
  } catch {
    process.exit(1)
  }
})
