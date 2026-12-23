/**
 * Migrate state store, backed by Node's built-in node:sqlite (no dependency).
 *
 * The database is the single source of truth for a migration run: each source
 * CID's piece commitment and member file, the packed piece it landed in, and
 * the per-provider upload lifecycle. A run resumes from here after any
 * interruption. Rows are scoped per network and owner address so one
 * `migrate.db` serves development runs against different networks and wallets
 * without cross-talk.
 *
 * Concurrent runs against the same file are unsupported: WAL mode plus
 * `busy_timeout` keep a second process from corrupting state, but two live
 * runners would race the same work items.
 */

import { existsSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'

export type PieceStatus = 'pending' | 'done' | 'failed' | 'oversized'

/**
 * Failure taxonomy set alongside `pieces.error` so operators can triage by
 * category rather than parsing free-form error strings.
 */
export type FailureCategory =
  | 'source_gateway_429'
  | 'source_gateway_5xx'
  | 'source_gateway_network'
  | 'source_gateway_timeout'
  | 'source_not_found'
  | 'car_incomplete'
  | 'car_root_mismatch'
  | 'car_block_mismatch'
  | 'commp_mismatch'
  | 'unsupported_block'
  | 'oversized'
  | 'staging_budget'
  | 'other'

/**
 * Packed piece lifecycle. A sub-piece is a synthetic multi-root CAR that
 * groups M source CIDs into one uploadable piece. `built` means the assembled
 * CAR is on disk (under the staging directory) and its commitment matched;
 * `failed` is set if assembly produced a different commitment than planned.
 */
export type SubPieceStatus = 'built' | 'failed'

export interface SubPieceRow {
  subPieceCid: string
  assembledCarLength: number
  assembledSha256: string | null
  targetSizeBytes: number
  /** Local CAR file for the assembled sub-piece. */
  carPath: string | null
  status: SubPieceStatus
}

export interface PieceRow {
  cid: string
  pieceCid: string | null
  rawSize: number | null
  gateway: string | null
  url: string | null
  /** Verified member CAR file on disk; null until the download completes. */
  memberCarPath: string | null
  /** sha256 of the member CAR bytes, for resume re-verification. */
  memberSha256: string | null
  status: PieceStatus
  error: string | null
}

/**
 * Direct-upload lifecycle, per (sub-piece, provider) pair: the migrate
 * command stores the same CAR on every provider copy independently.
 *
 *   parked           the provider holds the bytes; nothing on-chain. Curio
 *                    garbage-collects parked pieces after an undiscoverable
 *                    window (~2h default), so parked_at drives the flush timer
 *   add_unconfirmed  an addPieces batch containing this piece was attempted;
 *                    outcome unknown. Never auto-reset into a blind re-add
 *   committed        addPieces landed; data_set_id/piece_id/tx_hash are final
 *   collected        the provider garbage-collected the parked piece before
 *                    commit; the piece must be stored (or pulled) again
 *   failed           store, pull, or commit failed for a non-GC reason
 */
export type UploadStatus = 'parked' | 'add_unconfirmed' | 'committed' | 'collected' | 'failed'

export type UploadRole = 'primary' | 'secondary'

export interface UploadRow {
  subPieceCid: string
  providerId: string
  role: UploadRole
  dataSetId: string | null
  status: UploadStatus
  /** ISO timestamp of store() completion: the moment the GC clock starts. */
  parkedAt: string
  txHash: string | null
  pieceId: string | null
  committedAt: string | null
  /** Timestamp of the row's last state transition. */
  updatedAt: string
  error: string | null
}

/** What a verified member download records on its piece row. */
export interface StagedMemberInfo {
  pieceCid: string | null
  rawSize: number
  gateway: string
  url: string
  memberCarPath: string
  memberSha256: string
}

/** One backed-up object and the committed pack (piece) that holds it. */
export interface RestoreRow {
  url: string
  cid: string
  /** Size of the backed-up version; null where an older database had already lost it to a newer listing. */
  size: number | null
  /** The bucket's CRC32C of the backed-up version, when the listing gave one. */
  crc32c: string | null
  encrypted: 0 | 1
  /** The object changed in the bucket since; `cid` is the older version, the last one backed up. */
  stale: 0 | 1
  /** When a complete listing first no longer showed the object; null while it is in the bucket. */
  deletedAt: string | null
  pieceCid: string
  private: 0 | 1
}

/** A `gs://` object as a stored manifest records it, with the committed pack that holds it, if one does. */
export interface ManifestRow {
  url: string
  /** Null when no version of the object is in a committed pack. */
  pieceCid: string | null
  pieceSize: number | null
  cid: string
  size: number | null
  generation: string
  crc32c: string | null
  deletedAt: string | null
  error: string | null
  /** The bucket listed a newer version since. */
  stale: 0 | 1
}

/** The last manifest stored for a source: what the next one follows. */
export interface StoredManifest {
  sourceId: string
  seq: number
  headPieceCid: string
  /** Hash of the records and copies it holds, to tell whether a new one would say anything new. */
  digest: string
}

export class MigrationDB {
  #db: DatabaseSync
  /** The sqlite file path this instance opened, so callers can echo it back. */
  readonly path: string
  /** Network + owner-address scope for every row this instance touches. */
  readonly scope: string

  constructor(path: string, scope: string) {
    this.path = path
    this.scope = scope
    this.#db = new DatabaseSync(path)
    // busy_timeout must come before any other exec: even setting WAL needs
    // the write lock, and a sibling process holding it will error out the
    // very first pragma without this. Without busy_timeout, the sqlite layer
    // surfaces SQLITE_BUSY as `disk I/O error`.
    this.#db.exec('PRAGMA busy_timeout = 5000')
    this.#db.exec('PRAGMA journal_mode = WAL')
    // Foreign keys are enforced: node:sqlite opens with
    // enableForeignKeyConstraints = true (covered by a test).
    this.#migrate()
  }

  /**
   * What a restore of `url` (one object, else every object whose URL starts with it) needs, across
   * the sources of `owner` (`network:address:`) in the DB at `path`: each backed-up object with the
   * committed pack holding it, and how many matching objects have no committed pack yet. An object
   * backed up under several sources (`gs://bk/` and `gs://bk/x/`) comes back once, at its newest version.
   */
  static restorePlan(
    path: string,
    owner: string,
    url: string
  ): { objects: RestoreRow[]; notBackedUp: number; recorded: string[] } {
    const db = new MigrationDB(path, '')
    try {
      const mine = 'substr(s.scope, 1, length(?1)) = ?1'
      const exact = db.#db.prepare(`SELECT 1 FROM sources s WHERE ${mine} AND s.url = ?2 LIMIT 1`).get(owner, url)
      const match = exact == null ? 'substr(s.url, 1, length(?2)) = ?2' : 's.url = ?2'
      const objects = db.#db
        .prepare(
          // Generations are decimal strings, so longer then greater is newer.
          `SELECT url, cid, size, crc32c, encrypted, stale, deletedAt, pieceCid, private FROM (
             SELECT s.url, v.cid, v.size, v.crc32c, s.deleted_at AS deletedAt, s.group_key_id IS NOT NULL AS encrypted,
                    v.generation IS NOT s.generation AS stale, m.sub_piece_cid AS pieceCid,
                    COALESCE((SELECT private FROM source_modes WHERE scope = s.scope), 0) AS private,
                    row_number() OVER (PARTITION BY s.url
                      ORDER BY length(v.generation) DESC, v.generation DESC, m.sub_piece_cid) AS pick
             FROM sources s
             JOIN source_versions v ON v.scope = s.scope AND v.url = s.url
             JOIN sub_piece_members m ON m.scope = s.scope AND m.member_cid = v.cid
             WHERE ${mine} AND ${match} AND EXISTS (
               SELECT 1 FROM uploads u
               WHERE u.scope = s.scope AND u.sub_piece_cid = m.sub_piece_cid AND u.status = 'committed'))
           WHERE pick = 1
           ORDER BY pieceCid, url`
        )
        .all(owner, url) as unknown as RestoreRow[]
      const total = db.#db
        .prepare(`SELECT count(DISTINCT s.url) AS n FROM sources s WHERE ${mine} AND ${match}`)
        .get(owner, url)
      const recorded = db.#db.prepare(`SELECT scope FROM source_modes s WHERE ${mine} ORDER BY scope`).all(owner)
      return {
        objects,
        notBackedUp: Number(total?.n ?? 0) - objects.length,
        recorded: recorded.map((r) => String(r.scope).slice(owner.length)),
      }
    } finally {
      db.close()
    }
  }

  /**
   * Every object of this source at its newest committed version, in an order that only changes when
   * the backup does.
   */
  manifestRows(): ManifestRow[] {
    return this.#db
      .prepare(
        `WITH held AS (
           SELECT v.url, v.cid, v.generation, v.size, v.crc32c, m.sub_piece_cid AS pieceCid,
                  row_number() OVER (PARTITION BY v.url
                    ORDER BY length(v.generation) DESC, v.generation DESC, m.sub_piece_cid) AS pick
           FROM source_versions v
           JOIN sub_piece_members m ON m.scope = v.scope AND m.member_cid = v.cid
           WHERE v.scope = ?1 AND EXISTS (
             SELECT 1 FROM uploads u
             WHERE u.scope = m.scope AND u.sub_piece_cid = m.sub_piece_cid AND u.status = 'committed'))
         SELECT s.url, h.pieceCid, p.assembled_car_length AS pieceSize, h.cid, h.size, h.generation, h.crc32c,
                s.deleted_at AS deletedAt, s.error, h.generation IS NOT s.generation AS stale
         FROM sources s
         LEFT JOIN held h ON h.url = s.url AND h.pick = 1
         LEFT JOIN sub_pieces p ON p.scope = s.scope AND p.sub_piece_cid = h.pieceCid
         WHERE s.scope = ?1 ORDER BY h.pieceCid, s.url`
      )
      .all(this.scope) as unknown as ManifestRow[]
  }

  /** Where each pack of this source is committed. */
  committedCopies(): Array<{ pieceCid: string; providerId: string; dataSetId: string }> {
    return this.#db
      .prepare(
        `SELECT sub_piece_cid AS pieceCid, provider_id AS providerId, data_set_id AS dataSetId FROM uploads
         WHERE scope = ? AND status = 'committed' AND data_set_id IS NOT NULL
         ORDER BY sub_piece_cid, role, provider_id`
      )
      .all(this.scope) as unknown as Array<{ pieceCid: string; providerId: string; dataSetId: string }>
  }

  storedManifest(): StoredManifest | null {
    const row = this.#db
      .prepare(
        'SELECT source_id AS sourceId, seq, head_piece_cid AS headPieceCid, digest FROM manifests WHERE scope = ?'
      )
      .get(this.scope) as StoredManifest | undefined
    return row ?? null
  }

  recordManifest(manifest: StoredManifest): void {
    this.#db
      .prepare(
        `INSERT INTO manifests (scope, source_id, seq, head_piece_cid, digest, stored_at) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(scope) DO UPDATE SET source_id = excluded.source_id, seq = excluded.seq,
           head_piece_cid = excluded.head_piece_cid, digest = excluded.digest, stored_at = excluded.stored_at`
      )
      .run(
        this.scope,
        manifest.sourceId,
        manifest.seq,
        manifest.headPieceCid,
        manifest.digest,
        new Date().toISOString()
      )
  }

  /** Whether any wallet or network has state for `source` (`gs://bucket/prefix`) in the DB at `path`. */
  static hasSourceState(path: string, source: string): boolean {
    if (!existsSync(path)) return false
    const db = new MigrationDB(path, '')
    try {
      const suffix = `:${source}`
      return (
        db.#db.prepare('SELECT 1 FROM sources WHERE substr(scope, -length(?)) = ? LIMIT 1').get(suffix, suffix) != null
      )
    } finally {
      db.close()
    }
  }

  #migrate(): void {
    // sub_pieces / sub_piece_members hold the packed multi-root CAR groups
    // (each one is a single uploadable piece).
    this.#db.exec(`
      CREATE TABLE IF NOT EXISTS pieces (
        scope            TEXT NOT NULL,
        cid              TEXT NOT NULL,
        piece_cid        TEXT,
        raw_size         INTEGER,
        gateway          TEXT,
        url              TEXT,
        member_car_path  TEXT,
        member_sha256    TEXT,
        status           TEXT NOT NULL DEFAULT 'pending',
        error            TEXT,
        failure_category TEXT,
        updated_at       TEXT NOT NULL,
        PRIMARY KEY (scope, cid)
      );
      CREATE TABLE IF NOT EXISTS sub_pieces (
        scope                 TEXT NOT NULL,
        sub_piece_cid         TEXT NOT NULL,
        assembled_car_length  INTEGER NOT NULL,
        assembled_sha256      TEXT,
        target_size_bytes     INTEGER NOT NULL,
        car_path              TEXT NOT NULL,
        status                TEXT NOT NULL DEFAULT 'built',
        built_at              TEXT,
        error                 TEXT,
        created_at            TEXT NOT NULL,
        PRIMARY KEY (scope, sub_piece_cid)
      );
      CREATE TABLE IF NOT EXISTS sub_piece_members (
        scope             TEXT NOT NULL,
        sub_piece_cid     TEXT NOT NULL,
        member_cid        TEXT NOT NULL,
        member_sort_order INTEGER NOT NULL,
        member_sha256     TEXT,
        member_raw_size   INTEGER,
        PRIMARY KEY (scope, sub_piece_cid, member_cid),
        FOREIGN KEY (scope, sub_piece_cid) REFERENCES sub_pieces(scope, sub_piece_cid),
        FOREIGN KEY (scope, member_cid) REFERENCES pieces(scope, cid)
      );
      -- A member belongs to at most one sub-piece: double-packing a source
      -- CID must fail at the store, not survive as silent corruption.
      CREATE UNIQUE INDEX IF NOT EXISTS idx_sub_piece_members_member
        ON sub_piece_members (scope, member_cid);
      CREATE TABLE IF NOT EXISTS uploads (
        scope         TEXT NOT NULL,
        sub_piece_cid TEXT NOT NULL,
        provider_id   TEXT NOT NULL,
        role          TEXT NOT NULL,
        data_set_id   TEXT,
        status        TEXT NOT NULL DEFAULT 'parked',
        parked_at     TEXT NOT NULL,
        tx_hash       TEXT,
        piece_id      TEXT,
        committed_at  TEXT,
        error         TEXT,
        updated_at    TEXT NOT NULL,
        PRIMARY KEY (scope, sub_piece_cid, provider_id),
        FOREIGN KEY (scope, sub_piece_cid) REFERENCES sub_pieces(scope, sub_piece_cid)
      );
      -- Object-store items (gs://bucket/name) and the root CID each imported
      -- to; the manifest a restore walks. generation changes on every overwrite;
      -- crc32c is the listing's content hash, absent for CMEK objects. cid stays
      -- on the last imported version (cid_generation, cid_size, cid_crc32c) until a newer one lands.
      -- deleted_at is when a complete listing first no longer showed the object.
      -- group_key_id is the --encrypt group key (foc/gkid), NULL for plain.
      CREATE TABLE IF NOT EXISTS sources (
        scope            TEXT NOT NULL,
        url              TEXT NOT NULL,
        size             INTEGER NOT NULL,
        generation       TEXT NOT NULL,
        crc32c           TEXT,
        cid              TEXT,
        cid_generation   TEXT,
        cid_size         INTEGER,
        cid_crc32c       TEXT,
        deleted_at       TEXT,
        error            TEXT,
        failure_category TEXT,
        group_key_id     TEXT,
        updated_at       TEXT NOT NULL,
        PRIMARY KEY (scope, url)
      );
      CREATE INDEX IF NOT EXISTS idx_sources_cid ON sources (scope, cid);
      CREATE TABLE IF NOT EXISTS listed (
        scope TEXT NOT NULL,
        url   TEXT NOT NULL,
        PRIMARY KEY (scope, url)
      );
      CREATE INDEX IF NOT EXISTS idx_pieces_unpacked ON pieces (scope, raw_size)
        WHERE status='done' AND member_car_path IS NOT NULL;
      -- The mode a scope's objects are registered in, fixed once one is staged.
      -- Outlives its sources rows: a replaced version's staged piece is on none of them.
      CREATE TABLE IF NOT EXISTS source_modes (
        scope        TEXT PRIMARY KEY,
        group_key_id TEXT,
        private      INTEGER NOT NULL DEFAULT 0
      );
      -- The newest manifest stored with each source's backup (see manifest.ts).
      CREATE TABLE IF NOT EXISTS manifests (
        scope          TEXT PRIMARY KEY,
        source_id      TEXT NOT NULL,
        seq            INTEGER NOT NULL,
        head_piece_cid TEXT NOT NULL,
        digest         TEXT NOT NULL,
        stored_at      TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS provider_windows (
        scope             TEXT NOT NULL,
        provider_id       TEXT NOT NULL,
        assumed_window_ms INTEGER NOT NULL,
        updated_at        TEXT NOT NULL,
        PRIMARY KEY (scope, provider_id)
      );
      -- An object's last committed version, once a newer one is imported: what a restore falls back
      -- to until the newer one is committed too.
      CREATE TABLE IF NOT EXISTS kept_versions (
        scope      TEXT NOT NULL,
        url        TEXT NOT NULL,
        cid        TEXT NOT NULL,
        generation TEXT NOT NULL,
        size       INTEGER,
        crc32c     TEXT,
        PRIMARY KEY (scope, url)
      );
      -- 3.0.0 kept the mode only on the sources rows, all of one mode per scope. Should a scope's
      -- rows disagree anyway, max() settles on a group key over plain, not on an arbitrary row.
      INSERT OR IGNORE INTO source_modes (scope, group_key_id)
        SELECT scope, max(group_key_id) FROM sources GROUP BY scope;
    `)
    const modeColumns = this.#db.prepare('PRAGMA table_info(source_modes)').all() as Array<{ name: string }>
    if (!modeColumns.some((column) => column.name === 'private')) {
      this.#db.exec('ALTER TABLE source_modes ADD COLUMN private INTEGER NOT NULL DEFAULT 0')
    }
    const sourceColumns = this.#db.prepare('PRAGMA table_info(sources)').all() as Array<{ name: string }>
    if (!sourceColumns.some((column) => column.name === 'cid_size')) {
      this.#transaction(() => {
        this.#db.exec(`
          ALTER TABLE sources ADD COLUMN cid_size INTEGER;
          ALTER TABLE sources ADD COLUMN cid_crc32c TEXT;
          ALTER TABLE sources ADD COLUMN deleted_at TEXT;
          -- Where a newer version was listed since, the backed-up one's size and checksum are gone: they stay NULL.
          UPDATE sources SET cid_size = size, cid_crc32c = crc32c WHERE cid_generation = generation;
        `)
      })
    }
    // Both versions of an object that may be stored; a restore takes the newest in a committed pack.
    // Recreated on every open, after the columns it reads exist.
    this.#db.exec(`
      CREATE TEMP VIEW source_versions AS
        SELECT scope, url, cid, cid_generation AS generation, cid_size AS size, cid_crc32c AS crc32c
          FROM sources WHERE cid IS NOT NULL
        UNION ALL
        SELECT scope, url, cid, generation, size, crc32c FROM kept_versions;
    `)
  }

  /** Register CIDs for processing. Existing rows are left untouched (resumable). */
  addCids(cids: string[]): void {
    const stmt = this.#db.prepare(
      `INSERT INTO pieces (scope, cid, status, updated_at) VALUES (?, ?, 'pending', ?)
       ON CONFLICT(scope, cid) DO NOTHING`
    )
    const now = new Date().toISOString()
    for (const cid of cids) {
      stmt.run(this.scope, cid, now)
    }
  }

  /** CIDs not yet downloaded and verified. Failed CIDs re-enter the queue. */
  /** CIDs that exceed the per-piece upload cap, from this and earlier runs. */
  oversizedCids(): string[] {
    return this.#db
      .prepare(`SELECT cid FROM pieces WHERE scope = ? AND status = 'oversized' ORDER BY cid`)
      .all(this.scope)
      .map((row) => (row as { cid: string }).cid)
  }

  pendingCids(): string[] {
    const rows = this.#db
      .prepare(`SELECT cid FROM pieces WHERE scope = ? AND status IN ('pending', 'failed') ORDER BY cid`)
      .all(this.scope)
    return rows.map((r) => (r as { cid: string }).cid)
  }

  /** Record a verified member download: commP, sizes, and the on-disk CAR file. */
  recordPieceSuccess(cid: string, info: StagedMemberInfo): void {
    this.#db
      .prepare(
        `UPDATE pieces SET piece_cid=?, raw_size=?, gateway=?, url=?,
                            member_car_path=?, member_sha256=?,
                            status='done', error=NULL, failure_category=NULL, updated_at=?
         WHERE scope=? AND cid=?`
      )
      .run(
        info.pieceCid,
        info.rawSize,
        info.gateway,
        info.url,
        info.memberCarPath,
        info.memberSha256,
        new Date().toISOString(),
        this.scope,
        cid
      )
  }

  /**
   * Throws if the scope has staged work under another group key or the other `--encrypt` mode.
   * `staging` also refuses a scope with nothing staged yet: the mode it was registered in is the one to stage in.
   * `private` is `--private`; left out, the recorded visibility is not compared.
   */
  assertSourceMode(
    groupKeyId?: string,
    { staging = false, private: isPrivate }: { staging?: boolean; private?: boolean } = {}
  ): void {
    const other = this.#db
      .prepare(
        `SELECT group_key_id, private FROM source_modes
         WHERE scope = ?1 AND (group_key_id IS NOT ?2 OR (?4 IS NOT NULL AND private IS NOT ?4))
           AND (?3 OR EXISTS (SELECT 1 FROM pieces WHERE scope = ?1))`
      )
      .get(this.scope, groupKeyId ?? null, staging ? 1 : 0, isPrivate == null ? null : Number(isPrivate)) as
      | { group_key_id: string | null; private: number }
      | undefined
    if (other != null) {
      const mode = (id: string | null, priv: boolean): string => {
        if (id == null) return 'without --encrypt'
        return `with ${priv ? '--private' : '--encrypt'} under group key ${id}`
      }
      throw new Error(
        `this source was migrated ${mode(other.group_key_id, other.private === 1)} in ${this.path}, not ${mode(groupKeyId ?? null, isPrivate ?? other.private === 1)}; re-run it that way`
      )
    }
  }

  /**
   * Record the mode this run lists the scope in and relabel the objects already registered.
   * Throws as `assertSourceMode` does: only a scope with nothing staged changes mode.
   */
  recordSourceMode(groupKeyId?: string, { private: isPrivate = false }: { private?: boolean } = {}): void {
    this.assertSourceMode(groupKeyId, { private: isPrivate })
    this.#transaction(() => this.#setSourceMode(groupKeyId, isPrivate))
  }

  /** Without `isPrivate` the recorded visibility stays. */
  #setSourceMode(groupKeyId?: string, isPrivate?: boolean): void {
    this.#db
      .prepare(
        `INSERT INTO source_modes (scope, group_key_id, private) VALUES (?1, ?2, COALESCE(?3, 0))
         ON CONFLICT(scope) DO UPDATE SET group_key_id = excluded.group_key_id, private = COALESCE(?3, private)`
      )
      .run(this.scope, groupKeyId ?? null, isPrivate == null ? null : Number(isPrivate))
    this.#db
      .prepare('UPDATE sources SET group_key_id = ?2 WHERE scope = ?1 AND group_key_id IS NOT ?2')
      .run(this.scope, groupKeyId ?? null)
  }

  /**
   * Register listed objects under `groupKeyId` (`--encrypt`) or none. Unchanged ones keep their CID;
   * a new generation re-queues the import. Throws, registering nothing, if the scope has staged work
   * under another group key or the other `--encrypt` mode: that work would ship with this run's.
   * A scope with nothing staged moves to this run's mode, its registered objects with it.
   */
  addSources(
    objects: Array<{ url: string; size: number; generation: string; crc32c: string | null }>,
    groupKeyId?: string
  ): void {
    this.assertSourceMode(groupKeyId)
    const stmt = this.#db.prepare(
      `INSERT INTO sources (scope, url, size, generation, crc32c, group_key_id, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(scope, url) DO UPDATE SET size = excluded.size, generation = excluded.generation,
         crc32c = excluded.crc32c, deleted_at = NULL, error = NULL, failure_category = NULL,
         updated_at = excluded.updated_at
       WHERE sources.generation != excluded.generation OR sources.deleted_at IS NOT NULL`
    )
    const listed = this.#db.prepare('INSERT OR IGNORE INTO listed (scope, url) VALUES (?, ?)')
    const now = new Date().toISOString()
    this.#transaction(() => {
      if (objects.length > 0) this.#setSourceMode(groupKeyId)
      for (const o of objects) {
        stmt.run(this.scope, o.url, o.size, o.generation, o.crc32c, groupKeyId ?? null, now)
        listed.run(this.scope, o.url)
      }
      this.dropOrphanedSourcePieces()
    })
  }

  /** The last object an unfinished listing reached, to resume from. */
  listingCursor(): string | null {
    const row = this.#db.prepare('SELECT max(url) AS url FROM listed WHERE scope = ?').get(this.scope)
    return (row as { url: string | null }).url
  }

  #transaction<T>(fn: () => T): T {
    this.#db.exec('BEGIN')
    try {
      const result = fn()
      this.#db.exec('COMMIT')
      return result
    } catch (err) {
      this.#db.exec('ROLLBACK')
      throw err
    }
  }

  /**
   * End a complete listing. Objects it did not reach are gone from the bucket: forget those with no
   * finished import (they could only fail every run), and keep the rest at their imported version.
   * Returns how many objects remain.
   */
  finishListing(): number {
    const unlisted = 'scope = ? AND url NOT IN (SELECT url FROM listed WHERE scope = ?)'
    const unfinished = `(cid IS NULL
             OR cid IN (SELECT cid FROM pieces WHERE scope = sources.scope AND status != 'done'))`
    return this.#transaction(() => {
      // The newer version can no longer be read, so go back to the one that is stored.
      this.#db
        .prepare(
          `UPDATE sources SET (cid, cid_generation, cid_size, cid_crc32c) =
             (SELECT cid, generation, size, crc32c FROM kept_versions k WHERE k.scope = sources.scope AND k.url = sources.url)
           WHERE ${unlisted} AND ${unfinished}
             AND EXISTS (SELECT 1 FROM kept_versions k WHERE k.scope = sources.scope AND k.url = sources.url)`
        )
        .run(this.scope, this.scope)
      this.#db.prepare(`DELETE FROM sources WHERE ${unlisted} AND ${unfinished}`).run(this.scope, this.scope)
      this.#db
        .prepare(
          `UPDATE sources SET generation = cid_generation, size = COALESCE(cid_size, size),
             crc32c = IIF(cid_size IS NULL, crc32c, cid_crc32c), deleted_at = COALESCE(deleted_at, ?),
             error = NULL, failure_category = NULL
           WHERE ${unlisted}`
        )
        .run(new Date().toISOString(), this.scope, this.scope)
      this.#db.prepare('DELETE FROM listed WHERE scope = ?').run(this.scope)
      const row = this.#db.prepare('SELECT count(*) AS n FROM sources WHERE scope = ?').get(this.scope)
      return (row as { n: number }).n
    })
  }

  /** Unfinished bucket pieces no object maps to (just `cid`, when given): nothing re-queues them, so they would fail every later run. */
  dropOrphanedSourcePieces(cid: string | null = null): void {
    this.#db
      .prepare(
        `DELETE FROM pieces WHERE scope = ? AND gateway = 'gcs' AND status IN ('pending', 'failed', 'oversized')
           AND (? IS NULL OR cid = ?)
           AND NOT EXISTS (SELECT 1 FROM sources o WHERE o.scope = pieces.scope AND o.cid = pieces.cid)`
      )
      .run(this.scope, cid, cid)
  }

  /** Bytes of listed objects with no copy committed at their current generation, skipping any over `maxBytes`. */
  uncommittedSourceBytes(maxBytes: number): number {
    const row = this.#db
      .prepare(
        `SELECT COALESCE(SUM(s.size), 0) AS n FROM sources s
         WHERE s.scope = ? AND s.size <= ? AND NOT (
           s.generation IS s.cid_generation AND EXISTS (
             SELECT 1 FROM sub_piece_members m
             JOIN uploads u ON u.scope = m.scope AND u.sub_piece_cid = m.sub_piece_cid
             WHERE m.scope = s.scope AND m.member_cid = s.cid AND u.role = 'primary' AND u.status = 'committed'
           )
         )`
      )
      .get(this.scope, maxBytes)
    return Number((row as { n: number }).n)
  }

  sourceSize(url: string): number {
    const row = this.#db.prepare('SELECT size FROM sources WHERE scope = ? AND url = ?').get(this.scope, url)
    return (row as { size: number }).size
  }

  /** The generation an object was listed at. */
  sourceGeneration(url: string): string {
    const row = this.#db.prepare('SELECT generation FROM sources WHERE scope = ? AND url = ?').get(this.scope, url)
    return (row as { generation: string }).generation
  }

  /** Objects not yet imported, or whose imported piece went back to pending. */
  pendingSources(): string[] {
    return this.#db
      .prepare(
        `SELECT s.url FROM sources s LEFT JOIN pieces p ON p.scope = s.scope AND p.cid = s.cid
         WHERE s.scope = ? AND (s.cid IS NULL OR s.cid_generation != s.generation OR p.status IN ('pending', 'failed'))
         ORDER BY s.url`
      )
      .all(this.scope)
      .map((r) => (r as { url: string }).url)
  }

  /**
   * Map an imported object to its root CID and record the staged member.
   * Returns false when that CID is already staged or stored (same content
   * under another name): the caller drops its copy.
   */
  recordSourceSuccess(url: string, member: StagedMemberInfo & { cid: string }): boolean {
    return this.#transaction(() => {
      const previous = this.#db.prepare('SELECT cid FROM sources WHERE scope = ? AND url = ?').get(this.scope, url) as
        | { cid: string | null }
        | undefined
      this.addCids([member.cid])
      const { status } = this.#db
        .prepare('SELECT status FROM pieces WHERE scope = ? AND cid = ?')
        .get(this.scope, member.cid) as { status: PieceStatus }
      const fresh = status === 'pending' || status === 'failed'
      if (fresh) this.recordPieceSuccess(member.cid, member)
      // Only a committed version is worth falling back to; an uncommitted one leaves the kept one in place.
      this.#db
        .prepare(
          `INSERT OR REPLACE INTO kept_versions (scope, url, cid, generation, size, crc32c)
           SELECT s.scope, s.url, s.cid, s.cid_generation, s.cid_size, s.cid_crc32c FROM sources s
           WHERE s.scope = ?1 AND s.url = ?2 AND s.cid IS NOT ?3 AND EXISTS (
             SELECT 1 FROM sub_piece_members m
             JOIN uploads u ON u.scope = m.scope AND u.sub_piece_cid = m.sub_piece_cid AND u.status = 'committed'
             WHERE m.scope = s.scope AND m.member_cid = s.cid)`
        )
        .run(this.scope, url, member.cid)
      this.#db
        .prepare(
          `UPDATE sources SET cid = ?, cid_generation = generation, cid_size = size, cid_crc32c = crc32c, error = NULL, failure_category = NULL, updated_at = ?
           WHERE scope = ? AND url = ?`
        )
        .run(member.cid, new Date().toISOString(), this.scope, url)
      if (previous?.cid != null && previous.cid !== member.cid) this.dropOrphanedSourcePieces(previous.cid)
      return fresh
    })
  }

  recordSourceFailure(url: string, error: string, category: FailureCategory): void {
    this.#db
      .prepare(`UPDATE sources SET error = ?, failure_category = ?, updated_at = ? WHERE scope = ? AND url = ?`)
      .run(error, category, new Date().toISOString(), this.scope, url)
  }

  /** The object manifest: each object and the root CID it imported to. */
  sources(): Array<{
    url: string
    cid: string | null
    size: number
    generation: string
    crc32c: string | null
    groupKeyId: string | null
  }> {
    return this.#db
      .prepare(
        'SELECT url, cid, size, generation, crc32c, group_key_id AS groupKeyId FROM sources WHERE scope = ? ORDER BY url'
      )
      .all(this.scope)
      .map((r) => ({
        ...(r as {
          url: string
          cid: string | null
          size: number
          generation: string
          crc32c: string | null
          groupKeyId: string | null
        }),
      }))
  }

  recordPieceFailure(cid: string, error: string, category: FailureCategory = 'other'): void {
    this.#db
      .prepare(`UPDATE pieces SET status='failed', error=?, failure_category=?, updated_at=? WHERE scope=? AND cid=?`)
      .run(error, category, new Date().toISOString(), this.scope, cid)
  }

  /**
   * Return a `done` piece to `pending`, clearing its member-file columns. The
   * startup sweep uses this when the recorded member CAR is missing or does
   * not match its recorded sha256: only that CID re-downloads.
   */
  resetPieceToPending(cid: string): void {
    this.#db
      .prepare(
        `UPDATE pieces SET status='pending', member_car_path=NULL, member_sha256=NULL,
                            piece_cid=NULL, raw_size=NULL, error=NULL, failure_category=NULL, updated_at=?
         WHERE scope=? AND cid=?`
      )
      .run(new Date().toISOString(), this.scope, cid)
  }

  counts(): { pending: number; done: number; failed: number; oversized: number; total: number } {
    const row = this.#db
      .prepare(
        `SELECT
           SUM(status='pending')    AS pending,
           SUM(status='done')       AS done,
           SUM(status='failed')     AS failed,
           SUM(status='oversized')  AS oversized,
           COUNT(*)                 AS total
         FROM (
           SELECT status FROM pieces WHERE scope = ?
           UNION ALL
           SELECT IIF(error IS NULL, 'pending', 'failed') FROM sources
           WHERE scope = ? AND (cid IS NULL OR cid_generation != generation)
         )`
      )
      .get(this.scope, this.scope) as Record<string, number | null>
    return {
      pending: Number(row.pending ?? 0),
      done: Number(row.done ?? 0),
      failed: Number(row.failed ?? 0),
      oversized: Number(row.oversized ?? 0),
      total: Number(row.total ?? 0),
    }
  }

  failures(): Array<{ cid: string; error: string; category: FailureCategory }> {
    const rows = this.#db
      .prepare(
        `SELECT cid, error, failure_category FROM pieces WHERE scope = ? AND status='failed'
         UNION ALL
         SELECT url, error, failure_category FROM sources WHERE scope = ? AND error IS NOT NULL
         ORDER BY 1`
      )
      .all(this.scope, this.scope)
    return rows.map((r) => {
      const row = r as Record<string, unknown>
      return {
        cid: String(row.cid),
        error: String(row.error ?? ''),
        category: (row.failure_category as FailureCategory | undefined) ?? 'other',
      }
    })
  }

  /**
   * Insert a sub-piece row in `built` status together with its member rows in
   * one transaction: a crash between the two writes must never strand a
   * sub-piece with locked members and no recovery pass.
   */
  recordBuiltSubPiece(args: {
    subPieceCid: string
    assembledCarLength: number
    targetSizeBytes: number
    carPath: string
    assembledSha256: string
    members: Array<{ cid: string; rawSize: number | null; sha256: string | null }>
  }): void {
    const now = new Date().toISOString()
    const insertSub = this.#db.prepare(
      `INSERT INTO sub_pieces (scope, sub_piece_cid, assembled_car_length, target_size_bytes,
                                status, car_path, assembled_sha256, built_at, created_at)
       VALUES (?, ?, ?, ?, 'built', ?, ?, ?, ?)`
    )
    const insertMember = this.#db.prepare(
      `INSERT INTO sub_piece_members (scope, sub_piece_cid, member_cid, member_sort_order,
                                       member_sha256, member_raw_size)
       VALUES (?, ?, ?, ?, ?, ?)`
    )
    this.#db.exec('BEGIN')
    try {
      insertSub.run(
        this.scope,
        args.subPieceCid,
        args.assembledCarLength,
        args.targetSizeBytes,
        args.carPath,
        args.assembledSha256,
        now,
        now
      )
      args.members.forEach((m, i) => {
        insertMember.run(this.scope, args.subPieceCid, m.cid, i, m.sha256, m.rawSize)
      })
      // The members' bytes now live in the recorded piece; clearing their
      // member-file columns in the same transaction keeps the startup sweep
      // from treating the soon-deleted files as missing and re-queueing
      // already-packed downloads.
      const clearMember = this.#db.prepare(
        `UPDATE pieces SET member_car_path = NULL, member_sha256 = NULL, updated_at = ?
         WHERE scope = ? AND cid = ?`
      )
      for (const m of args.members) {
        clearMember.run(now, this.scope, m.cid)
      }
      this.#db.exec('COMMIT')
    } catch (err) {
      this.#db.exec('ROLLBACK')
      throw err
    }
  }

  /**
   * Remove a staged piece whose CAR file failed re-verification, freeing its
   * member CIDs to re-download. One transaction deletes the piece, its
   * member list, and any upload rows, and resets the member CIDs to
   * `pending`; the returned CIDs are for logging. Refuses a piece any of
   * whose copies is already committed: that piece is on chain and its local
   * file no longer matters.
   */
  deleteSubPieceForRebuild(subPieceCid: string): string[] {
    // Live provider-side state blocks a rebuild: a committed copy (either
    // role) is on chain and deleting its row would let later flow re-add the
    // same piece, an add_unconfirmed row is an unresolved breadcrumb whose
    // deletion could turn into a duplicate on-chain add, and a parked copy
    // can still commit from the provider's bytes without the local file.
    // Reconciliation resolves those states first; the rebuild waits for a
    // run where none remain.
    const live = this.#db
      .prepare(
        `SELECT status FROM uploads
         WHERE scope = ? AND sub_piece_cid = ?
           AND status IN ('parked', 'add_unconfirmed', 'committed')
         LIMIT 1`
      )
      .get(this.scope, subPieceCid) as { status: string } | undefined
    if (live != null) {
      throw new Error(`refusing to rebuild ${subPieceCid}: it has a live upload in status '${live.status}'`)
    }
    const members = this.subPieceMemberCids(subPieceCid)
    // Members reset to pending inside the same transaction: a crash between
    // deleting the sub-piece and re-queueing its sources would otherwise
    // leave `done` rows with no member file and no membership, which nothing
    // re-queues.
    const resetMember = this.#db.prepare(
      `UPDATE pieces SET status='pending', member_car_path=NULL, member_sha256=NULL,
                          piece_cid=NULL, raw_size=NULL, error=NULL, failure_category=NULL, updated_at=?
       WHERE scope=? AND cid=?`
    )
    const now = new Date().toISOString()
    this.#db.exec('BEGIN')
    try {
      this.#db.prepare(`DELETE FROM uploads WHERE scope = ? AND sub_piece_cid = ?`).run(this.scope, subPieceCid)
      this.#db
        .prepare(`DELETE FROM sub_piece_members WHERE scope = ? AND sub_piece_cid = ?`)
        .run(this.scope, subPieceCid)
      this.#db.prepare(`DELETE FROM sub_pieces WHERE scope = ? AND sub_piece_cid = ?`).run(this.scope, subPieceCid)
      for (const cid of members) {
        resetMember.run(now, this.scope, cid)
      }
      this.#db.exec('COMMIT')
    } catch (err) {
      this.#db.exec('ROLLBACK')
      throw err
    }
    return members
  }

  /**
   * Mark CIDs whose CAR exceeds the per-piece upload cap. Terminal: they
   * leave the free pool and the retry queue, and only appear in reporting.
   */
  markOversized(cids: string[]): void {
    const stmt = this.#db.prepare(
      `UPDATE pieces SET status='oversized', failure_category='oversized',
                          member_car_path=NULL, member_sha256=NULL, updated_at=?
       WHERE scope=? AND cid=?`
    )
    const now = new Date().toISOString()
    for (const cid of cids) stmt.run(now, this.scope, cid)
  }

  /** Look up a sub-piece by its packed PieceCID v2. Null when no row exists. */
  subPieceByCid(subPieceCid: string): SubPieceRow | null {
    const row = this.#db
      .prepare(
        `SELECT sub_piece_cid, assembled_car_length, assembled_sha256, target_size_bytes,
                car_path, status FROM sub_pieces WHERE scope = ? AND sub_piece_cid = ? LIMIT 1`
      )
      .get(this.scope, subPieceCid) as Record<string, unknown> | undefined
    if (row == null) return null
    return toSubPieceRow(row)
  }

  /** Sub-pieces in the given status. */
  subPiecesByStatus(status: SubPieceStatus): SubPieceRow[] {
    const rows = this.#db
      .prepare(
        `SELECT sub_piece_cid, assembled_car_length, assembled_sha256, target_size_bytes,
                car_path, status FROM sub_pieces WHERE scope = ? AND status = ? ORDER BY sub_piece_cid`
      )
      .all(this.scope, status)
    return rows.map(toSubPieceRow)
  }

  /**
   * Ordered member CIDs of a sub-piece (sort order set at pack time): the
   * order the piece commitment was computed against.
   */
  subPieceMemberCids(subPieceCid: string): string[] {
    const rows = this.#db
      .prepare(
        `SELECT member_cid FROM sub_piece_members
         WHERE scope = ? AND sub_piece_cid = ? ORDER BY member_sort_order`
      )
      .all(this.scope, subPieceCid)
    return rows.map((r) => String((r as { member_cid: string }).member_cid))
  }

  /**
   * Verified members not yet packed into a sub-piece. Membership in any
   * sub-piece excludes a piece; composition is set at INSERT and never
   * mutates.
   */
  donePiecesFreeForPacking(): PieceRow[] {
    const rows = this.#db
      .prepare(
        `SELECT p.cid, p.piece_cid, p.raw_size, p.gateway, p.url,
                p.member_car_path, p.member_sha256, p.status, p.error
         FROM pieces p
         WHERE p.scope = ? AND p.status='done'
           AND p.cid NOT IN (SELECT member_cid FROM sub_piece_members WHERE scope = ?)
         ORDER BY p.cid`
      )
      .all(this.scope, this.scope)
    return rows.map(toPieceRow)
  }

  /** Total bytes of verified members not yet packed (pack trigger + budget resync). */
  freeMemberBytes(): number {
    const row = this.#db
      .prepare(
        // Packing clears member_car_path, so the partial index holds only unpacked members.
        `SELECT COALESCE(SUM(raw_size), 0) AS n
         FROM pieces
         WHERE scope = ? AND status='done' AND member_car_path IS NOT NULL`
      )
      .get(this.scope) as { n: number }
    return Number(row.n)
  }

  /** Every `done` piece with a recorded member file, for the startup sweep. */
  donePiecesWithMembers(): Array<{ cid: string; memberCarPath: string; memberSha256: string | null }> {
    const rows = this.#db
      .prepare(
        `SELECT cid, member_car_path, member_sha256
         FROM pieces
         WHERE scope = ? AND status='done' AND member_car_path IS NOT NULL
           AND cid NOT IN (SELECT member_cid FROM sub_piece_members WHERE scope = ?)`
      )
      .all(this.scope, this.scope)
    return rows.map((r) => {
      const row = r as Record<string, unknown>
      return {
        cid: String(row.cid),
        memberCarPath: String(row.member_car_path),
        memberSha256: row.member_sha256 == null ? null : String(row.member_sha256),
      }
    })
  }

  // ---- direct-upload state (uploads / provider_windows) ----

  /**
   * Built, file-backed sub-pieces with no upload row for this provider that
   * is live (parked, add_unconfirmed, committed) or terminal (failed). A
   * failed primary is a commP mismatch and storing the same bytes again
   * would fail the same way; failed secondaries are retried by the
   * direct-upload retry pass, not by re-entering this queue. Collected rows
   * do come back: the provider dropped the bytes and the CAR must be stored
   * again.
   */
  subPiecesNeedingUpload(providerId: string): SubPieceRow[] {
    const rows = this.#db
      .prepare(
        `SELECT sp.sub_piece_cid, sp.assembled_car_length, sp.assembled_sha256,
                sp.target_size_bytes, sp.car_path, sp.status
         FROM sub_pieces sp
         WHERE sp.scope = ? AND sp.status = 'built'
           AND NOT EXISTS (
             SELECT 1 FROM uploads u
             WHERE u.scope = sp.scope
               AND u.sub_piece_cid = sp.sub_piece_cid
               AND u.provider_id = ?
               AND u.status IN ('parked', 'add_unconfirmed', 'committed', 'failed')
           )
         ORDER BY sp.created_at, sp.rowid`
      )
      .all(this.scope, providerId)
    return rows.map(toSubPieceRow)
  }

  /**
   * Built sub-pieces whose primary copy is live but that lack any row for
   * the given secondary provider. A crash between the primary store and the
   * secondary pull leaves exactly this shape; the retry pass repairs it.
   */
  subPiecesMissingSecondary(primaryProviderId: string, secondaryProviderId: string): string[] {
    const rows = this.#db
      .prepare(
        `SELECT sp.sub_piece_cid
         FROM sub_pieces sp
         WHERE sp.scope = ? AND sp.status = 'built'
           AND EXISTS (
             SELECT 1 FROM uploads u
             WHERE u.scope = sp.scope AND u.sub_piece_cid = sp.sub_piece_cid
               AND u.provider_id = ? AND u.status IN ('parked', 'add_unconfirmed', 'committed')
           )
           AND NOT EXISTS (
             SELECT 1 FROM uploads u
             WHERE u.scope = sp.scope AND u.sub_piece_cid = sp.sub_piece_cid
               AND u.provider_id = ?
               AND u.status IN ('parked', 'add_unconfirmed', 'committed', 'failed')
           )
         ORDER BY sp.created_at, sp.rowid`
      )
      .all(this.scope, primaryProviderId, secondaryProviderId)
    return rows.map((r) => String((r as { sub_piece_cid: string }).sub_piece_cid))
  }

  /**
   * Record a successful store(): the provider holds the bytes, GC clock starts.
   * A `committed` row is on chain and an `add_unconfirmed` row has a commit
   * whose outcome is unknown; overwriting either would let the next flush
   * add the piece a second time, so both are left alone (only
   * `revertUploadsToParked` may return an unconfirmed row to the queue).
   */
  recordUploadParked(subPieceCid: string, providerId: string, role: UploadRole, dataSetId: string | null): void {
    const now = new Date().toISOString()
    this.#db
      .prepare(
        `INSERT INTO uploads (scope, sub_piece_cid, provider_id, role, data_set_id, status, parked_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'parked', ?, ?)
         ON CONFLICT (scope, sub_piece_cid, provider_id) DO UPDATE SET
           role = excluded.role, data_set_id = excluded.data_set_id,
           status = 'parked', parked_at = excluded.parked_at,
           tx_hash = NULL, piece_id = NULL, committed_at = NULL, error = NULL,
           updated_at = excluded.updated_at
         WHERE uploads.status NOT IN ('committed', 'add_unconfirmed')`
      )
      .run(this.scope, subPieceCid, providerId, role, dataSetId, now, now)
  }

  /** Parked uploads for one provider, oldest parked first (the flush batch). */
  parkedUploads(providerId: string): UploadRow[] {
    return this.uploadsByStatus(providerId, 'parked')
  }

  /**
   * One transactional UPDATE applied to each (sub_piece_cid, provider_id) in
   * the batch. `set` is a compile-time constant fragment, never caller input.
   */
  #updateUploadsBatch(subPieceCids: string[], providerId: string, set: string, params: unknown[]): void {
    const now = new Date().toISOString()
    const stmt = this.#db.prepare(
      `UPDATE uploads SET ${set}, updated_at = ? WHERE scope = ? AND sub_piece_cid = ? AND provider_id = ?`
    )
    this.#db.exec('BEGIN')
    try {
      for (const cid of subPieceCids) stmt.run(...(params as string[]), now, this.scope, cid, providerId)
      this.#db.exec('COMMIT')
    } catch (err) {
      this.#db.exec('ROLLBACK')
      throw err
    }
  }

  /**
   * Durable breadcrumb set immediately before the addPieces attempt, so a
   * crash mid-commit is never auto-resolved into a blind re-add.
   */
  markUploadsAddUnconfirmed(subPieceCids: string[], providerId: string): void {
    this.#updateUploadsBatch(subPieceCids, providerId, `status = 'add_unconfirmed'`, [])
  }

  markUploadTxSubmitted(subPieceCids: string[], providerId: string, txHash: string): void {
    this.#updateUploadsBatch(subPieceCids, providerId, 'tx_hash = ?', [txHash])
  }

  markUploadCommitted(
    subPieceCid: string,
    providerId: string,
    info: { dataSetId: string; pieceId: string; txHash: string | null }
  ): void {
    const now = new Date().toISOString()
    this.#db
      .prepare(
        `UPDATE uploads SET status = 'committed', data_set_id = ?, piece_id = ?, tx_hash = ?,
           committed_at = ?, error = NULL, updated_at = ?
         WHERE scope = ? AND sub_piece_cid = ? AND provider_id = ?`
      )
      .run(info.dataSetId, info.pieceId, info.txHash, now, now, this.scope, subPieceCid, providerId)
  }

  /**
   * Return add_unconfirmed rows to parked after a re-verify confirmed the
   * provider still holds the bytes. Leaves parked_at untouched (the GC clock
   * started at store() time and a failed commit does not reset it) but clears
   * the stale commit coordinates: the next flush writes fresh ones, and a
   * leftover tx_hash from the failed attempt would mislead a later resume.
   */
  revertUploadsToParked(subPieceCids: string[], providerId: string): void {
    this.#updateUploadsBatch(
      subPieceCids,
      providerId,
      `status = 'parked', tx_hash = NULL, piece_id = NULL, committed_at = NULL`,
      []
    )
  }

  /** The provider garbage-collected the parked piece; the CAR must be stored again. */
  markUploadCollected(subPieceCid: string, providerId: string): void {
    this.#db
      .prepare(
        `UPDATE uploads SET status = 'collected', updated_at = ?
         WHERE scope = ? AND sub_piece_cid = ? AND provider_id = ?`
      )
      .run(new Date().toISOString(), this.scope, subPieceCid, providerId)
  }

  /**
   * Upsert, not update: a secondary whose pull fails has no uploads row yet,
   * so the failure record is the first thing written for that (piece, provider).
   * Same guard as `recordUploadParked`: a transfer error must not discard a
   * committed or unresolved on-chain state, or the retry would re-add it.
   */
  markUploadFailed(subPieceCid: string, providerId: string, role: UploadRole, error: string): void {
    const now = new Date().toISOString()
    this.#db
      .prepare(
        `INSERT INTO uploads (scope, sub_piece_cid, provider_id, role, status, parked_at, error, updated_at)
         VALUES (?, ?, ?, ?, 'failed', ?, ?, ?)
         ON CONFLICT (scope, sub_piece_cid, provider_id) DO UPDATE SET
           status = 'failed', error = excluded.error, updated_at = excluded.updated_at
         WHERE uploads.status NOT IN ('committed', 'add_unconfirmed')`
      )
      .run(this.scope, subPieceCid, providerId, role, now, error, now)
  }

  /** Providers holding unfinished uploads (parked, add_unconfirmed, collected), with their role. */
  unresolvedUploadProviders(): Array<{ providerId: string; role: UploadRole }> {
    return this.#db
      .prepare(
        `SELECT DISTINCT provider_id AS providerId, role FROM uploads
         WHERE scope = ? AND status IN ('parked', 'add_unconfirmed', 'collected') ORDER BY role, provider_id`
      )
      .all(this.scope) as Array<{ providerId: string; role: UploadRole }>
  }

  /** Status of one (sub-piece, provider) upload row, or null when none exists. */
  uploadStatus(subPieceCid: string, providerId: string): UploadStatus | null {
    const row = this.#db
      .prepare(`SELECT status FROM uploads WHERE scope = ? AND sub_piece_cid = ? AND provider_id = ?`)
      .get(this.scope, subPieceCid, providerId) as { status: UploadStatus } | undefined
    return row?.status ?? null
  }

  uploadsByStatus(providerId: string, status: UploadStatus): UploadRow[] {
    const rows = this.#db
      .prepare(
        `SELECT sub_piece_cid, provider_id, role, data_set_id, status, parked_at,
                tx_hash, piece_id, committed_at, updated_at, error
         FROM uploads WHERE scope = ? AND provider_id = ? AND status = ? ORDER BY parked_at`
      )
      .all(this.scope, providerId, status)
    return rows.map(toUploadRow)
  }

  /**
   * Sub-piece CARs safe to evict: the primary copy is committed on chain.
   * The local file exists to (re-)store the primary; secondary copies pull
   * provider-to-provider from the primary, whose possession is proven on
   * chain, so a pending or failed secondary does not hold the file hostage.
   */
  carPathsEvictable(): string[] {
    const rows = this.#db
      .prepare(
        `SELECT sp.car_path FROM sub_pieces sp
         WHERE sp.scope = ?
           AND EXISTS (
             SELECT 1 FROM uploads u
             WHERE u.scope = sp.scope AND u.sub_piece_cid = sp.sub_piece_cid
               AND u.role = 'primary' AND u.status = 'committed'
           )`
      )
      .all(this.scope)
    return rows.map((r) => (r as { car_path: string }).car_path)
  }

  /**
   * Per-provider GC-window estimate. Reads fall back to the caller's default;
   * writes only ever lower the stored value (a successful run proves nothing
   * about the window being longer).
   */
  providerWindowMs(providerId: string, defaultMs: number): number {
    const row = this.#db
      .prepare(`SELECT assumed_window_ms FROM provider_windows WHERE scope = ? AND provider_id = ?`)
      .get(this.scope, providerId) as { assumed_window_ms: number } | undefined
    return row == null ? defaultMs : Math.min(row.assumed_window_ms, defaultMs)
  }

  lowerProviderWindow(providerId: string, windowMs: number): void {
    this.#db
      .prepare(
        `INSERT INTO provider_windows (scope, provider_id, assumed_window_ms, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT (scope, provider_id) DO UPDATE SET
           assumed_window_ms = MIN(provider_windows.assumed_window_ms, excluded.assumed_window_ms),
           updated_at = excluded.updated_at`
      )
      .run(this.scope, providerId, windowMs, new Date().toISOString())
  }

  close(): void {
    this.#db.close()
  }
}

function toSubPieceRow(r: unknown): SubPieceRow {
  const row = r as Record<string, unknown>
  return {
    subPieceCid: String(row.sub_piece_cid),
    assembledCarLength: Number(row.assembled_car_length),
    assembledSha256: row.assembled_sha256 == null ? null : String(row.assembled_sha256),
    targetSizeBytes: Number(row.target_size_bytes),
    carPath: row.car_path == null ? null : String(row.car_path),
    status: row.status as SubPieceStatus,
  }
}

function toUploadRow(r: unknown): UploadRow {
  const row = r as Record<string, unknown>
  return {
    subPieceCid: String(row.sub_piece_cid),
    providerId: String(row.provider_id),
    role: row.role as UploadRole,
    dataSetId: row.data_set_id == null ? null : String(row.data_set_id),
    status: row.status as UploadStatus,
    parkedAt: String(row.parked_at),
    txHash: row.tx_hash == null ? null : String(row.tx_hash),
    pieceId: row.piece_id == null ? null : String(row.piece_id),
    committedAt: row.committed_at == null ? null : String(row.committed_at),
    updatedAt: String(row.updated_at ?? row.parked_at),
    error: row.error == null ? null : String(row.error),
  }
}

function toPieceRow(r: unknown): PieceRow {
  const row = r as Record<string, unknown>
  return {
    cid: String(row.cid),
    pieceCid: row.piece_cid == null ? null : String(row.piece_cid),
    rawSize: row.raw_size == null ? null : Number(row.raw_size),
    gateway: row.gateway == null ? null : String(row.gateway),
    url: row.url == null ? null : String(row.url),
    memberCarPath: row.member_car_path == null ? null : String(row.member_car_path),
    memberSha256: row.member_sha256 == null ? null : String(row.member_sha256),
    status: row.status as PieceStatus,
    error: row.error == null ? null : String(row.error),
  }
}
