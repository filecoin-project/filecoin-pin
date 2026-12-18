import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it, vi } from 'vitest'
import { MigrationDB } from '../../migrate/db.js'
import { parsePositiveInt, parseSize } from '../../utils/cli-helpers.js'

const CID_A = 'bafkreialpha'
const CID_B = 'bafkreibravo'
const SUB_1 = 'bafkreisubone'
const SUB_2 = 'bafkreisubtwo'
const PRIMARY = 'provider-1'
const SECONDARY = 'provider-2'

function openDb(): MigrationDB {
  return new MigrationDB(':memory:', 'test:0xabc')
}

/** One downloaded member packed into one built sub-piece. */
function stageOne(db: MigrationDB, cid: string, subPieceCid: string): void {
  db.addCids([cid])
  db.recordPieceSuccess(cid, {
    pieceCid: 'bafkzcibtest',
    rawSize: 100,
    gateway: 'https://gw.example',
    url: `https://gw.example/ipfs/${cid}`,
    memberCarPath: `/tmp/${cid}.car`,
    memberSha256: 'aa'.repeat(32),
  })
  db.recordBuiltSubPiece({
    subPieceCid,
    assembledCarLength: 120,
    targetSizeBytes: 1000,
    carPath: `/tmp/${subPieceCid}.car`,
    assembledSha256: 'bb'.repeat(32),
    members: [{ cid, rawSize: 100, sha256: 'aa'.repeat(32) }],
  })
}

