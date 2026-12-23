# Filecoin Pin

[![NPM](https://nodei.co/npm/filecoin-pin.svg?style=flat&data=n,v)](https://nodei.co/npm/filecoin-pin/)

**Store IPFS content on Filecoin's decentralized storage network with verifiable persistence.**

## Status

**Ready for persistent, verifiable data on Filecoin Mainnet.**

Register for updates and a later 2026 Q2 GA announcement at [filecoin.cloud](https://filecoin.cloud/).

## What is Filecoin Pin?

Filecoin Pin is a fully decentralized persistence layer for IPFS content using the global network of Filecoin storage providers with cryptographic guarantees.

When you use Filecoin Pin, your IPFS data gains:

- **Verifiable persistence** - Storage providers must cryptographically prove daily that they continue to store and serve your data
- **Economic incentives** - You only pay when storage proofs are successfully delivered and verified onchain
- **Decentralized infrastructure** - Your data can be stored across a global network of independent storage providers
- **Seamless IPFS integration** - Continue using standard [IPFS Mainnet](https://docs.ipfs.tech/concepts/glossary/#mainnet) tooling (e.g., Kubo, Helia, HTTP Gateways) while gaining Filecoin's persistence guarantees
- **Sovereign data** - Choose your providers, audit storage proofs and payments onchain, with no dependency on a single company

## Who is Filecoin Pin for?

Filecoin Pin is designed for **developers building on IPFS** who need trustless, economically-incentivized persistence for their content. Whether you're building dApps, CI/CD workflows, static websites, AI agents, or other applications, Filecoin Pin provides the missing persistence layer for IPFS.

## Affordances

Filecoin Pin offers multiple affordances to integrate Filecoin storage into your workflow:

### 💻 CLI
Upload IPFS files directly to Filecoin via the command line. Perfect for developers who want to integrate Filecoin storage into scripts, workflows, or local development environments.

- **Status**: Production-ready. It has been recommended to users for months, and is used extensively by the development team.
- **Repository**: This repo ([filecoin-project/filecoin-pin](https://github.com/filecoin-project/filecoin-pin))
- **Documentation**:
  - Run `filecoin-pin --help` to see all available commands and options.
  - [CLI Walkthrough](https://docs.filecoin.io/builder-cookbook/filecoin-pin/getting-started)
- **Installation**: `npm install -g filecoin-pin`
- **Update notice**: Every command quickly checks npm for a newer version and prints a reminder when one is available. Disable with `--no-update-check`.

### ⚙️ GitHub Action
Automatically publish websites or build artifacts to IPFS and Filecoin as part of your CI/CD pipeline. Ideal for static websites, documentation sites, and automated deployment workflows.

- **Status**: Production-ready. Used in the [filecoin-pin-website CI pipeline](https://github.com/filecoin-project/filecoin-pin-website/tree/main/.github/workflows).
- **Repository**: This repo ([see upload-action/](./upload-action/README.md))
- **Documentation**:
   - [GitHub Action Walkthrough](https://docs.filecoin.io/builder-cookbook/filecoin-pin/github-action)
- **Example in Production**: [filecoin-pin-website CI pipeline](https://github.com/filecoin-project/filecoin-pin-website/tree/main/.github/workflows)

### 📚 JavaScript Library
Use Filecoin Pin programmatically in your Node.js or browser applications. The library provides both a high-level API for common use cases and granular core modules for advanced customization.

- **Status**: Production-ready. Powers the CLI, GitHub Action, [filecoin-pin-website](https://github.com/filecoin-project/filecoin-pin-website), and [FOC dealbot](https://github.com/FilOzone/dealbot).
- **Repository**: This repo ([filecoin-project/filecoin-pin](https://github.com/filecoin-project/filecoin-pin))
- **Documentation**:
  - [API Reference](https://filecoin-project.github.io/filecoin-pin/) (TypeDoc-generated documentation)
  - High-level API: `import { … } from 'filecoin-pin'` (recommended for most use cases)
  - Core modules: `import { … } from 'filecoin-pin/core/*'` (CAR files, payments, Synapse SDK, uploads, UnixFS)
- **Installation**: `npm install --save filecoin-pin`

### 📡 IPFS Pinning Server (Daemon Mode)
Run a localhost IPFS Pinning Service API server that implements the [IPFS Pinning Service API specification](https://ipfs.github.io/pinning-services-api-spec/). This allows you to use standard IPFS tooling (like `ipfs pin remote`) while storing data on Filecoin.

- **Status**: ⚠️ **Beta — not intended for production use.** Works and is tested but does not yet have the resource controls or hardening required to safely serve untrusted (or even semi-trusted) callers. State is held in memory and is lost across restarts. Feature parity with the CLI is partial. If running a pinning server would benefit your use case, please comment on the [tracking issue](https://github.com/filecoin-project/filecoin-pin/issues/46) so we can prioritize.
- **Repository**: This repo (`filecoin-pin server` command in CLI)
- **Usage**: `PRIVATE_KEY=0x... ACCESS_TOKEN=... npx filecoin-pin server` (or use session key auth — see [Configuration](#configuration))
- **Authentication**: The server refuses to start unless an access token is configured via `--access-token` / `ACCESS_TOKEN`. Clients then authenticate with `Authorization: Bearer <token>` on every request except `GET /`. To run the server open to all requests (not recommended), pass `--allow-no-auth` / `ALLOW_NO_AUTH=true`.
- **`delegates` is always empty**: Each pin spins up its own short-lived Helia node that is stopped as soon as the pin operation finishes, so there is no long-lived node to advertise. The `delegates` array in pin responses is therefore always `[]`.

#### ⚠️ Known limitations and operational guidance

The pinning server is currently safe to run only in trusted, single-operator environments. Specifically, **it does not enforce** any of the following:

- Per-request, per-user, or global rate limits on `POST /pins`
- Per-user quotas (active pins, total bytes pinned, transfer)
- Maximum DAG byte count, block count, or traversal depth
- Traversal timeout / `AbortController` on pin operations
- Concurrency cap across in-flight pin operations
- Filesystem quotas on the configured `CAR_STORAGE_PATH`

As a result, a single caller can submit a CID resolving to a very large DAG (or supply a reachable `origins` peer that serves one) and exhaust disk, network, CPU, or libp2p resources on the host. Hardening this surface is tracked in [#46](https://github.com/filecoin-project/filecoin-pin/issues/46) and will be a prerequisite for promoting the affordance out of beta.

Until then, operators should:

- **Bind to `localhost`** (the default) and never expose the daemon directly to the public internet.
- **Treat the `ACCESS_TOKEN` as a single-tenant secret.** Do not share it across users you don't fully trust to behave well; there's no per-token quota to contain misbehavior.
- **Do not enable `ALLOW_NO_AUTH=true`** outside of disposable local development.
- **Run on a host with bounded storage** (e.g., a dedicated volume) so a runaway pin can't take down other workloads on the same machine.

### 📊 Management Console GUI
Web-based management console for monitoring and managing your Filecoin Pin deployments. This is effectively a Web UI equivalent to the [CLI](#-cli) affordance.

- **Status**: Planned
- **Tracking**: See [issue #74](https://github.com/filecoin-project/filecoin-pin/issues/74) for updates. Please leave a comment about your use case if this would be particularly beneficial.

## Documentation
See [/documentation](documentation/README.md).

## Examples

See Filecoin Pin in action:

- **[upload-action](https://github.com/filecoin-project/filecoin-pin/tree/master/upload-action)** - The supported GitHub Action for automated IPFS/Filecoin uploads in CI
- **[filecoin-pin-website](https://github.com/filecoin-project/filecoin-pin-website)** - Demo dApp showing browser-based file uploads to Filecoin
   - [Walkthrough](https://docs.filecoin.io/builder-cookbook/filecoin-pin/dapp-demo)
   - [🎥 Recording 1](https://www.youtube.com/watch?v=UElx1_qF12o)
   - [🎥 Recording 2](https://www.youtube.com/watch?v=DXH84_gI-c0)
- **[dealbot](https://github.com/FilOzone/dealbot)** - Tool used by the FOC development team and Storage Provider community for automated storage deal testing and monitoring, demonstrating production use of the filecoin-pin library.

## Architecture

### The Big Picture

Filecoin Pin bridges IPFS and Filecoin to provide verifiable persistence for content-addressed data:

<img width="3840" height="2160" alt="Filecoin Pin Architecture" src="https://github.com/user-attachments/assets/a7bccef4-91d9-4733-8d48-9177b14e27b2" />

### Filecoin Pin Structure

This repository contains multiple affordances for user interaction and a shared library for consistent functionality:

<!-- Source: SVG exported from https://excalidraw.com/#room=1f613b355f33017ef481,u79JBN2E38noC8NpW8DkMQ -->
![Filecoin Pin Structure](documentation/assets/structure.svg)

The [Synapse SDK](https://synapse.filecoin.services/) is the main library, as it's doing the work of interfacing with the rest of [Filecoin Onchain Cloud](https://filecoin.cloud) including smart contracts, Filecoin Storage Providers, and more.

[Helia](https://helia.io/) is leveraged for turning files and directories into IPFS compatible data, which we output in [CAR format](https://ipld.io/specs/transport/car/carv1/).

The affordances were [discussed more above](#affordances).  All affordances use the same core library, ensuring consistent behavior and making it easy to add new interfaces in the future.

## Telemetry

Filecoin Pin collects telemetry.  A few things:
* Telemetry always [has a way to be disabled](#how-to-disable-telemetry).
* We don't collect Personal identifiable information (PII).
* Telemetry is enabled by default for the [affordances](#affordances), requiring a consumer/user to opt out.  We are defaulting as "enabled" to help make sure we have a good pulse on the user experience and can address issues correctly. Maintainers are particularly focused on validating functionality and ironing out problems throughout the whole Filecoin Onchain Cloud stack that `filecoin-pin` relies on.

What we collect:
* **Per-upload copy outcomes** posted directly to [BetterStack's HTTP metrics ingestion endpoint](https://betterstack.com/docs/logs/ingesting-data/http/metrics/), so we can measure the success rate of multi-copy uploads and identify which storage providers (or pipeline steps) are failing. See [`documentation/events-and-metrics.md`](documentation/events-and-metrics.md) for the full schema, including the underlying events and the relationship between this metric and the Synapse SDK's upload result.
* **Console link attribution.** The Filecoin Cloud console links the CLI prints (`login`, funding top-up, `logout`, `dashboard`) carry `utm_source`, `utm_medium`, `utm_term`, and `utm_content` (the agent name from [`@vercel/detect-agent`](https://www.npmjs.com/package/@vercel/detect-agent), `human`, or `automation`), so the console's web analytics can attribute visits to the CLI and split human from agent traffic. These parameters travel in the URL you open. Upload metrics separately send the known agent, `human`, `automation`, or `other` as a driver label. See [Console Link Attribution](documentation/events-and-metrics.md#console-link-attribution).


  **Delivery model.** Each `executeUpload` fires its own HTTP POST containing one [`uploadCopyStatus`](documentation/events-and-metrics.md#uploadCopyStatus) counter and one paired [`uploadCopyBytes`](documentation/events-and-metrics.md#uploadCopyBytes) gauge per resolved copy outcome — there is no in-memory buffer or periodic flush. The CLI, pinning server, and GitHub Action `await flushTelemetry()` before exit so any in-flight request finishes. **Long-running consumers that terminate via `process.exit()`, `SIGINT`, or `SIGTERM` should do the same** (`flushTelemetry` is exported from `filecoin-pin/core/telemetry`). To silence subsequent `recordUploadResult` calls without exiting the process, call `configureTelemetry({ disabled: true })`.

  **Library usage (Node and browser).** The telemetry library never reads `process.env`. Configure it programmatically before the first `executeUpload` — the same API works in both runtimes:

  ```ts
  import { configureTelemetry } from 'filecoin-pin/core/telemetry'

  configureTelemetry({ disabled: true })                       // opt out
  configureTelemetry({ affordance: 'pin.filecoin.cloud' })   // tag the surface (default 'Library')
  ```

  The CLI's env-var support is built on top of this API (see `src/read-telemetry-config-from-env.ts`); other Node hosts can follow the same pattern.

### How to disable telemetry

- **CLI / pinning server / GitHub Action:** set `FILECOIN_PIN_TELEMETRY_DISABLED=true` (or the cross-tool standard `DO_NOT_TRACK=1`) in the host environment / workflow `env:` block. The Action also accepts `disableTelemetry: true` as an input; either signal silences telemetry.
- **Library consumers:** pass `{ disabled: true }` to `configureTelemetry()`.

## Quick Start

### Prerequisites

- **Node.js 24+** for CLI and library usage
- **Filecoin wallet** (Calibration testnet or Mainnet) with:
  - **For Calibration testnet:**
    - Test FIL for transaction gas ([Faucet](https://faucet.calibnet.chainsafe-fil.io/funds.html))
    - Test USDFC stablecoin for storage payments ([USDFC Faucet](https://forest-explorer.chainsafe.dev/faucet/calibnet_usdfc))
  - **For Mainnet:**
    - FIL for transaction gas
    - USDFC stablecoin for storage payments

### Installation

```bash
npm install -g filecoin-pin
```

### Basic Usage

```bash
# 0. Set up authentication (choose one):
#    Log in:        filecoin-pin login
#                   Generates a session key for this machine and opens the Filecoin
#                   Cloud console, where you approve it with your wallet. Saved under
#                   the data directory (see "Default Data Directories"); `logout` removes it.
#    Private key:   export PRIVATE_KEY=0x...
#                   (or pass --private-key <key> to each command)
#    Session key:   export WALLET_ADDRESS=0x... SESSION_KEY=0x...
#                   WALLET_ADDRESS is the owner wallet address; SESSION_KEY is the
#                   session key PRIVATE key (not the session address), e.g. from a
#                   file downloaded from the console's Session keys page
#                   (or pass --wallet-address <addr> --session-key <private-key> to each command)
#                   Or load both from a downloaded file: filecoin-pin add --credentials-file <path>
#    Advanced:      `filecoin-pin session create|authorize|revoke|generate` manage session
#                   keys with the wallet private key (no browser). --scopes <ids> picks a
#                   subset (default: all). Ids: createDataSet, addPieces,
#                   schedulePieceRemovals, terminateService.

# 1. Configure payment permissions (one-time setup)
filecoin-pin payments setup --auto

# 2. Upload a file to Filecoin (defaults to Mainnet)
filecoin-pin add myfile.txt

# 3. Verify storage with cryptographic proofs
filecoin-pin data-set <dataset-id>

# To use Calibration testnet (not persistent) instead:
filecoin-pin add myfile.txt --network calibration
```

For detailed guides, see:
- **CLI**: [Complete CLI walkthrough](https://docs.filecoin.io/builder-cookbook/filecoin-pin/filecoin-pin-cli)
- **GitHub Action**: [CI/CD integration guide](https://docs.filecoin.io/builder-cookbook/filecoin-pin/github-action)
### Backing up or migrating existing IPFS content

`filecoin-pin backup` copies content you already have on IPFS onto Filecoin Onchain Cloud, whether you are keeping a backup or moving off another service. Give it a text file with one CID per line and the trustless gateway that serves those CIDs:

```bash
filecoin-pin backup cids.txt --gateway https://your-gateway.example
```

`filecoin-pin migrate` is an alias: it runs the same command and takes the same arguments.

- `--gateway` is required (there is no default); repeat it to try more gateways in order.
- Each CID is downloaded once and verified block by block, then many CIDs are packed into ~1000 MiB pieces and committed in batches, so a large list does not mean one transaction per CID.
- Progress is saved in a local `migrate.db`, so a stopped run resumes when you re-run the same command.

See [How backup works](documentation/backup.md) for the pipeline, disk usage, resume behaviour and costs.

## Configuration

Configuration of the Filecoin Pin CLI can be performed either with arguments, or environment variables.

The Pinning Server requires the use of environment variables, as detailed below.

### Network Selection

Filecoin Pin supports **Mainnet**, **Calibration testnet**, and local **devnet** networks. By default, the CLI uses Mainnet.

**Using the CLI:**
```bash
# Use Mainnet (default)
filecoin-pin add myfile.txt

# Explicitly specify Mainnet
filecoin-pin add myfile.txt --network mainnet

# Use Calibration testnet
filecoin-pin add myfile.txt --network calibration

# Use a local foc-devnet (reads config from devnet-info.json, details below)
filecoin-pin add myfile.txt --network devnet
```

**Using environment variables:**
```bash
# Set network via environment variable
export NETWORK=mainnet
filecoin-pin add myfile.txt

# Or override RPC URL directly
export RPC_URL=wss://wss.node.glif.io/apigw/lotus/rpc/v1
filecoin-pin add myfile.txt
```

**Selection rules:**

* `--network` and `--rpc-url` (and their `NETWORK` / `RPC_URL` env equivalents) are mutually exclusive. Passing both is an error.
* When `--rpc-url` (or `RPC_URL`) is set, Filecoin Pin probes the endpoint's `eth_chainId` at startup and uses the matching chain (mainnet, calibration, or a configured devnet).
* When neither is set, Filecoin Pin defaults to Mainnet.

### Common CLI Arguments

* `-h`, `--help`: Display help information for each command
* `-V`, `--version`: Output the version number
* `-v`, `--verbose`: Verbose output
* `--private-key`: Ethereum-style (`0x`) private key (wallet and signer), funded with USDFC
* `--wallet-address`: Session key mode: owner wallet address
* `--session-key`: Session key mode: the session key's **private key** (saved as `SESSION_KEY` in `session.env` by `filecoin-pin login`, or printed by `filecoin-pin session create`), not the session address. Each command checks only the permissions it needs; see [Session-Key Permissions](#session-key-permissions) below.
* `--network`: Filecoin network to use: `mainnet`, `calibration`, or `devnet` (default: `mainnet`). Mutually exclusive with `--rpc-url`.
* `--rpc-url`: Filecoin RPC endpoint. Filecoin Pin probes its `eth_chainId` to derive the chain. Mutually exclusive with `--network`.
* `--credentials-file <path>`: Load credentials (e.g. `SESSION_KEY`, `WALLET_ADDRESS`) from a dotenv-style file, e.g. a downloaded credentials file. Flags and environment variables always win over the file, across auth modes too: `PRIVATE_KEY` in the shell beats a session key pair in the file.

Other arguments are possible for individual commands, use `--help` to find out more.

If `add` or `import` finds fewer data sets than requested with `--data-set-metadata`, keep the metadata and add one `--provider-id <id>` per requested copy. Include the provider IDs shown in the error, then choose distinct IDs for the remaining copies from the [service provider registry](https://filecoin.cloud/service-providers). Filecoin Pin resolves or creates a data set on each selected provider. Use `--data-set-id` instead to target existing data sets directly. Add `--dry-run` first to see how many data sets the upload would create and estimate its cost.

### Login

`filecoin-pin login` pairs this machine with a wallet without exporting a private key. It generates a session key, saves it to `session.env` in the data directory (owner-readable only) before anything else happens, prints a Filecoin Cloud console link, opens it in a browser on a terminal, and waits up to five minutes for the wallet owner to approve the key there. It ends with a readiness scorecard for uploads (key authorized, storage service approved, USDFC deposited) and a pre-filled console link when funding is still needed.

An authorization lives on one chain, so the file records the network; resuming it under another `--network` is refused. `login` works on `mainnet` and `calibration`, the networks the console serves, and on a local foc-devnet with `CONSOLE_URL` set to a console you run against it. On a custom RPC, use `session create` with the wallet key. If `PRIVATE_KEY`, `SESSION_KEY`, `VIEW_ADDRESS`, or `GROUP_KEY_GRANT` is set in the shell, `login` warns that it will take precedence over the saved key.

* `--scopes <ids>`: scopes to request (default: `createDataSet,addPieces`). See [Session-Key Permissions](#session-key-permissions) for what each command needs. Add `encrypt` (for example `--scopes createDataSet,addPieces,encrypt`) to also get a [Grant](documentation/glossary.md#grant) for [encrypted uploads](#encrypted-uploads); see below.
* `--grant <grant>`: import the Grant the console showed for the saved session key (`-` reads it from stdin). Use it to finish a login that could not take the Grant at a prompt. Once the key's owner is known it works offline; before that it waits for the authorization first, and with `--no-wait` it says the Grant was not imported and exits `2` (rerun it after approving). It cannot be combined with `--fresh`: a new key has no Grant yet.
* `--group <path>`: ask for a Grant to one [Group](documentation/glossary.md#group) (`team/design`) instead of the whole group key; it also covers every group beneath it. Implies `encrypt`. Each `--group` login adds a Grant and keeps the ones saved before.
* `--delegation-depth <n>`: how many links this session key may add below its Grant (`0`-`7`; the console's default is `7`). `0` cannot delegate at all, so it cannot make a [Share Link](#share-links) for a private upload. A Grant that allows more than this is refused.
* `--fresh`: generate a new key instead of resuming the saved one. A replaced key stays authorized on chain until it expires; revoke it on the console's Session keys page. Saved Grants are dropped, but the replaced key can still open them.
* `--no-browser`: print the link only. `BROWSER=none` does the same for every command.
* `--no-wait`: print the link, keep the key, and exit `2` without waiting. Rerun `login` after approving to check the authorization.
* `--timeout <seconds>`: how long to wait for the authorization (default: 300).
* Exit codes: `0` when every requested scope was granted (and, with `encrypt`, the Grant saved), `2` when the wait timed out, `--no-wait` skipped it, the owner granted fewer scopes than requested, or the Grant is still to come (rerun `login` to resume with the same key and scopes, `login --grant` to import the Grant, or `login --scopes` with only what you need), `1` on an error.

#### Group key Grants

A session key cannot sign for a [Group Key](documentation/glossary.md#group-key), so with `encrypt` in `--scopes` (or `--group`) the console also gives it the group key, or one group of it: the console link carries the session key's public key (`pubkey`) and the session key's signature over it (`pubkeysig`), and after approving the key the owner approves a group key step that shows a [Grant](documentation/glossary.md#grant), a line of text starting with `fgr1_`. `encrypt` is not an on-chain permission: it never appears in the authorization. The console picks the group key (the owner's oldest valid one, else the default one, as owner-mode `add --encrypt` does). Both `login` and the console print the session address: check they match before approving. See the [Encryption guide](documentation/encryption.md#session-key-mode) for the console flow and what the owner signs.

* On a terminal (stdin and stdout both), `login` asks you to paste the Grant. Paste it as one line; a Grant that fails a check is refused and asked for again, and Enter on an empty line or Ctrl-C skips.
* Without a terminal, or with `--no-wait`, `login` never blocks: it prints the console link and the resume command, `filecoin-pin login --grant <grant>` or `filecoin-pin login --grant -` to read it from stdin, and exits `2`. An agent can show the link to the owner, take the pasted Grant in chat and finish with `login --grant`. The Grant opens only with this session key, so it is not a secret on its own, but it does reveal public metadata: the owner, the session address, the group key id and the expiry. `--grant -` reads at most 16 KB from a pipe and refuses a terminal.
* `login` checks the Grant before saving it, and every command checks it again when it uses it: it must be for this session key, from the wallet that authorized it (`WALLET_ADDRESS`), for this network and the saved group key, no wider than the `--group` and `--delegation-depth` asked for, and not past its expiry. The CLI enforces the Grant's own expiry; by the console's convention that is the session key's authorization expiry, so re-authorizing the key does not extend the Grant: run `login --scopes …,encrypt` again for a new one. A Grant for another session key, or an expired one, is refused before `login` waits for the authorization; a Grant refused after the wait (another wallet or network) leaves the login in place and exits `2`. Offline reads with only `--rpc-url` (no `--network`) skip the network check, since the chain is not known without a connection. A failed check names the reason (an Access key `fak1_…` or a share link pasted by mistake, an incomplete copy, another session key, another wallet, another network, expired), and a Grant that fails on use is ignored with the `login` command to rerun.
* The Grant is saved in `session.env` as `GROUP_KEY_ID` and `GROUP_KEY_GRANT`; the key it opens is never stored. A session key can hold several Grants of one group key, one per group, comma-separated in `GROUP_KEY_GRANT`; a new Grant for the same group replaces the old one, and a Grant for another group key is refused (use `login --fresh` for a new key). `logout` deletes them with the file. On CI, set `GROUP_KEY_ID` and `GROUP_KEY_GRANT` next to `SESSION_KEY` and `WALLET_ADDRESS`, in the environment or a `--credentials-file`. `GROUP_KEY_GRANT` follows the same precedence as the other variables, and it opens only with the session key it was made for, so a Grant for another key is refused naming that key.
* **The Grant cannot be taken back.** It gives the session key permanent read access to everything in the group key (or, with `--group`, that group and every group beneath it), including future uploads. Its expiry stops the CLI from opening it and private data sets from serving to it, and revoking the session key does not end it: the key holder can still unwrap it. Filecoin Pin does not list groups or record who got which Grant: keep your own record. See [Groups and Grants](documentation/encryption.md#groups-and-grants).
* A custom RPC has no console, so `--scopes …,encrypt` fails there: encrypt in owner mode with `PRIVATE_KEY`. On devnet, set `CONSOLE_URL` to a console you run.

`filecoin-pin logout` deletes the saved session file (and any Grant in it) and prints the session address it removed. This is local only: the on-chain authorization expires on its own, or revoke it early on the console's Session keys page or with `filecoin-pin session revoke <session-address>` and the wallet key.

With a session key, `add` checks before packing anything (and `import` before uploading) that the storage service is approved and that available funds cover the upload's estimate, reserve included. If not, it prints the readiness lines, a pre-filled console funding link on its own line, and the command to rerun with any secret flag redacted, then exits 1; nothing is uploaded. The same check runs again on the packed size before upload. Session keys cannot deposit, so there is no auto-fund on this path. Private-key auth keeps its existing checks and `--auto-fund`.

`filecoin-pin balance` is an alias of `payments status` (wallet balances, Filecoin Cloud balance with locked reserve and available funds, storage footprint, runway) with a pointer to `dashboard` at the end of the report. `filecoin-pin dashboard` prints the Filecoin Cloud console billing page on its own line and opens it on a terminal (`--no-browser` or `BROWSER=none` to only print it; `CONSOLE_URL` overrides the default deployment).

Every command resolves credentials in this order: explicit flags, then environment variables (`PRIVATE_KEY`, or `SESSION_KEY` and `WALLET_ADDRESS`, with `GROUP_KEY_ID` and `GROUP_KEY_GRANT` for a Grant), then `--credentials-file`, then the saved session file, and otherwise fails with `No credentials found` and a pointer to `login`. `VIEW_ADDRESS` forces read-only mode and skips the saved login (the command says so). `login`, `logout`, `dashboard`, and `server` never read the session file. When the saved login is used and neither `--network` nor `NETWORK` chose a network, the key's own network applies; using it under another network prints a warning. Whenever a session credential is used, the command prints a `Using session …` line naming the key, where it came from, the owner, and the network. Expired authorizations fail with `Session expired`; rerun `login` to renew the same key.

CI and shared runners: set `PRIVATE_KEY` or `SESSION_KEY` and `WALLET_ADDRESS` explicitly, so a session file left in the runner's home directory is never picked up.

### Encrypted Uploads

`filecoin-pin add <path> --encrypt` encrypts a file or directory on this machine before anything is uploaded. Only ciphertext leaves the machine. `filecoin-pin add <path> --private` does the same (it implies `--encrypt`) and uploads to a [Private Data Set](documentation/glossary.md#private-data-set), whose providers serve the ciphertext only on the authenticated path, to readers the owner authorized. The [Encryption guide](documentation/encryption.md) explains the model: the two modes, keys, groups and Grants, what stays private, and the format.

Coming from filecoin-pin 2.x? 3.0 and later don't read uploads, Grants or Share Links made with 2.3 or 2.4: see [Upgrading from 2.x](documentation/encryption.md#upgrading-from-2x).

* **Who can read it:** only the owner wallet, session keys holding a [Grant](documentation/glossary.md#grant) that covers the upload, and anyone given a [Share Link](#share-links) for that one upload can decrypt it. With `--encrypt` the ciphertext is public and retrievable like any other upload; with `--private` only the owner, Grant holders and Share Link holders can download it (see [Get](#get)). Both need the owner wallet (`PRIVATE_KEY` or `--private-key`) or a session key with a Grant (see [Group key Grants](#group-key-grants)); a session key writes under its Grant's group key and its data sets. With a session key and no valid Grant it stops before uploading and prints the `login` command to run.
* **Groups:** `--group <path>` (with `--encrypt` or `--private`) writes under a [Group](documentation/glossary.md#group) of the group key, so a Grant for that group, or one above it, can read it. A session key needs a Grant that covers the group (`login --group`). Group names are public in the envelope. See [Groups and Grants](documentation/encryption.md#groups-and-grants).
* **What stays private:** the input is packed as a UnixFS CAR and that CAR is wrapped in a [Filecoin Encryption Envelope](documentation/glossary.md#encrypted-upload). File names, individual file sizes, the folder structure and the plaintext CIDs exist only inside the ciphertext. The total size is not hidden: the envelope header records the inner CAR's length and the piece size is public, so a single file's size is visible to within a few hundred bytes. The piece is named `encrypted.fee` unless you pass `--metadata name=...`, and the Root CID printed after the upload is the encrypted CAR's. Errors name a bad input entry by its position, not its path.
* **Keys:** the wallet signs once for a [Group Key](documentation/glossary.md#group-key), and each upload gets its own key from that group key (or its group's key) and a fresh salt. No key is stored locally; the group key is recorded on chain in the metadata of the data sets the upload goes to. The first group key's id is derived from the owner address (the first 16 bytes of `keccak256(utf8("filecoin/default-group-key") ‖ owner address bytes)`), so every client picks the same one before the first upload.
* **Private `add` on this machine (opt-in):** `filecoin-pin login --private-uploads` saves a setting, so every `add` is private (as `--private`); `add --public` opts one upload out, and `login --no-private-uploads` turns it off. It is off unless you turn it on. When it logs in, it also asks for the `encrypt` scope, since a session key needs a [Grant](documentation/glossary.md#grant) to upload privately; with a saved login that has none, it says which `login` to run. It lives in `settings.env` in the filecoin-pin data directory, apart from the login, so `logout` and `login --fresh` keep it. That file is per user and per machine: a CI job, a container or another user does not see it, so set `FILECOIN_PIN_UPLOADS=private` (or `public`) there; it overrides the file. Only the CLI reads it. `add` is private unless you pass `--public`. `import` has no private mode, so it is refused unless you pass `--public`. `backup` is refused unless you pass `--private` (gs:// sources, with `--copies 1`) or `--public`; `backup --encrypt` alone uploads public ciphertext, so it is refused too. `server` and the GitHub Action ignore it and upload publicly, so a workflow that sets `FILECOIN_PIN_UPLOADS` still uploads publicly. With no saved login, `login --private-uploads` saves the setting and then logs in as usual. An unreadable `settings.env`, a line in it that isn't `KEY=value`, an unknown key or an unknown value stops the command rather than uploading publicly.
* **Data sets:** a data set is public, public encrypted or private, fixed when it is created; `data-set show` and `data-set ls` print it as Visibility. `--encrypt` uploads go to public encrypted data sets of their group key, `--private` uploads to private ones, and plain uploads to public ones. No kind takes another's uploads, and `--data-set-id` pointing at another kind is refused. See [Three kinds of data set](documentation/encryption.md#three-kinds-of-data-set).
* **Restrictions:** `--private` refuses `--egress-provider beam` (FilBeam serves pieces publicly). `add --private` skips the IPNI wait and prints the `get` command to read the upload back. `import` has no private mode.
* **Limits:** symlinks and special files (FIFOs, sockets, devices) are skipped and counted in the output; hidden entries follow `--include-hidden`. One upload holds up to about 63.5 GiB (the Synapse upload limit); a larger input is refused before it is encrypted.

`--no-ipfs` (with or without `--encrypt`) uploads to data sets without IPFS indexing: the provider does not announce the content to IPNI, so it is not findable by IPFS Root CID through IPFS gateways, and `add` skips the IPNI wait. The piece can still be downloaded by its Piece CID (for a `--private` upload, with `get --piece`). `--no-ipfs` and IPFS-indexed uploads never share a data set.

```bash
export PRIVATE_KEY=0x...
filecoin-pin add ./reports --encrypt
filecoin-pin add ./reports --encrypt --no-ipfs
filecoin-pin add ./reports --private --group finance/2026
```

`filecoin-pin decrypt <file> <output-dir>` reads an encrypted upload back.

* **Input:** `<file>` is the download by its IPFS Root CID: the bare `encrypted.fee` or the CAR a gateway serves for `?format=car` (see [retrieval](documentation/retrieval.md)).
* **Key:** decrypt derives the key offline from the owner wallet (`PRIVATE_KEY` or `--private-key`), or opens it from a session key's [Grants](documentation/glossary.md#grant), and opens no network connection. An upload under another group key than the Grants' fails naming both, and one outside every group the Grants cover names the `login --group` to run. Another wallet's upload fails naming both addresses, a modified file fails authentication, and a cut download is reported as incomplete.
* **Where it lands:** the upload is restored under its original name inside `<output-dir>`, which may already hold other files (`~/Downloads` works). Decrypt creates `<output-dir>` owner-only when it is missing, writes files `0600` and folders `0700`, and prints the final path on success.
* **Numbering:** decrypt never overwrites anything. When the name is taken it is numbered like a Chrome download, without the space: `report.pdf` becomes `report(1).pdf`, then `report(2).pdf`. The number goes before the last extension, and a compression suffix stays with the extension before it, so `archive.tar.gz` becomes `archive(1).tar.gz`. A folder `photos` becomes `photos(1)`.
* **Cleanup on failure:** on any failure, Ctrl-C, kill or a closed terminal, decrypt removes only the entry it created, plus `<output-dir>` if decrypt created it and it is left empty. Everything else in `<output-dir>` stays. Decrypt refuses entry names that could escape `<output-dir>` and symlink entries, and its errors never print names from inside the envelope.

```bash
PRIVATE_KEY=0x... filecoin-pin decrypt encrypted.fee ./restored
```

### Get

`filecoin-pin get <cid> [output-dir]` fetches an upload by its [IPFS Root CID](documentation/glossary.md#ipfs-root-cid) and saves the original as one entry in `<output-dir>` (default: the current directory), which may already hold other files and is created owner-only when missing. An [Encrypted Upload](documentation/glossary.md#encrypted-upload) is decrypted with the owner wallet (`PRIVATE_KEY`), a session key's [Grant](documentation/glossary.md#grant), or a [Share Link](#share-links) (`--share`), and restored under its original name, as `decrypt` does; plain content is written unchanged and needs no credentials. A plain file or folder is saved as `<output-dir>/<cid>`, since its DAG holds no root name. Nothing is overwritten: a taken name is numbered like a browser download (`<cid>(1)`, `report(1).pdf`; see [Encrypted Uploads](#encrypted-uploads) for the rule), and the final path is printed on success.

* **Finding providers:** one [IPNI](documentation/glossary.md#ipni) lookup on cid.contact and, when an address is known (`PRIVATE_KEY`, `WALLET_ADDRESS` or `VIEW_ADDRESS`), the providers of that address's live, IPFS-indexed data sets, in parallel. With `--share`, the sharer's data sets are searched too (the link names the owner), so a recent upload is found before IPNI indexes it so long as the piece is on chain. Any provider is accepted, since every block is verified. A private upload is also looked up in IPNI by its root CID (or `--piece`'s piece CID): only providers whose record advertises the ACL protocol and whose address matches an approved provider's PDP service URL are asked, and a request carrying a Grant goes to no other host. This needs a Curio version with private root ads; with an older one IPNI lists nothing and your private data sets are used. Providers advertising only the ACL protocol are skipped on the public path.
* **Downloading:** the CAR is requested from up to 4 providers at a time (`/ipfs/<cid>?format=car&dag-scope=all`, depth-first, no duplicate blocks); the first to answer wins and the other requests are cancelled. It goes to a private temp file.
* **Verifying:** the CAR must be rooted at `<cid>` and hold exactly the DAG's blocks in depth-first order, each hashing to its CID. A tampered, reordered, extra or missing block discards the download and the next provider is tried.
* **Timeouts:** each lookup gets 20 s; a provider gets 30 s to answer and is dropped if it then stops sending data for 30 s. A dropped provider's download is deleted and the next one is tried.
* **Size:** a CAR larger than Synapse's maximum upload size plus 64 MiB, or holding a block over 2 MiB, is refused. Before a plain file or folder is written, its declared size is checked against the free space in `<output-dir>`.
* **Private uploads:** with the owner wallet or a session key, `get` first looks for the root CID among the owner's [private data sets](documentation/glossary.md#private-data-set) and fetches it from their authenticated `/download/` path, authorized by the owner wallet or each of the session key's Grants in turn; content they don't serve is then looked for publicly. `--piece <piece-cid>` names the piece instead, and is the only way to read a `--private --no-ipfs` upload. See [Reading private uploads](documentation/encryption.md#reading-private-uploads).
* **Not found:** cid.contact remembers a miss for a while, so content uploaded in the last few minutes may not be found yet; try again in about 20 minutes. A failed lookup or a provider that sent bad data is reported as such.
* **Limits:** a root that is not a UnixFS file or directory, or that uses a hash other than sha2-256, fails and writes nothing. Symlinks and entry names that could escape `<output-dir>` are refused, and on Windows also names Windows cannot create (`CON`, `a:b`, a trailing dot). Uploads made with `--no-ipfs` can't be fetched by root CID (read a `--private --no-ipfs` one with `--piece`). On any failure, Ctrl-C, kill or a closed terminal, only the entry `get` created is removed (and `<output-dir>` if `get` created it and it is left empty).

```bash
filecoin-pin get bafybei...                         # saves ./bafybei...
PRIVATE_KEY=0x... filecoin-pin get bafybei... ~/Downloads
filecoin-pin get bafybei... --piece bafkzcib...      # a --private --no-ipfs upload
```

### Share Links

`filecoin-pin get-share-link <cid>` shares one [Encrypted Upload](documentation/glossary.md#encrypted-upload) with someone who has no wallet, session key or Grant of their own. It prints a [Share Link](documentation/glossary.md#share-link) that, by default, opens the upload on its own (the link carries all the key material needed to open it, like "anyone with the link"). With `--restricted` it prints the link and a separate [Access Key](documentation/glossary.md#access-key) (`fak1_…`) that the recipient needs as well. Send the two by different channels, and then the link alone is harmless: the recipient must enter the Access Key at their end in order to get the content. `<cid>` is the upload's Encrypted root CID, as `add --encrypt` printed it. `add --encrypt --get-share-link` prints the same right after a successful upload.

| Mode | `get-share-link` | `add --encrypt` | The recipient needs |
| --- | --- | --- | --- |
| Open (default) | (no flag) | `--get-share-link` | the link alone |
| Restricted | `--restricted` | `--get-share-link-restricted` | the link and the Access key |

* **What it opens:** that single piece. Anyone holding an open link can read it, so send it only where that is acceptable. A **restricted** link alone opens nothing, so use one where exposure needs more control. Every link has its own key, so links are independent.
* **Who can share:** the owner wallet (`PRIVATE_KEY`), or a session key with a [Grant](documentation/glossary.md#grant) that covers the piece's group key or group.
* **Expiry:** a link to a public encrypted upload gives access to the piece for as long as it is stored; a private upload's link expires (below). **A link cannot be revoked**: to stop sharing, remove the piece and upload again, which will automatically protect it with a new key.
* **Finding the piece:** `get-share-link` reads the envelope header (owner, group key, salt) from the upload's first blocks, through [IPNI](documentation/glossary.md#ipni) and your own data sets' providers, checking every block against the CID: the root and the first leaf, about 1 MiB at most.
* **Private uploads** (`add --private`): the link also carries a claim that lets its key fetch the upload from the provider's authenticated `/download/` path, and hints at the provider that holds it (`get --share` looks up the sharer's providers on chain first). It is fetched by its root CID, or by its piece CID if you pass `--piece`. Unlike a public link, it expires: when the session key's Grant does, or after 30 days with the owner wallet. A session key's Grant must allow delegation (not `login --delegation-depth 0`). The web viewer doesn't open private links yet: the recipient runs `filecoin-pin get --share '<link>'`, which `add` and `get-share-link` print. To read the header, `get-share-link` makes two ranged requests: the start of the piece (the first leaf, which holds the header) and its end (the root, which `add` writes last), and checks both against the root CID, about 1 MiB in all. It downloads the whole upload only when it can't do that: an upload over 1 GiB, whose root links to intermediate nodes, or a provider that ignores ranged requests.
* **Limits:** uploads made with `--encrypt --no-ipfs` can't be shared, since a link fetches the upload by its root CID. For this reason, `add` refuses `--no-ipfs` when the user specifies a share flag. A `--private --no-ipfs` upload can be shared afterwards with `get-share-link <cid> --piece <piece-cid>`. `get --share` opens encrypted uploads only, with open or restricted links, and refuses a link whose CID is plain content.

To open a link, pass it to `get`, with its Access key for a restricted link, as a flag or from the environment (the flag wins):

```bash
PRIVATE_KEY=0x... filecoin-pin get-share-link bafybei... --restricted
filecoin-pin get ./from-alice --share '<link>'
filecoin-pin get ./from-alice --share '<link>' --access-key fak1_...
SHARE_ACCESS_KEY=fak1_... filecoin-pin get --share '<link>'
```

`get --share` fetches the piece the link names, so the CID can be left out, and uses the link's key instead of any credentials. Given a CID as well, it refuses a link for another CID before downloading.

### Session-Key Permissions

In session-key mode, each command checks only the on-chain permissions it needs — a delegate does not need every storage-service permission to run a scoped subset of commands.

| Command | Required scopes |
| --- | --- |
| Read commands (`payments status`, `data-set ls`, `provider ls`, `data-set show`, `data-set piece-status`, …) | None |
| `add`, `import`, `backup` (`migrate`) | `createDataSet`, `addPieces` |
| `rm` (`--piece` or `--all`) | `schedulePieceRemovals` |
| `data-set terminate` | `terminateService` |
| Pinning server (`filecoin-pinning-server`) | `createDataSet`, `addPieces`, `schedulePieceRemovals` |
| `payments deposit`, `payments withdraw`, `payments fund`, `payments setup --auto` | Owner wallet only (session keys are refused) |
| `add --encrypt`, `add --private`, `add --group <path>`, `backup --encrypt`; `get` and `decrypt` on encrypted or private content; `get-share-link` | The scopes above for `add`, plus a group key [Grant](documentation/glossary.md#grant) that covers the group written or read (`login --scopes createDataSet,addPieces,encrypt` for the whole group key, `login --group <path>` for one group). `get`, `decrypt` and `get-share-link` need no on-chain scope, only the Grant; a Share Link for a private upload also needs a Grant that allows delegation. |

If the session key is missing a required scope, the command fails up front with a console link to approve the missing scope with the owner wallet, plus the equivalent `filecoin-pin session authorize` / `filecoin-pin session create` commands for the account owner to run.

### Environment Variables

```bash
# Required
PRIVATE_KEY=0x...              # Ethereum private key with USDFC tokens

# Session key (instead of PRIVATE_KEY; `filecoin-pin login` saves these for you)
SESSION_KEY=0x...              # Session key private key (not the session address)
WALLET_ADDRESS=0x...           # Owner wallet that authorized the session key
VIEW_ADDRESS=0x...             # Read-only mode for this address (never signs)
GROUP_KEY_ID=0x...             # Group key the Grant opens (0x + 32 hex), set with GROUP_KEY_GRANT
GROUP_KEY_GRANT=fgr1_...       # Group key Grants for SESSION_KEY (comma-separated, one per group): encrypted add, get and decrypt

# Optional - opening a Share Link with `get --share`
SHARE_ACCESS_KEY=fak1_...      # The link's Access key (--access-key)

# Optional - make every `add` private (see "Encrypted Uploads"; only the CLI's add, import and backup read it)
FILECOIN_PIN_UPLOADS=private   # private or public; overrides `login --private-uploads`

# Optional - Network Configuration
NETWORK=mainnet                # Network to use: mainnet, calibration, or devnet (default: mainnet)
RPC_URL=wss://...              # Filecoin RPC endpoint (overrides NETWORK if specified)
CONSOLE_URL=https://...        # Filecoin Cloud console base URL for remediation links (default: pay.filecoin.cloud)
                               # Mainnet: wss://wss.node.glif.io/apigw/lotus/rpc/v1
                               # Calibration: wss://wss.calibration.node.glif.io/apigw/lotus/rpc/v1

# Optional for Pinning Server Daemon
ACCESS_TOKEN=...               # Bearer token required on all API requests except GET /
ALLOW_NO_AUTH=true             # Start without a token, serving all requests unauthenticated (not recommended)
PORT=3000                      # Daemon server port
HOST=127.0.0.1                 # Daemon server host
DATABASE_PATH=./pins.db        # SQLite database location
CAR_STORAGE_PATH=./cars        # CAR file storage directory
LOG_LEVEL=info                 # Logging verbosity (info, debug, error)

# Optional - Telemetry (see "Telemetry" above)
FILECOIN_PIN_TELEMETRY_DISABLED=true        # Disable all telemetry
DO_NOT_TRACK=1                              # Standard cross-tool opt-out
```

### Default Data Directories

When `DATABASE_PATH` and `CAR_STORAGE_PATH` are not specified, data is stored in platform-specific locations (via [`env-paths`](https://github.com/sindresorhus/env-paths)):
- **Linux**: `~/.local/share/filecoin-pin/` (or `$XDG_DATA_HOME/filecoin-pin/`)
- **macOS**: `~/Library/Application Support/filecoin-pin/`
- **Windows**: `%LOCALAPPDATA%\filecoin-pin\Data\`

### Local Development with foc-devnet

When using `--network devnet`, Filecoin Pin reads connection details from a running [foc-devnet](https://github.com/filecoin-project/foc-devnet) instance:

- **Private key**: Automatically resolved from `devnet-info.json` (no `PRIVATE_KEY` needed)
- **RPC URL**: Read from the devnet chain configuration
- **Contract addresses**: Resolved from the devnet chain definition
- **IPNI verification**: Automatically skipped (no IPNI infrastructure on devnet)

**Environment variables for devnet:**

| Variable | Description | Default |
|----------|-------------|---------|
| `FOC_DEVNET_BASEDIR` | Override the foc-devnet base directory | `~/.foc-devnet` |
| `DEVNET_INFO_PATH` | Explicit path to `devnet-info.json` (overrides basedir) | `<basedir>/state/latest/devnet-info.json` |
| `DEVNET_USER_INDEX` | Which user from `devnet-info.json` to use | `0` |

## Development

Want to contribute to Filecoin Pin or run it locally? See
[DEVELOPMENT.md](./DEVELOPMENT.md) for setup, scripts, debugging tips, HTTP
tracing, running against a local devnet, and working with an unpublished
`synapse-sdk` checkout.

Repository development uses `pnpm` workspaces. The published package can still
be installed with `npm`, `pnpm`, or other package managers.

## Community and Support

### Contributing

Interested in contributing? Please read our [Contributing Guidelines](CONTRIBUTING.md) for information on commit conventions, PR workflows, etc.

### Get Help

- **Issues**: Found a bug or have a feature request? [Open an issue](https://github.com/filecoin-project/filecoin-pin/issues) in this repository
- **Community Discussion**: Join the conversation in Filecoin Slack's public [#fil-foc](https://filecoinproject.slack.com/archives/C07CGTXHHT4) channel

### Documentation

See [Documentation](#documentation) above for all guides and references.


## License

Dual-licensed under [MIT + Apache 2.0](LICENSE.md)
