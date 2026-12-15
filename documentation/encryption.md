# Encryption

This guide explains how encrypted uploads work in Filecoin Pin: who can read them, what stays private, and how the pieces fit together. The [README](../README.md#encrypted-uploads) is the command reference; this page links to it instead of repeating flags.

- [Overview](#overview)
- [Terms](#terms)
- [Two modes: encrypted and private](#two-modes-encrypted-and-private)
- [Three kinds of data set](#three-kinds-of-data-set)
- [Two ways to hold the key](#two-ways-to-hold-the-key)
- [Groups and Grants](#groups-and-grants)
- [Commands](#commands)
- [Reading private uploads](#reading-private-uploads)
- [What is private and what is not](#what-is-private-and-what-is-not)
- [Lifecycle and limits](#lifecycle-and-limits)
- [Sharing](#sharing)
- [Format, for integrators](#format-for-integrators)
- [Upgrading from 2.x](#upgrading-from-2x)
- [Further reading](#further-reading)

## Overview

`filecoin-pin add <path> --encrypt` encrypts a file or folder on your machine before anything is uploaded. Only ciphertext leaves the machine. The result is an [Encrypted Upload](glossary.md#encrypted-upload). `add <path> --private` does the same and stores the ciphertext on a [Private Data Set](glossary.md#private-data-set), which readers the Owner authorized fetch from the provider's authenticated path.

What encryption gives you:

- Only the [Owner](glossary.md#owner) wallet, [Session Keys](glossary.md#session-key) the Owner gave a [Grant](glossary.md#grant), and holders of a [Share Link](glossary.md#share-link) for one upload can read the content.
- The encrypted bytes are stored and proven like any other upload. With `--encrypt` they stay public: [standard IPFS tooling](glossary.md#standard-ipfs-tooling) and gateways can fetch them by their [Encrypted Root CID](glossary.md#encrypted-root-cid), and reading them needs the key. With `--private` they are stored on a read-restricted data set and read back through the provider's authenticated path.

What it does not give you:

- Anyone can see that the upload exists. [Service Providers](glossary.md#service-provider), and anyone reading the chain, can see that encrypted data is stored, by whom, and roughly how large it is. See [What is private and what is not](#what-is-private-and-what-is-not).
- Access can't be taken back once given. See [Groups and Grants](#groups-and-grants).

## Terms

Filecoin Pin builds on two libraries from [synapse-sdk](https://github.com/FilOzone/synapse-sdk): [Keysmith](https://github.com/FilOzone/synapse-sdk/tree/master/packages/keysmith), which derives and shares keys, and the [Filecoin Encryption Envelope](https://github.com/FilOzone/synapse-sdk/tree/master/packages/filecoin-encryption-envelope) (FEE), which encrypts the bytes. From 3.0, Filecoin Pin reads and writes Keysmith format 2 and uses its terms ([Group Key](glossary.md#group-key), [Group](glossary.md#group), [Claim Chain](glossary.md#claim-chain), [Delivery](glossary.md#delivery), [Owner](glossary.md#owner)), except for:

- **[Grant](glossary.md#grant)**: what Keysmith calls a delivery, in text form (`fgr1_…`): a claim chain plus the wrapped key. Keysmith's "grant" is only the wrapped key inside it.
- **[Session Key](glossary.md#session-key)**: the bearer of its Grant's claim. The owner wallet, or a Share Link's key, can be a bearer too.
- **[Access Key](glossary.md#access-key)**: the private key of a Share Link's throwaway key pair (`fak1_…`), which the share is wrapped to. An open link carries it; a restricted link needs it sent separately.
- **[Envelope](glossary.md#envelope)**: the FEE envelope that is uploaded, named `encrypted.fee`.

Filecoin Pin also uses [Private Data Set](glossary.md#private-data-set), [Encrypted Root CID](glossary.md#encrypted-root-cid), [Plaintext Root CID](glossary.md#plaintext-root-cid) and [Share Link](glossary.md#share-link), which have no Keysmith equivalent.

## Two modes: encrypted and private

| | `add --encrypt` | `add --private` |
| --- | --- | --- |
| Encrypted on your machine | Yes | Yes (`--private` implies `--encrypt`) |
| How the ciphertext is read | By anyone, by its root CID, from gateways and providers | By the Owner, Grant holders and Share Link holders, from the provider's authenticated `/download/` path |
| Who can read the content | The Owner, Grant holders, Share Link holders | The same |
| Kind of data set | [Public encrypted](#three-kinds-of-data-set) | [Private](glossary.md#private-data-set) |
| How `get` finds it | [IPNI](glossary.md#ipni) and the Owner's data sets | The Owner's private data sets, and IPNI's private root advertisements for approved providers (needs a Curio with private root ads) |
| [FilBeam](glossary.md#filbeam-egress) (`--egress-provider beam`) | Allowed | Refused: FilBeam serves pieces publicly |
| Share Links | Never expire | Expire (see [Sharing](#sharing)) |

Choose `--private` for a read-restricted data set, read through the authenticated path by the readers you authorize. Both modes use the same keys, Grants and envelope format.

`add --private` prints no `/public/<piece-cid>` retrieval URL (a private upload is read with `get`) and prints the `get` command that reads the upload back. With IPFS indexing it waits for IPNI to list the root CID with the ACL retrieval protocol. A Curio without private root advertisements never publishes one, so the wait ends with a warning, not a failure, and `get` still finds the upload through your data sets.

## Three kinds of data set

Every data set Filecoin Pin writes to is one of three kinds, fixed when it is created and never changed. `filecoin-pin data-set show` and `data-set ls` print it as Visibility.

| Visibility | [Metadata](glossary.md#metadata) it carries | Takes |
| --- | --- | --- |
| `public` | none of the keys below | plain `add`, `import`, `backup`/`migrate` |
| `public encrypted` | `foc/enc`, `foc/gkid`, `foc/kc` | `add --encrypt` |
| `private` | `foc/enc`, `foc/gkid`, `foc/kc`, `read: restricted` | `add --private` |

- Each kind takes only its own uploads. Default reuse never mixes them, and a `--data-set-id` of another kind is refused before upload (`Data set 12 is public encrypted, this upload is private`). An encrypted or private upload also needs a data set of its own group key.
- A data set with a `read` value this version does not know, or `read: restricted` without `foc/enc`, shows as `unknown visibility`. It is never reused, and `--data-set-id` pointing at it is refused.
- Only `add --private` sets `read`: `--data-set-metadata read=…` is refused, so no data set is created with a visibility the upload did not choose.
- `--no-ipfs` uploads go to data sets without `withIPFSIndexing`, within each kind. Indexed and `--no-ipfs` data sets never share uploads.

## Two ways to hold the key

### Owner mode

With the Owner wallet key (`PRIVATE_KEY` or `--private-key`), the CLI derives the [Group Key](glossary.md#group-key) itself from a wallet signature (Keysmith's `GroupKey` message). The CLI doesn't save the group key anywhere: the wallet derives the same key again from a new signature whenever it's needed.

- `add --encrypt` and `add --private` pick the Owner's oldest valid group key from the chain, or the default one when there is none (see [Lifecycle and limits](#lifecycle-and-limits)). For a group key already on chain the wallet signs once and the key is checked against the recorded `foc/kc`. For a new group key it signs twice, to check that the wallet signs deterministically.
- `get` and `decrypt` sign twice to decrypt, since there is no recorded commitment to check against offline.
- To fetch a private upload, `get` and `get-share-link` also sign, once per group key of the Owner's private data sets, a one-hour claim to read that group key, which they present to the provider.

Owner mode works on every network, including devnet and custom RPCs.

### Session-key mode

A [Session Key](glossary.md#session-key) cannot sign for a group key. Instead, the Owner gives it a [Grant](glossary.md#grant) through the Filecoin Cloud console:

```
filecoin-pin login --scopes createDataSet,addPieces,encrypt   # the whole group key
filecoin-pin login --group team/design                        # one group
```

`encrypt` is not an on-chain permission. It adds a group key step to the console flow; `--group` and `--delegation-depth` imply it, and it needs the `addPieces` scope.

1. `login` generates a session key and opens the console link. The link carries the session key's public key, a signature from the session key binding it to the session address, what the Grant should cover (the whole group key, or `group:<path>` with `--group`), and any `--delegation-depth`. Both `login` and the console show the session address: check they match.
2. The Owner approves the session key on chain, as with any `login`.
3. The Owner signs `GroupKey`, which derives the group key from the wallet signature (twice for a new group key, to check determinism). The console picks the group key the same way owner-mode `add --encrypt` does; the user does not choose.
4. The Owner signs `ReadGrant`, the access approval: it names the session key as bearer, the group key or group, the network (chain id), an expiry, and how far the session key may delegate (`maxDepth`, see [Groups and Grants](#groups-and-grants)).
5. The console wraps that group key or group's key to the session key and shows the Grant, one line starting with `fgr1_`.
6. Paste the Grant at the `login` prompt as one line, or finish later with `filecoin-pin login --grant <grant>` (or `--grant -` to read it from stdin). See [Group key Grants](../README.md#group-key-grants) for the details.

The Grant opens only with the session key it was made for, so it is not a secret on its own, but it does reveal public metadata (the Owner, the session address, the group key id, the group and the expiry). `login` saves it in `session.env` as `GROUP_KEY_ID` and `GROUP_KEY_GRANT`; the key it opens is never stored. `login` refuses a Grant wider than it asked for (another group, or more delegation than `--delegation-depth`). The CLI checks the Grant on import and every time it uses it: the signatures, that it was wrapped to this session key, the Owner (`WALLET_ADDRESS`), the network, the group key, and the expiry.

Session-key mode needs the console, which issues Grants on Mainnet and Calibration. On devnet, set `CONSOLE_URL` to a console you run; on a custom RPC, use owner mode.

### Where the Grant comes from

`GROUP_KEY_ID` and `GROUP_KEY_GRANT` follow the same precedence as other credentials: environment variables, then `--credentials-file`, then the saved login. There are no flags for them. The two are taken as a pair from one source: if either is set in the environment, neither is read from a file. The saved login supplies its Grants only when it also supplies the session key.

- Set both together. `GROUP_KEY_GRANT` without `GROUP_KEY_ID` is refused.
- `GROUP_KEY_GRANT` holds one Grant, or several separated by commas, all for the group key in `GROUP_KEY_ID`.
- A Grant that no longer opens (expired, or for another session key) is skipped with a warning while another one still opens; when none opens, the command fails. A stale `export GROUP_KEY_GRANT=…` in your shell wins over the saved login, so unset it after a new `login`.

## Groups and Grants

A [Group](glossary.md#group) is a path inside a group key, such as `team/design` or `backups/ci`. A path has at most 8 names and 128 bytes, and each name is 1 to 32 lowercase ASCII letters, digits, `.`, `_` or `-`, starting with a letter or digit. Anything else, including uppercase, spaces or non-ASCII, is refused when writing and when reading. Each group has its own key, derived from the group key, and the key of every group beneath it is derived from it in turn. A Grant for a group opens that group and every group beneath it, never the group key root or a sibling group. A Grant for the whole group key opens everything in it.

- `add --encrypt --group <path>` (or `--private --group <path>`) writes the upload under that group. The Owner can write under any group. A session key needs a Grant that covers the group. Without `--group`, a session key writes where its Grant points; if it holds Grants for several groups and none for the whole group key, it asks you to choose with `--group`.
- `login --group <path>` asks for a Grant to one group. Each `--group` login adds a Grant and keeps the ones saved before; a new Grant for the same group replaces the old one. A session key holds Grants of one group key only: a Grant for another group key is refused, and `login --fresh` gives you a new key to hold it.
- `get` and `decrypt` read the upload's group from its envelope and use the narrowest held Grant that reaches it. On the authenticated path the group is inside the piece, so `get` presents each Grant in turn, the whole group key's first, until the provider accepts one.

**What you have to track yourself.** Filecoin Pin and the console don't list groups or record who got which Grant. The app or person using groups keeps its own record of the group paths in use and of which session key got which Grant, with its expiry and `maxDepth`. How groups are organized is up to the app. A group exists as soon as something is written under it, so a mistyped path silently starts a new, empty group.

**A Grant can't be taken back.** Its key keeps decrypting everything under its group key or group, existing and future uploads, for as long as someone holds it.

- Revoking the session key stops its writes: its on-chain permissions end.
- The Grant's expiry stops the CLI from using it, and for private data sets providers stop serving to it, since every request presents the Grant's claim. By the console's convention a Grant expires with the session key's authorization. Renewing the authorization does not renew the Grant: run `login` again for a new one.
- Anything already fetched stays readable, and anyone can fetch a public encrypted upload at any time.
- To cut someone off, write new content under a new group (or a new group key) that their Grant does not cover.

**Onward sharing (`maxDepth`).** A Grant's claim says how many more links its bearer may add below it. Console Grants allow 7 by default, the most a Keysmith claim chain allows. The Owner can turn delegation off in the console, and `login --delegation-depth <0-7>` asks for less; `login` refuses a Grant that allows more than asked. A session key needs at least 1 to make a Share Link for a private upload, since that link is delegated from its Grant.

**Group names are public.** An upload under a group carries its path in the envelope header (`foc/group`), readable by anyone who can fetch the ciphertext: everyone, for a public encrypted data set; the provider and authorized readers, for a private one. Don't put secrets in group names.

## Commands

The [README](../README.md#encrypted-uploads) lists every flag. In terms of the model:

- **`add <path> --encrypt [--group <path>] [--no-ipfs]`** packs the input, encrypts it into an [Envelope](glossary.md#envelope) under the group key or a group (owner mode), or under a group the session key's Grants cover, and uploads the envelope like any other file to a public encrypted data set. It prints the [Encrypted Root CID](glossary.md#encrypted-root-cid). Without a usable key it stops before uploading anything; it never uploads plaintext. Reference: [Encrypted Uploads](../README.md#encrypted-uploads).
- **`add <path> --private`** does the same into a [Private Data Set](glossary.md#private-data-set). See [Reading private uploads](#reading-private-uploads).
- **`get <cid> [dir]`** fetches an upload by its IPFS Root CID, verifies every block, and checks whether the root file is an envelope. An envelope is decrypted with the Owner wallet or the session key's Grants and restored under its original name; plain content is saved unchanged, and you can `get` it without any key or login. Reference: [Get](../README.md#get).
- **`decrypt <file> <dir>`** does the same from a file you already downloaded (the bare `encrypted.fee`, or a CAR from a gateway or the provider's `/public/<piece-cid>` endpoint), offline, with the Owner wallet or a session key's Grants. Reference: [Encrypted Uploads](../README.md#encrypted-uploads) and [Retrieving Your Data](retrieval.md).
- **`get-share-link <cid> [--restricted] [--piece <piece-cid>]`** makes a [Share Link](glossary.md#share-link) for one upload; `add --encrypt --get-share-link` (or `--get-share-link-restricted`) does it right after uploading. **`get --share '<link>' [dir]`** opens a Share Link without any wallet or login. See [Sharing](#sharing). Reference: [Share Links](../README.md#share-links).

## Reading private uploads

Providers serve a private upload only at `/download/<cid>` on its own private data set, to a request that carries a [Claim Chain](glossary.md#claim-chain) from the Owner reaching the upload (its group key, a group above it, or the upload itself for a private [Share Link](glossary.md#share-link)) and a fresh request, signed by the chain's last bearer over the CID in the URL. See [Access control](https://docs.filecoin.cloud/developer-guides/encryption/access-control/) for what providers check. `get` does this for you:

```
filecoin-pin get <root-cid> [dir]
filecoin-pin get <root-cid> --piece <piece-cid> [dir]
```

- With the Owner wallet or a session key, `get` first looks for the root CID among the Owner's private data sets, and IPNI's private root advertisements (only providers approved in the warm storage service count; a Curio without private root ads lists none), then, if none serves it, the public way (IPNI and the Owner's other data sets). `VIEW_ADDRESS` alone can't read a private upload.
- The Owner wallet authorizes itself (see [Owner mode](#owner-mode)). A session key presents each of its Grants in turn.
- `--piece <piece-cid>` names the piece to fetch instead of its root CID. It is the only way to read a `--private --no-ipfs` upload: without IPFS indexing the provider has no index from the root CID to the piece. `add` prints the full `get … --piece …` command for such an upload. `--piece` can't be combined with `--share`.
- Every block is still verified against the root CID, and the envelope is decrypted as for any encrypted upload. `decrypt` works on a private upload's file as on any other, once you have it.

## What is private and what is not

| Private (inside the ciphertext only) | Not private |
| --- | --- |
| File and folder names | The total size: the envelope header records the plaintext length, and the [Piece](glossary.md#piece) size is on chain |
| The folder structure | The group key id (`foc/gkid`), in data set metadata and in every envelope |
| Individual file sizes | The Owner address (`foc/own` in the envelope, and the data set's payer) |
| The [Plaintext Root CID](glossary.md#plaintext-root-cid) and every plaintext CID | The group path (`foc/group`), in every envelope written under a group |
| The content | Which Service Providers hold the ciphertext, when it was uploaded, and that it is encrypted (`foc/enc`) or private (`read`) |

With `--encrypt`, the envelope header is as public as the rest of the ciphertext. With `--private`, the provider and authorized readers can read it; the data set metadata and piece size are on chain either way.

A single file's size is visible to within a few hundred bytes. The piece's `name` [Metadata](glossary.md#metadata) is `encrypted.fee` unless you pass `--metadata name=…`. Errors and logs name a bad input entry by its position, not its path, and never print the Plaintext Root CID.

## Lifecycle and limits

- **Grants and Share Links can't be revoked.** See [Groups and Grants](#groups-and-grants) and [Sharing](#sharing).
- **Saved Grants.** `login --fresh` drops the saved Grants (the replaced key can still open them), and `logout` deletes them with the session file.
- **Default group key.** An Owner's first group key id is derived from the Owner address: the first 16 bytes of `keccak256("filecoin/default-group-key" ‖ owner)`, with the owner as 20 raw bytes. Every client that sets up encryption before the first upload (the CLI, or several console logins) picks the same id. The group key id appears on chain with its first upload (as `foc/gkid`); the CLI writes nothing about it to your machine.
- **Oldest valid group key wins.** When an Owner has several group keys, the CLI groups the live data sets by `foc/gkid`, skips a group key whose data sets disagree on `foc/kc`, are not `foc/enc: "1"`, or whose id is not canonical, and uses the one holding the lowest data set id. Public encrypted and private data sets count alike. A session key always writes under its Grants' group key, and refuses if that group key's data sets disagree with the Grant.
- **`--no-ipfs` uploads can't be fetched by root CID.** They are not announced to IPNI and the provider doesn't build an `/ipfs` index for them. For an `--encrypt` upload, download the piece by its [Piece CID](glossary.md#piece-cid) from the provider's [`/public/<piece-cid>` endpoint](glossary.md#piece-retrieval) and run `decrypt` on it; for a `--private` one, use `get --piece`.
- **A fresh upload may not be found right away.** cid.contact caches a miss for a while, so a `get` soon after upload can fail; try again later. See the [Content Routing FAQ](content-routing-faq.md#how-long-does-an-ipni-indexer-cache-results). A private upload is found through the Owner's data sets instead, and through IPNI once its provider runs a Curio with private root ads.
- **Size.** One upload holds up to about 63.5 GiB (the Synapse upload limit); larger input is refused before it is encrypted.
- **Restrictions.**
  - `--private` refuses `--egress-provider beam`.
  - `--no-ipfs` refuses `--get-share-link` and `--get-share-link-restricted`.
  - `--group` needs `--encrypt` or `--private`.
  - `import` has no encrypted or private mode, and `backup`/`migrate` refuse a `--data-set-id` of an encrypted or private data set (see [How backup and migrate work](migrate.md#data-sets-and-cost)).

## Sharing

The CLI shares uploads with other suitably authorized session keys (via `login`) or with anyone on the Internet via Share Links.

**Share Links and Access Keys:**

To share uploads with people who have no suitable wallet or Grant of their own, use Share Links.

- The CLI generates a throwaway key pair (the [Access Key](glossary.md#access-key)) for the share and wraps that one upload's key to its public key.
- A public encrypted upload's [Share Link](glossary.md#share-link) opens in the Filecoin encryption viewer ([FilOzone/synapse-sdk#1036](https://github.com/FilOzone/synapse-sdk/issues/1036)), or with `get --share`. Everything is in the link's fragment, so it never needs to query a server for keys.
- The recipient needs both the link and the Access Key to open the upload. By default the Access Key is encoded into the link, making the link self-contained, much like a bearer token or "anyone with the link". A `--restricted` link leaves the Access Key out, so it can be sent separately over a different channel. Either way, the link and Access Key open that one upload only, never the rest of its group key or group.
- Like Grants, shares cannot be revoked. To stop sharing, upload again.
- `get-share-link <cid> [--restricted]` makes a Share Link for an earlier upload, and `add --encrypt --get-share-link` (or `--get-share-link-restricted`) makes one right after uploading. The sharer needs the Owner wallet or a session key with a Grant that covers the upload.
- `get --share '<link>' [dir]` opens a Share Link from the CLI, with no wallet or login. For a restricted link it takes the Access Key from `SHARE_ACCESS_KEY` or `--access-key`. It opens encrypted uploads only: a link whose CID turns out to be plain content is refused.
- Every link has its own key pair, so links are independent. A public encrypted upload's link never expires.

**Share Links for private uploads.** A private upload is read through the authenticated path, so its link also carries a claim for that one upload, whose bearer is the link's own key, and a hint of the providers that hold it (`s=` in the fragment, at most 8 `https` origins). `get --share` fetches from the sharer's own private data sets, as the chain lists them, and uses the hint only when that lookup fails or finds none.

- With the Owner wallet, the Owner signs that claim directly, and the link expires after 30 days.
- A session key delegates the claim from the Grant that covers the upload, so the link expires when that Grant does, and the Grant must allow delegation (not `--delegation-depth 0`).
- The web viewer doesn't open private links yet. The recipient runs `filecoin-pin get --share '<link>'`, with `--access-key` for a restricted link; `add` and `get-share-link` print that command.
- `add --private --no-ipfs` can't make a link, but `get-share-link <root-cid> --piece <piece-cid>` makes one that fetches the upload by its piece CID.

Reference: [Share Links](../README.md#share-links).

**Recipient-bound links** (planned, [#784](https://github.com/filecoin-project/filecoin-pin/issues/784)). The recipient's viewer generates its own key pair and sends its public key to the sender, who wraps the share to it. The recipient opens the link without an Access Key, and only their own viewer can open it.

## Format, for integrators

This section describes the bytes as this version writes them: Keysmith format 2. A shared package for reading and writing them is planned ([FilOzone/synapse-sdk#1040](https://github.com/FilOzone/synapse-sdk/issues/1040)).

### CAR-in-CAR packaging

```
input file or folder
  └─ inner CAR    (CARv1, unixfs-v1-2025, anonymous wrapping directory, metadata-first)
      └─ envelope (FEE, encrypted.fee)
          └─ outer CAR (CARv1, the envelope as one UnixFS file)  ← the Piece; its root is the Encrypted Root CID
```

1. **Inner CAR.** The input is imported with the [unixfs-v1-2025 profile](glossary.md#unixfs-v1-2025-profile), so its CIDs match an unencrypted `add`, under an anonymous wrapping directory that holds the input under its own name. Blocks are written metadata-first: every dag-pb node (breadth-first from the root), then every raw leaf in file order, each CID once. A reader learns the whole tree before the first data byte, which lets `decrypt` unpack in one streaming pass and a viewer map a file offset to a byte range. The root of this CAR is the [Plaintext Root CID](glossary.md#plaintext-root-cid).
2. **Envelope.** The inner CAR is encrypted with FEE scheme 2 (chunked AES-256-GCM, STREAM construction) at FEE's default chunk size of 256 KiB, with:
   - `content_type`: `application/vnd.ipld.car` (readers reject anything else);
   - the plaintext length in the header, so truncation is detected;
   - `appMetadata`: exactly Keysmith's `pieceMetadata`, the [Envelope](glossary.md#envelope) labels, which are all a reader needs to derive the key again (`foc/group` only for an upload under a group):
     ```json
     { "foc/v": 2, "foc/own": "<owner, lowercase>", "foc/gkid": "<group key id>", "foc/group": "<group path>", "foc/salt": "<16 random bytes, hex>" }
     ```
   Each upload gets a fresh salt, and so its own key, derived from the group key (or its group's key) and the salt.
3. **Outer CAR.** Filecoin Pin imports the envelope as one UnixFS file, with the same profile and no wrapping directory (`encrypted.fee` is only the piece's `name` metadata). Its root is the [Encrypted Root CID](glossary.md#encrypted-root-cid). Filecoin Pin writes the blocks leaves first, in file order, with the root block last, so the envelope header is in the piece's first block. The CAR format doesn't fix the block order, and other tools may write it differently: the root CID stays the same, but the [Piece CID](glossary.md#piece-cid) changes, since it covers the CAR's exact bytes. Filecoin Pin's readers check a piece by walking from its root, so they accept any order.

### Data set metadata

Encrypted uploads go to their own [Data Sets](glossary.md#data-set) (see [Three kinds of data set](#three-kinds-of-data-set)), tagged with:

| Key | Value |
| --- | --- |
| `foc/enc` | `"1"`: marks the data set as encrypted and versions Filecoin Pin's rules for it |
| `foc/gkid` | The group key id: `0x` and 32 lowercase hex |
| `foc/kc` | A public commitment to the group key, `v2.<hex>`, checked before the group key is reused |
| `read` | `restricted` on a private data set; absent otherwise |
| `source` | `filecoin-pin`, as for every upload |
| `withIPFSIndexing` | Present unless `--no-ipfs` |

- An encrypted upload reuses a data set only when `foc/enc`, `foc/gkid`, `foc/kc` and `read` all match; a missing copy gets a new data set with the same values. Only canonical group key ids are reused, matched exactly.
- A plain upload never reuses a data set carrying `foc/enc`, `foc/gkid`, `foc/kc` or `read`, or Keysmith format 1's `foc/ks`.
- Only the group key id and its commitment are written on chain, and both are public. The keys themselves are never published.

### Grant nodes

A Grant's claim names what it covers: `groupKey` for the whole group key, or `group:<path>` for a group and every group beneath it. A private upload's Share Link carries a claim for `piece:<salt>`, that one upload. A Grant travels as `fgr1_` followed by the base64url Keysmith [Delivery](glossary.md#delivery).

### Share Link

```
<viewer>#v1/<encrypted root CID>&d=<payload>[&s=<providers>][&k=fak1_<key>]
```

Everything is in the URL fragment, so nothing reaches a server. Every value is base64url without padding, except `s`. Each link has its own key pair, T.

- `d`: for a public encrypted upload, a Keysmith piece grant (a CBOR map): the upload's key wrapped to T. For a private upload, a Keysmith [Delivery](glossary.md#delivery) (a CBOR array): a claim chain ending in a `piece:<salt>` claim whose bearer is T, with the CID to fetch as its locator (the root CID, or the piece CID when the sharer passed `--piece`), and the piece's key wrapped to T.
- `s` (private uploads only): a hint of the providers that hold the piece, as comma-separated, URI-encoded `https` origins, at most 8. It is not signed, so `get --share` uses it only when the sharer's providers can't be looked up on chain.
- `k`: T's private key as an [Access Key](glossary.md#access-key); left out of a restricted link, whose Access Key is sent separately.

A reader of a private link signs a fresh read request with T for each fetch and presents it at `<provider>/download/<locator>`.

## Upgrading from 2.x

From 3.0, Filecoin Pin reads and writes Keysmith format 2 only. Uploads, Grants and Share Links made with 2.3 or 2.4 use format 1 (`foc/v: 1`, `foc/ks`, `v1.` commitments, and Keysmith's old "keyspace" and "scope" for group key and group), and 3.0 refuses them with a message that says so.

- **To keep using old encrypted content**, read it with 2.4 and add it again with 3.0 or later:
  ```bash
  npx filecoin-pin@2.4 get <cid> ./restored
  filecoin-pin add ./restored/<name> --encrypt      # or --private
  ```
  From 3.0, Filecoin Pin never reuses 2.x encrypted data sets, so it creates new ones. Root CIDs and Share Links change: send new links to whoever had the old ones.
- **Old data sets keep costing storage** until you terminate them (`filecoin-pin data-set terminate <id>`), once you no longer need the old copies.
- **Run `filecoin-pin login` again** for a format 2 Grant. Grants saved by 2.x don't open, so a session key with only an old Grant can't encrypt or decrypt.
- **Filecoin Pin Drive reads both formats**; the CLI reads format 2 only.

## Further reading

- [README: Encrypted Uploads](../README.md#encrypted-uploads), [Share Links](../README.md#share-links), [Get](../README.md#get), [Login](../README.md#login), [Group key Grants](../README.md#group-key-grants), [Session-Key Permissions](../README.md#session-key-permissions), [Environment Variables](../README.md#environment-variables)
- [Glossary](glossary.md)
- [Retrieving Your Data](retrieval.md)
- Synapse SDK guides: [Encrypt a file](https://docs.filecoin.cloud/developer-guides/encryption/encrypt-a-file/), [Access control](https://docs.filecoin.cloud/developer-guides/encryption/access-control/), [Share encrypted data](https://docs.filecoin.cloud/developer-guides/encryption/share-encrypted-data/), [Keysmith encryption keys](https://docs.filecoin.cloud/developer-guides/encryption/keysmith-encryption-keys/)
- [Keysmith README](https://github.com/FilOzone/synapse-sdk/tree/master/packages/keysmith)
- [Filecoin Encryption Envelope](https://github.com/FilOzone/synapse-sdk/tree/master/packages/filecoin-encryption-envelope) and its draft FRC ([filecoin-project/FIPs#1294](https://github.com/filecoin-project/FIPs/pull/1294))