describe('MigrationDB resume transitions', () => {
  it('re-schedules a secondary copy after the provider collected it', () => {
    const db = openDb()
    stageOne(db, CID_A, SUB_1)
    db.recordUploadParked(SUB_1, PRIMARY, 'primary', '1')
    db.markUploadCommitted(SUB_1, PRIMARY, { dataSetId: '1', pieceId: '1', txHash: '0x01' })

    db.recordUploadParked(SUB_1, SECONDARY, 'secondary', null)
    db.markUploadCollected(SUB_1, SECONDARY)

    expect(db.subPiecesMissingSecondary(PRIMARY, SECONDARY)).toEqual([SUB_1])
  })

  it('refuses a rebuild while a secondary copy is committed', () => {
    const db = openDb()
    stageOne(db, CID_A, SUB_1)
    db.recordUploadParked(SUB_1, PRIMARY, 'primary', '1')
    db.markUploadCollected(SUB_1, PRIMARY)
    db.recordUploadParked(SUB_1, SECONDARY, 'secondary', '1')
    db.markUploadCommitted(SUB_1, SECONDARY, { dataSetId: '1', pieceId: '2', txHash: '0x02' })

    expect(() => db.deleteSubPieceForRebuild(SUB_1)).toThrow(/committed/)
    expect(db.uploadsByStatus(SECONDARY, 'committed')).toHaveLength(1)
  })

  it('resets members to pending in the same transaction as a rebuild', () => {
    const db = openDb()
    stageOne(db, CID_A, SUB_1)

    const members = db.deleteSubPieceForRebuild(SUB_1)

    expect(members).toEqual([CID_A])
    expect(db.pendingCids()).toEqual([CID_A])
    expect(db.subPiecesByStatus('built')).toHaveLength(0)
  })

  it('does not demote a committed upload back to parked', () => {
    const db = openDb()
    stageOne(db, CID_A, SUB_1)
    db.recordUploadParked(SUB_1, PRIMARY, 'primary', '1')
    db.markUploadCommitted(SUB_1, PRIMARY, { dataSetId: '1', pieceId: '1', txHash: '0x01' })

    db.recordUploadParked(SUB_1, PRIMARY, 'primary', '1')

    const committed = db.uploadsByStatus(PRIMARY, 'committed')
    expect(committed).toHaveLength(1)
    expect(committed[0]?.txHash).toBe('0x01')
    expect(db.uploadsByStatus(PRIMARY, 'parked')).toHaveLength(0)
  })

  it('does not re-park an add_unconfirmed upload: the unresolved tx keeps its hash', () => {
    const db = openDb()
    stageOne(db, CID_A, SUB_1)
    db.recordUploadParked(SUB_1, SECONDARY, 'secondary', '1')
    db.markUploadsAddUnconfirmed([SUB_1], SECONDARY)
    db.markUploadTxSubmitted([SUB_1], SECONDARY, '0x02')

    db.recordUploadParked(SUB_1, SECONDARY, 'secondary', '1')

    const unconfirmed = db.uploadsByStatus(SECONDARY, 'add_unconfirmed')
    expect(unconfirmed).toHaveLength(1)
    expect(unconfirmed[0]?.txHash).toBe('0x02')
    expect(db.uploadsByStatus(SECONDARY, 'parked')).toHaveLength(0)
  })

  it('does not demote a committed or add_unconfirmed upload to failed', () => {
    const db = openDb()
    stageOne(db, CID_A, SUB_1)
    db.recordUploadParked(SUB_1, PRIMARY, 'primary', '1')
    db.markUploadCommitted(SUB_1, PRIMARY, { dataSetId: '1', pieceId: '1', txHash: '0x01' })
    db.recordUploadParked(SUB_1, SECONDARY, 'secondary', '1')
    db.markUploadsAddUnconfirmed([SUB_1], SECONDARY)

    db.markUploadFailed(SUB_1, PRIMARY, 'primary', 'transient pull error')
    db.markUploadFailed(SUB_1, SECONDARY, 'secondary', 'transient pull error')

    expect(db.uploadsByStatus(PRIMARY, 'committed')).toHaveLength(1)
    expect(db.uploadsByStatus(SECONDARY, 'add_unconfirmed')).toHaveLength(1)
    expect(db.uploadsByStatus(PRIMARY, 'failed')).toHaveLength(0)
    expect(db.uploadsByStatus(SECONDARY, 'failed')).toHaveLength(0)
  })

  it('enforces the sub_piece_members foreign keys', () => {
    const db = openDb()
    expect(() =>
      db.recordBuiltSubPiece({
        subPieceCid: SUB_1,
        assembledCarLength: 1,
        targetSizeBytes: 1000,
        carPath: `/tmp/${SUB_1}.car`,
        assembledSha256: 'bb'.repeat(32),
        members: [{ cid: 'bafkreinotregistered', rawSize: 1, sha256: null }],
      })
    ).toThrow(/FOREIGN KEY/)
  })

  it('rejects packing the same member into a second sub-piece', () => {
    const db = openDb()
    stageOne(db, CID_A, SUB_1)
    db.addCids([CID_B])
    db.recordPieceSuccess(CID_B, {
      pieceCid: 'bafkzcibother',
      rawSize: 50,
      gateway: 'https://gw.example',
      url: `https://gw.example/ipfs/${CID_B}`,
      memberCarPath: `/tmp/${CID_B}.car`,
      memberSha256: 'cc'.repeat(32),
    })

    expect(() =>
      db.recordBuiltSubPiece({
        subPieceCid: SUB_2,
        assembledCarLength: 200,
        targetSizeBytes: 1000,
        carPath: `/tmp/${SUB_2}.car`,
        assembledSha256: 'dd'.repeat(32),
        members: [
          { cid: CID_B, rawSize: 50, sha256: 'cc'.repeat(32) },
          { cid: CID_A, rawSize: 100, sha256: 'aa'.repeat(32) },
        ],
      })
    ).toThrow(/UNIQUE/)
    // The failed transaction must not half-commit: CID_B stays packable.
    expect(db.subPiecesByStatus('built')).toHaveLength(1)
    expect(db.donePiecesFreeForPacking().map((p) => p.cid)).toEqual([CID_B])
  })

  it('totals free member bytes from an index of unpacked members, not every piece', () => {
    const db = openDb()
    stageOne(db, CID_A, SUB_1)
    const prepare = vi.spyOn(DatabaseSync.prototype, 'prepare')
    expect(db.freeMemberBytes()).toBe(0)
    const sql = prepare.mock.calls[0]?.[0]
    const raw = prepare.mock.contexts[0] as DatabaseSync
    prepare.mockRestore()
    const plan = raw.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as Array<{ detail: string }>
    expect(plan.map((r) => r.detail)).toEqual([expect.stringMatching(/USING (COVERING )?INDEX idx_pieces_unpacked/)])
  })
})

