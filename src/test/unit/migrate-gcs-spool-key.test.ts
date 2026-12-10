import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deriveGroupKey, writeTarget } from '@filoz/keysmith'
import { expect, it, vi } from 'vitest'
import { type GcsFetch, stageGcsObject } from '../../migrate/gcs.js'
import { GROUP_KEY, OWNER } from '../fixtures/group-key-grants.js'

const keys = vi.hoisted(() => [] as Buffer[])
vi.mock('node:crypto', async (original) => {
  const crypto = await original<typeof import('node:crypto')>()
  return {
    ...crypto,
    randomBytes: (size: number) => {
      const bytes = crypto.randomBytes(size)
      if (size === 32) keys.push(bytes)
      return bytes
    },
  }
})

it('zeroes the temporary copy key when staging fails before the object is read', async () => {
  const { groupKey, descriptor } = await deriveGroupKey(OWNER, { owner: OWNER.address, groupKeyId: GROUP_KEY })
  const neverFetched: GcsFetch = async () => new Response(new Uint8Array(8))
  const missingDir = join(tmpdir(), 'fp-no-such-dir', 'members')
  keys.length = 0

  await expect(
    stageGcsObject('gs://bk/a.bin', missingDir, {}, neverFetched, 'g1', writeTarget(descriptor, groupKey))
  ).rejects.toThrow(/ENOENT/)

  expect(keys.length).toBeGreaterThan(0)
  for (const key of keys) expect(key.every((byte) => byte === 0)).toBe(true)
})
