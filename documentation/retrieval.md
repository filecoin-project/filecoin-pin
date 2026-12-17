# Retrieving Your Data

Each `filecoin-pin add` reports two CIDs, and they fetch different things:

- [IPFS Root CID](glossary.md#ipfs-root-cid) (`bafy...`) is the root of your content as an IPFS DAG. Use it with IPFS tooling and gateways, the [`/ipfs` retrieval](glossary.md#ipfs-retrieval) paths below.
- [Piece CID](glossary.md#piece-cid) (`bafkzcib...`) commits the whole [CAR](glossary.md#car) that Filecoin Pin packed and stored on chain. Use it to pull those exact bytes back, the [piece retrieval](glossary.md#piece-retrieval) path below.

These two CIDs are [related but distinct](glossary.md#relationship-between-piece-cid-and-ipfs-root-cid); neither can be derived from the other.

Retrieval through IPFS gateways works once [IPNI](glossary.md#ipni) content routing is in place. Filecoin Pin waits for this before printing retrieval URLs. See the [Content Routing FAQ](content-routing-faq.md) for timing.

The simplest way back from the command line is `filecoin-pin get`. Gateways and browsers return an [Encrypted Upload](glossary.md#encrypted-upload) as ciphertext, so use `get` (or `decrypt` on a downloaded file) to read one. They don't serve a private upload at all; see [Private uploads](#private-uploads).

## Fetch with `filecoin-pin get`

```
filecoin-pin get <root-cid> [output-dir]
```

- **Finds providers** through [IPNI](glossary.md#ipni) and, when an address is set (`PRIVATE_KEY`, `WALLET_ADDRESS` or `VIEW_ADDRESS`), the providers of your own [Data Sets](glossary.md#data-set). Your own providers are found even before IPNI has indexed a fresh upload. Listing them is a public read, so no keys are needed.
- **Downloads and verifies:** the CAR comes from the first provider that answers, and every block is checked against its CID. A bad, incomplete or stalled download is discarded and the next provider is tried.
- **Saves** the file or folder into `[output-dir]` (default: the current directory) as `<root-cid>`, numbered `<root-cid>(1)` if that name is taken. Existing files are never touched, and the final path is printed.
- **Decrypts** an Encrypted Upload with the owner wallet (`PRIVATE_KEY`), a session key's Grant, or a [Share Link](glossary.md#share-link) (`--share <link>` with `--access-key`), and saves it under its original name. Plain content needs no credentials.
- **Limits:** lookups and providers have timeouts, and the download is capped at about Synapse's maximum upload size. A CID uploaded in the last few minutes may not be found through IPNI yet, since cid.contact remembers a miss for a while (see the [Content Routing FAQ](content-routing-faq.md)).
- Uploads made with `--no-ipfs` can't be fetched by root CID: download the piece from the provider's `/public/<piece-cid>` endpoint and use `filecoin-pin decrypt`, or, for a private upload, use `get --piece`.

See the [README](../README.md#get) for details.

## Private uploads

An upload made with `filecoin-pin add --private` is stored on a [Private Data Set](glossary.md#private-data-set). Its provider serves it on the authenticated `/download/<cid>` path, to requests signed by the owner wallet, by a session key presenting a [Grant](glossary.md#grant) that covers it, or by the key of a private [Share Link](glossary.md#share-link). Read it with `get` rather than gateways, inbrowser.link, `/ipfs` or `/public/<piece-cid>`.

`get` finds its providers in your private data sets and through [IPNI](glossary.md#ipni). A Curio version with private root advertisements lists the encrypted root CID (and the piece CID) in IPNI with the ACL retrieval protocol (`transport-filecoin-piece-acl`, code `0x0922`). `get` keeps only IPNI providers that advertise that protocol and are approved in the warm storage service, matching the address IPNI gives to the provider's PDP service URL, and sends them requests at the registry's URL. A provider IPNI lists but the registry does not approve never receives a signed request. An approved provider that advertises a root without holding it would still get a short-lived request for that CID, which is why only approved providers qualify. If the registry cannot be read, IPNI providers are not trusted and only your data sets are used. With an older Curio, IPNI lists no private root and `get` uses your data sets alone. Providers that advertise only the ACL protocol are skipped on the public path, where they would answer 404.

```
filecoin-pin get <root-cid> [output-dir]
filecoin-pin get <root-cid> --piece <piece-cid> [output-dir]
```

- `get` finds it by its root CID among the owner's own private data sets, so it needs the owner wallet (`PRIVATE_KEY`) or a session key with a Grant; `VIEW_ADDRESS` is not enough.
- `--piece <piece-cid>` fetches the piece directly. It is the only way to read a `--private --no-ipfs` upload, and `add` prints the command.
- A recipient without a wallet opens a private upload's [Share Link](glossary.md#share-link) with `filecoin-pin get --share '<link>'`; the web viewer doesn't open private links yet.

See [Reading private uploads](encryption.md#reading-private-uploads) in the Encryption guide.

## View it in a browser

```
https://inbrowser.link/ipfs/<root-cid>
```

[inbrowser.link](https://inbrowser.link/) is a verifiable Service Worker Gateway. It fetches the raw blocks and verifies them against the CID inside your browser, using Helia's [`verified-fetch`](https://www.npmjs.com/package/@helia/verified-fetch), before rendering. The public `dweb.link` and `ipfs.io` gateways now [redirect browser navigations here](https://ipshipyard.com/blog/2026-ipfs-gateways-redirect-inbrowser-link/), so this is the link to share.

## Fetch via a public gateway

```
https://dweb.link/ipfs/<root-cid>
```

For hot-linking (e.g., `src` of an `img` tag) and non-browser clients (e.g., `curl`). A browser navigating here is redirected to inbrowser.link; programmatic requests are served directly. `dweb.link` is a [trustless gateway](glossary.md#ipfs-retrieval), so you can request verifiable responses:

- `?format=car` (or `Accept: application/vnd.ipld.car`) returns the [CAR](glossary.md#car) for the whole DAG.
- `Accept: application/vnd.ipld.raw` returns a single raw block.

Public gateways like [dweb.link/ipfs.io are rate-limited and best-effort](https://about.ipfs.io/#public-utility). In production, retrieve through your own [Helia](https://helia.io/) or [Kubo](https://github.com/ipfs/kubo) node, or `verified-fetch`, so verification happens close to your user. Alternatively, run your own [IPFS Gateway](https://docs.ipfs.io/concepts/ipfs-gateway/) that meets your operational requirements.

## Retrieve directly from the Service Provider

Each [Service Provider](glossary.md#service-provider) exposes two endpoints:

- [`/ipfs`](glossary.md#ipfs-retrieval) serves a trustless gateway by IPFS Root CID, the same protocol the public gateways use.
- [`/public/<piece-cid>`](glossary.md#piece-retrieval) serves the [Piece CID](glossary.md#piece-cid): the exact CAR bytes stored and proven on chain, optionally a byte range.

Both return a CAR. `/public/<piece-cid>` gives the stored bytes verbatim. `?format=car` on an `/ipfs` endpoint rebuilds a CAR from per-block retrieval, so the byte layout can differ, but the content and root CID match.

`filecoin-pin get` uses the `/ipfs` endpoint with `?format=car`. For an Encrypted Upload, either CAR can be passed to `filecoin-pin decrypt <file> <output-dir>`, which works offline.