describe('parseSize', () => {
  it('treats kb/mb/gb/tb as their binary equivalents', () => {
    expect(parseSize('32GB')).toBe(32n * 1024n ** 3n)
    expect(parseSize('32GiB')).toBe(32n * 1024n ** 3n)
    expect(parseSize('1mb')).toBe(1024n ** 2n)
    expect(parseSize('2tb')).toBe(2n * 1024n ** 4n)
    expect(parseSize('4096')).toBe(4096n)
  })

  it.each(['', '1XB', '-1', '1.5GiB', 'GiB'])('rejects %j', (input) => {
    expect(() => parseSize(input)).toThrow(/size/)
  })
})

describe('parsePositiveInt', () => {
  it.each([
    ['8', 8],
    [' 8 ', 8],
  ])('parses %j', (input, expected) => {
    expect(parsePositiveInt(input, '--n')).toBe(expected)
  })

  it.each([undefined, '', '0', '-3', '01', '2.5', 'abc', '1e3'])('rejects %j', (input) => {
    expect(() => parsePositiveInt(input, '--n')).toThrow(/--n/)
  })
})

describe('uncommittedSources', () => {
  it('sums the objects still to pay for: everything under the cap with no committed copy', () => {
    const db = new MigrationDB(':memory:', 'test:0xabc:gs://bk/')
    const object = (name: string, size: number, generation = 'g1') => ({
      url: `gs://bk/${name}`,
      size,
      generation,
      crc32c: null,
    })
    /** Import an object and pack it alone into a sub-piece; `committed` also lands it on chain. */
    const stage = (name: string, committed: boolean) => {
      const member = { cid: `bafkrei${name}`, rawSize: 1, sha256: 'aa'.repeat(32) }
      db.recordSourceSuccess(`gs://bk/${name}`, {
        cid: member.cid,
        pieceCid: 'bafkzcibtest',
        rawSize: 1,
        gateway: 'gcs',
        url: `gs://bk/${name}`,
        memberCarPath: `/tmp/${name}.car`,
        memberSha256: member.sha256,
      })
      db.recordBuiltSubPiece({
        subPieceCid: `bafkreisub${name}`,
        assembledCarLength: 1,
        targetSizeBytes: 1000,
        carPath: `/tmp/sub-${name}.car`,
        assembledSha256: 'bb'.repeat(32),
        members: [member],
      })
      db.recordUploadParked(`bafkreisub${name}`, PRIMARY, 'primary', '1')
      if (committed) {
        db.markUploadCommitted(`bafkreisub${name}`, PRIMARY, { dataSetId: '1', pieceId: name, txHash: '0x01' })
      }
    }
    try {
      db.addSources([
        object('listed', 100),
        object('committed', 250),
        object('parked', 40),
        object('overwritten', 7),
        object('overcap', 5000),
      ])
      stage('committed', true)
      stage('parked', false)
      stage('overwritten', true)
      db.addSources([object('overwritten', 7, 'g2')])
      expect(db.uncommittedSources(1000, 1000)).toEqual({ bytes: 100 + 40 + 7, pieces: 1 })
    } finally {
      db.close()
    }
  })

  it.each([
    ['objects over half the target get a piece each', [60, 60, 60], 3],
    ['an object over the target is one piece', [900], 1],
    ['small objects share pieces', [30, 30, 30, 30], 2],
    ['nothing listed', [], 0],
  ])('estimates pieces for a pack target of 100: %s', (_, sizes, pieces) => {
    const db = new MigrationDB(':memory:', 'test:0xabc:gs://bk/')
    try {
      db.addSources(sizes.map((size, i) => ({ url: `gs://bk/${i}`, size, generation: 'g1', crc32c: null })))
      expect(db.uncommittedSources(1000, 100).pieces).toBe(pieces)
    } finally {
      db.close()
    }
  })
})
