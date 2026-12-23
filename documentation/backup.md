# How backup works

`filecoin-pin backup <cid-list-file>` copies a list of IPFS CIDs onto [Filecoin Onchain Cloud](glossary.md#filecoin-onchain-cloud). You give it a text file with one [CID](glossary.md#cid) per line; it downloads each one from a trustless gateway, packs them into large [pieces](glossary.md#piece), uploads those pieces to [storage providers](glossary.md#storage-provider), and commits them on chain in batches. Every step is recorded in a local sqlite database, so a killed or crashed run resumes where it left off. It can also read a Google Cloud Storage bucket directly instead of a CID list: see [Backing up a GCS bucket](#backing-up-a-gcs-bucket).

A backup piece is an aggregate: one multi-root [CAR](glossary.md#car) file whose blocks are the concatenated blocks of many source CIDs, each downloaded as its own [member CAR](glossary.md#member-car). The piece is what gets a [Piece CID](glossary.md#piece-cid), gets uploaded, and gets committed; the member CARs exist only on local disk while the piece is being assembled. In `migrate.db` the members are the `pieces` table (one row per source CID) and the aggregates are the `sub_pieces` table (one row per uploaded piece).

This page explains the pipeline and the guarantees behind it. `filecoin-pin migrate` is an alias for the same command, and the state files keep the `migrate` name. For flags and defaults, run `filecoin-pin backup --help`. The CLI defaults to mainnet; pass `--network calibration` to try it on the testnet first.

## Backing up a GCS bucket

`filecoin-pin backup gs://<bucket>[/<prefix>]` reads objects straight from a Google Cloud Storage bucket instead of a CID list. Each object is imported as one UnixFS file with the same settings as `add` (CIDv1, raw leaves), so the CID matches what `add` gives the same bytes (`add` refuses a file that is itself a CAR; this imports it as a plain file), and then goes through the same pack, upload, and commit stages below. `--gateway` does not apply.

Credentials come from [Application Default Credentials](https://cloud.google.com/docs/authentication/application-default-credentials): run `gcloud auth application-default login`, or set `GOOGLE_APPLICATION_CREDENTIALS` to a service account key. Read access to the bucket (`roles/storage.objectViewer`) is enough. For a Requester Pays bucket, set a quota project (`gcloud auth application-default set-quota-project`, or `GOOGLE_CLOUD_QUOTA_PROJECT`) to bill the reads to. Objects encrypted with a customer-supplied key (CSEK) cannot be read.

State for a `gs://` source lives in its own `migrate-gcs.db`, apart from the CID-list `migrate.db` (`--db` overrides either). Rows and staged files are kept per bucket and prefix, so a run of `gs://b/` never downloads, packs or uploads work left over from a run of `gs://a/`. The prefix is matched as written, so `gs://b/x` and `gs://b/x/` are separate runs: switching between them downloads and stores every object again. Its `sources` table maps each object (`gs://bucket/name`) to its root CID, with the size, generation and crc32c from the listing (crc32c is empty for objects encrypted with a customer-managed key, which the listing gives no checksum for). Re-running against the same bucket lists it again and imports only objects that are new or whose generation changed, so a daily re-run is safe and cheap. A listing that stops partway (Ctrl-C, a crash, an outage) resumes from the last object it stored on the next run, and objects are only treated as deleted once a listing finishes. Objects with identical content share one CID and are stored once. Each object is downloaded at the generation that was listed, and as the bytes Cloud Storage serves to a client that accepts gzip: an object uploaded with `Content-Encoding: gzip` is backed up as its gzip bytes, not unzipped. The exception is an object that is already compressed (for example `Content-Type: application/gzip`) and also has `Content-Encoding: gzip`: Cloud Storage [removes the outer gzip layer](https://cloud.google.com/storage/docs/transcoding) of those on every read, so the backup holds the inner file. Setting `Cache-Control: no-transform` on such an object turns that off without changing its generation, so a run after that edit does not re-import it. An object overwritten between the listing and its download is still backed up at the listed generation when the bucket keeps object versions, and the next run picks up the new one; without versioning it fails that run and the next run imports the new one. An object deleted before it was ever imported is dropped from the list on the next run.

### Encrypting bucket objects

`--encrypt` stores each object the way `add --encrypt` stores a file (see the [Encryption guide](encryption.md)): same [Envelope](glossary.md#envelope), and the piece holds only ciphertext. Each source gets its own [Group Key](glossary.md#group-key), whose id is a keyed hash of the source URL as typed (`gs://bucket` or `gs://bucket/prefix`) under a key only the owner wallet derives, so each source lands in its own data sets, a re-run reuses them, and the public `foc/gkid` does not confirm a guessed bucket name. A session key cannot derive that id, so with one (`filecoin-pin login --scopes createDataSet,addPieces,encrypt`) `--encrypt` writes under the Group Key its [Grant](glossary.md#grant) covers instead, as `add --encrypt` does with that key. That changes two things. Every source backed up with the same Grant shares one key and the same data sets, so anyone holding a Grant for that Group Key, or for the group written to, can read all of them. And a source started with `PRIVATE_KEY` cannot continue with a session key, or the other way round, once any of its objects is staged, because the two write under different Group Keys: choose one before a source's first run. A session key holding Grants for several groups and none for the whole Group Key is refused with that `login` command, since `backup` has no `--group`. Restore an object with `filecoin-pin get <cid>`, as for any `add --encrypt` upload; the `sources` table maps each object to that ciphertext CID. Encryption happens while the object streams in, so plaintext never touches disk. Each object is downloaded once; while it is being staged it needs about twice its size on disk, for an encrypted temporary copy next to the envelope being built. Every object gets a fresh key, so identical objects are no longer stored once. `--encrypt` applies only to gs:// sources (content in a CID list is already public on IPFS). As with `add --encrypt`, a `--data-set-id` must already be in the source's Group Key. The `sources` table records each object's Group Key id, and a source keeps its mode once any of its objects is staged: re-running it with the other mode then fails before any upload. Different sources can use different modes.

`--private` implies `--encrypt` and stores the backup on [private data sets](glossary.md#private-data-set), which providers serve only to readers the owner authorized. A private data set takes one sealed file per piece, so each pack of objects is sealed again as one [Envelope](glossary.md#envelope) under a fresh key of the source's Group Key and uploaded as a single piece: packing still keeps a million small objects to a few pieces. The objects inside keep their own envelopes and keys. The pack is sealed as it is assembled and never written to disk unsealed, so it takes no more of the [disk budget](#the-disk-budget) than a plain pack. `--private` takes `--copies 1` for now, cannot be combined with `--egress-provider beam`, and like `--encrypt` is fixed for a source once any of its objects is staged.

## Restoring from a backup

`filecoin-pin restore gs://bucket[/prefix-or-object] <output-dir>` writes backed-up objects back to disk under their object paths. It works for plain, `--encrypt` and `--private` backups, with the same wallet and `--network` as the backup. Name one object to restore just that object, or a prefix to restore everything under it; paths are relative to the folder the source you type ends in, so `gs://bucket/scans/` restores `scans/a.tiff` as `<output-dir>/a.tiff`.

Restore reads the state database the backup wrote, which maps each object to the pack holding it. Run restore on the machine that has it, or copy it and pass `--db`. Without it, a single object can still be fetched with `filecoin-pin get <cid>` if you know its CID.

A backup also stores that map with the data, as a manifest: small pieces in the same data sets, written at the end of each run that changed something. The run prints the manifest's piece CID. With it, any machine that has the same wallet can restore, with no state database:

```sh
filecoin-pin restore gs://bucket/prefix <output-dir> --manifest <piece-cid>
```

To see what a backup holds without restoring it, use `--list` instead of `<output-dir>`: it prints the CID, size and URL of each object, or one JSON object per line with `--json`. To restore one object, give its full URL as the source.

Keep the line with the manifest's piece CID: nothing lists stored manifests yet. The manifest names the bucket and every object, with sizes and checksums. For an `--encrypt` or `--private` backup it is encrypted under the same group key as the objects, so whoever can decrypt the objects can read it. For any other backup it is as public as the objects. Pass `--no-manifest` to `backup` to not store one, and keep the state database then. If a manifest cannot be stored, the run says so and exits 1, and the next run tries again; the objects themselves are backed up either way.

Whole packs are downloaded, about 1000 MiB each, and checked against their piece CID before anything is written, so restoring one object needs room for its pack. A file already in `<output-dir>` is never replaced: one whose CRC32C matches the checksum the bucket listed for the object is skipped, so re-running after a failure resumes, and any other fails that object. Where the bucket listed no CRC32C (CMEK objects), the size is compared instead. Two objects whose names differ only by case cannot both be restored to a case-insensitive file system (the macOS default): the second one fails. An object that changed in the bucket after its last backup is restored at the backed-up version, with a warning; so is one that was deleted from the bucket. The run ends with a `Restore summary:` line and exits 0 only when every matching object is on disk.

## Why not just run `add` in a loop

Two reasons: cost and throughput. Each on-chain `addPieces` transaction can carry up to 40 pieces, and each piece can hold up to about 63.5 GiB. Uploading a 2 MiB CID as its own piece wastes both dimensions. Backup packs many source CIDs into one ~1000 MiB multi-root [CAR](glossary.md#car) and commits up to 40 of those pieces per transaction, so a million small files does not mean a million transactions.

## The pipeline

Four stages run concurrently, connected by a disk budget:

```
download + verify --> pack --> upload --> commit --> evict
        ^                                              |
        +-------------- disk budget freed <------------+
```

1. **Download and verify.** Each CID is fetched from a trustless gateway as a CAR, once. There is no default gateway: `--gateway` names the trustless gateway that serves your content (repeatable, tried in order). In a single pass the bytes are written to a member file on disk while every block is hash-checked against its CID, the DAG is walked to confirm every reachable link is present, and the [CommP](glossary.md#commp) is computed. A truncated or corrupt gateway response fails that CID loudly instead of backing up incomplete data. The bytes that were verified are the bytes on disk, and later the bytes uploaded. For a `gs://` source this stage downloads each object from the bucket and builds its member file locally instead; that file is only hashed (sha256, for resume), since the importer wrote every block and the piece's CommP is computed when it is packed. Verification supports sha2-256 and sha2-512 multihashes (plus identity CIDs); a DAG hashed with anything else, such as blake2b, fails that CID with a `no hasher` error.
2. **Pack.** When enough verified members accumulate to fill a piece (default target 1000 MiB), they are bin-packed and assembled into one multi-root CAR, streamed disk-to-disk. The assembled piece's CommP is computed during assembly. Member files are deleted only after the piece and its member list are recorded atomically. A CID too large to share a piece ships alone; a CID over the per-piece upload cap (about 63.5 GiB) cannot be backed up on this path and is reported, not dropped silently.
3. **Upload.** Each packed piece is stored on the primary provider over HTTP. Secondary copies pull provider-to-provider from the primary, so your bandwidth is spent once per piece regardless of `--copies`. A stored-but-uncommitted piece is "parked": [Curio](glossary.md#curio) garbage-collects parked pieces after a window (roughly 2 hours, provider-configurable, not discoverable), which is why commit timing matters.
4. **Commit and evict.** Parked pieces are flushed through one `addPieces` transaction when the batch reaches 40, when the oldest parked piece nears the assumed GC window (the margin adapts to observed confirmation times), or when the source drains. Once a piece is committed on chain, its staged file is deleted, which frees disk budget and unblocks the download stage.

### Slow IPFS gateways

Backup puts no limit on the total download time for a [CAR](glossary.md#car). For each gateway attempt, it checks how much data arrived in each full five-minute window spent waiting for the response body. Local verification and disk writes do not count toward that time.

If a window delivers less than 300 KiB (1 KiB/s on average), backup cancels the download, frees its staging space, and tries the next `--gateway` in order. If all gateways time out, backup lists the [CID](glossary.md#cid) as failed and continues. Re-run the backup to retry it.

## The disk budget

At startup, backup measures free space in its staging directory and takes a budget (capped by `--max-staged-bytes` if you set it). Everything staged counts against it: member files, in-flight downloads, the piece being assembled, and packed pieces not yet committed. When the budget is full, downloads block until eviction frees space. A `gs://` object reserves its listed size plus CAR framing before it downloads, and one that cannot fit is failed without reading it, even when its content would deduplicate into a smaller CAR.

The budget is the whole flow-control mechanism. A bounded pipeline runs at the speed of its slowest stage automatically, and it keeps adapting when the gateway throttles or a provider slows down. If your disk is smaller than your backup, the pipeline cycles through it; a full staging directory is the normal steady state, not a failure. A budget too small to assemble even one piece is refused up front with a clear error.

## The GC window

Committing every piece individually would be safe but wasteful; waiting for a full batch of 40 risks the provider garbage-collecting the oldest parked piece first. Backup starts from a conservative window guess (60 minutes, `--assumed-window-minutes`) and flushes a partial batch whenever the oldest parked piece gets close. The costs are asymmetric (an early flush costs one extra transaction, a collected piece costs a full re-upload), so every tie breaks toward flushing sooner. When a commit is rejected because a piece was already collected, the window estimate is lowered from the evidence and the piece is re-uploaded. The estimate only ever moves down.

## Resume

State lives in `migrate.db` under the filecoin-pin data directory (`--db` overrides it). Kill the process at any point and re-run with the same CID list:

- Downloaded members are verified against their recorded hash and reused; anything missing or corrupt is re-downloaded, and only that CID.
- Packed pieces on disk are re-verified and re-enter the upload queue.
- A commit whose outcome is unknown (the process died mid-transaction) is never blindly retried. Resume checks the transaction receipt first: if the `PiecesAdded` event is on chain, the piece is marked committed; if not, it re-queues. A blind retry could add the same piece to your [data set](glossary.md#data-set) twice, so rows that cannot be resolved either way stay flagged and the run exits non-zero.
- Nothing staged is deleted until the piece it belongs to is committed for every copy that still needs the local bytes.
- Unfinished uploads are finished on the provider that holds them. If a resumed run would pick a different provider (for example, one failed the SDK's health check), it stops before downloading and names the `--provider-id` flags to re-run with.

Only one run per source works at a time: a second one started while the first is still going (a schedule overtaking a long first backup, say) exits with `another backup is using <staging directory>` and changes nothing. CID-list backups for one wallet and network share a staging directory, so they also run one at a time. The lock ends with the run that holds it, including one that was killed.

## Data sets and cost

Backup writes into its own [data sets](glossary.md#data-set), tagged with `migrate: true` [metadata](glossary.md#metadata), separate from the data sets `add` and `import` use. Pass `--data-set-id` to target an existing one instead. Backup uploads are plain, so `--data-set-id` must name a public data set: an encrypted or [private](glossary.md#private-data-set) one is refused before anything is downloaded.

Egress defaults to `none` for backup: bulk archives will not pay [FilBeam](glossary.md#filbeam-egress) CDN lockup unless you ask for it with `--egress-provider beam`. Storage costs are the same as any other upload; run `filecoin-pin payments status` before a large migration.

## What the exit code means

`0` means every CID in the list is committed on chain at the requested number of copies. Anything short of that (failed downloads, over-cap CIDs, unresolved commits, missing copies) exits `1`, and the summary printed at the end says exactly which CIDs need attention (the full record lives in `migrate.db`). Re-running is always safe.
