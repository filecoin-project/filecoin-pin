import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { GRANT_LOGIN_COMMAND } from '../../common/group-key.js'
import { joinGrants } from '../../common/group-key-grant.js'
import { MigrationDB } from '../../migrate/db.js'
import { MIGRATE_PRIVATE_BY_DEFAULT, runMigrateFromCli } from '../../migrate/migrate.js'
import { GROUP_KEY, groupKeyCommitment, makeGrant, OWNER, SESSION_KEY } from '../fixtures/group-key-grants.js'

const fake = vi.hoisted(() => ({
  dataDir: '',
  initializeSynapse: vi.fn(),
  adcFetch: vi.fn(),
  assertUploadFunds: vi.fn(),
}))
vi.mock('../../config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../config.js')>()),
  getDataDirectory: () => fake.dataDir,
}))
vi.mock('../../core/synapse/index.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../core/synapse/index.js')>()),
  initializeSynapse: fake.initializeSynapse,
}))
vi.mock('../../core/data-set/list-data-sets.js', () => ({ listDataSets: async () => [] }))
vi.mock('../../common/funds-preflight.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../common/funds-preflight.js')>()),
  assertUploadFunds: fake.assertUploadFunds,
}))
// A fake bucket whose listing comes back empty.
vi.mock('../../migrate/gcs.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../migrate/gcs.js')>()),
  adcFetch: fake.adcFetch,
}))

describe('migrate gs:// with an empty listing', () => {
  beforeEach(async () => {
    fake.dataDir = await mkdtemp(join(tmpdir(), 'fp-empty-listing-'))
    fake.initializeSynapse.mockReset().mockRejectedValue(new Error('wallet work started'))
    fake.adcFetch.mockReset().mockResolvedValue(async () => Response.json({}))
  })
  afterEach(async () => {
    await rm(fake.dataDir, { recursive: true, force: true })
  })

  it('fails before any wallet or payment work when the source has no saved state', async () => {
    await expect(runMigrateFromCli('gs://empty/', {})).rejects.toThrow(/no objects found under gs:\/\/empty\//)
    expect(fake.initializeSynapse).not.toHaveBeenCalled()
  })

  it('goes on to reconcile when the source has saved state', async () => {
    const dbPath = join(fake.dataDir, 'migrate', 'migrate-gcs.db')
    await mkdir(join(fake.dataDir, 'migrate'), { recursive: true })
    const db = new MigrationDB(dbPath, 'calibration:0xabc:gs://empty/')
    db.addSources([{ url: 'gs://empty/a', size: 1, generation: '1', crc32c: null }])
    db.close()
    await expect(runMigrateFromCli('gs://empty/', {})).rejects.toThrow(/wallet work started/)
  })

  it('refuses while uploads are private by default, --encrypt too, before the bucket is listed', async () => {
    vi.stubEnv('FILECOIN_PIN_UPLOADS', 'private')
    try {
      await expect(runMigrateFromCli('gs://empty/', {})).rejects.toThrow(MIGRATE_PRIVATE_BY_DEFAULT)
      await expect(runMigrateFromCli('gs://empty/', { encrypt: true })).rejects.toThrow(MIGRATE_PRIVATE_BY_DEFAULT)
      expect(fake.adcFetch).not.toHaveBeenCalled()
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('rejects conflicting visibility flags before listing', async () => {
    await expect(runMigrateFromCli('gs://empty/', { private: true, public: true, copies: '1' })).rejects.toThrow(
      /mutually exclusive/
    )
    expect(fake.adcFetch).not.toHaveBeenCalled()
  })

  it('allows sealed packs when uploads are private by default', async () => {
    vi.stubEnv('FILECOIN_PIN_UPLOADS', 'private')
    try {
      await expect(runMigrateFromCli('gs://empty/', { private: true, copies: '1' })).rejects.toThrow(/no objects found/)
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('backs up with --public while uploads are private by default', async () => {
    vi.stubEnv('FILECOIN_PIN_UPLOADS', 'private')
    try {
      await expect(runMigrateFromCli('gs://empty/', { public: true })).rejects.toThrow(/no objects found under/)
      expect(fake.adcFetch).toHaveBeenCalled()
    } finally {
      vi.unstubAllEnvs()
    }
  })
})

describe('backup gs:// --encrypt with a session key', () => {
  const auth = { encrypt: true, sessionKey: SESSION_KEY, walletAddress: OWNER.address }

  beforeEach(async () => {
    fake.dataDir = await mkdtemp(join(tmpdir(), 'fp-session-encrypt-'))
    fake.adcFetch.mockReset().mockResolvedValue(async () => Response.json({ items: [{ name: 'a', size: '1' }] }))
    // A session-key client on calibration; the run stops at the funds check, the first step after the key.
    fake.initializeSynapse.mockReset().mockResolvedValue({
      client: { account: OWNER.address },
      sessionClient: {},
      chain: { id: 314159, name: 'Calibration' },
    })
    fake.assertUploadFunds.mockReset().mockRejectedValue(new Error('funds check reached'))
    vi.stubEnv('GROUP_KEY_ID', GROUP_KEY)
  })
  afterEach(async () => {
    vi.unstubAllEnvs()
    await rm(fake.dataDir, { recursive: true, force: true })
  })

  it("tags the data sets with the Grant's group key", async () => {
    vi.stubEnv('GROUP_KEY_GRANT', await makeGrant())
    await expect(runMigrateFromCli('gs://bk/', auth)).rejects.toThrow(/funds check reached/)
    expect(fake.assertUploadFunds.mock.calls[0]?.[2].metadata).toMatchObject({
      'foc/gkid': GROUP_KEY,
      'foc/kc': await groupKeyCommitment(),
    })
  })

  it("with --private, tags a restricted data set with the Grant's group key", async () => {
    vi.stubEnv('GROUP_KEY_GRANT', await makeGrant())
    const { encrypt: _, ...session } = auth
    await expect(runMigrateFromCli('gs://bk/', { ...session, private: true, copies: '1' })).rejects.toThrow(
      /funds check reached/
    )
    expect(fake.assertUploadFunds.mock.calls[0]?.[2].metadata).toMatchObject({
      'foc/gkid': GROUP_KEY,
      read: 'restricted',
    })
  })

  it('without a Grant, names the login to run before the funds check', async () => {
    vi.stubEnv('GROUP_KEY_GRANT', '')
    await expect(runMigrateFromCli('gs://bk/', auth)).rejects.toThrow(
      `This session key has no group key Grant. Run \`${GRANT_LOGIN_COMMAND}\``
    )
    expect(fake.assertUploadFunds).not.toHaveBeenCalled()
  })

  it('with Grants for several groups only, names the login, not a --group it does not have', async () => {
    vi.stubEnv(
      'GROUP_KEY_GRANT',
      joinGrants([await makeGrant({ node: 'group:a' }), await makeGrant({ node: 'group:b' })])
    )
    const refused = expect(runMigrateFromCli('gs://bk/', auth)).rejects
    await refused.toThrow(
      `several groups (a, b): backup needs one for the whole group key, run \`${GRANT_LOGIN_COMMAND}\``
    )
    await refused.not.toThrow(/--group/)
    expect(fake.assertUploadFunds).not.toHaveBeenCalled()
  })
})
