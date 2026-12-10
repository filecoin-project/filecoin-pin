import type * as fs from 'node:fs'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deriveGroupKey, writeTarget } from '@filoz/keysmith'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { stageGcsObject } from '../../migrate/gcs.js'
import { GROUP_KEY, OWNER } from '../fixtures/group-key-grants.js'

const opened = vi.hoisted(() => [] as fs.ReadStream[])
const seen = vi.hoisted(() => ({ closedAtRm: [] as boolean[], failBeforeReading: false }))
vi.mock('node:fs/promises', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...real,
    rm: (...args: Parameters<typeof real.rm>) => {
      if (String(args[0]).endsWith('.spool')) seen.closedAtRm.push(...opened.map((s) => s.closed))
      return real.rm(...args)
    },
  }
})
vi.mock('node:fs', async (importOriginal) => {
  const real = await importOriginal<typeof fs>()
  return {
    ...real,
    createReadStream: (...args: Parameters<typeof real.createReadStream>) => {
      const stream = real.createReadStream(...args)
      opened.push(stream)
      return stream
    },
  }
})
// A CAR write that fails 64 KiB in and never releases its reader, as a disk error mid-import does.
vi.mock('../../core/unixfs/car-builder.js', () => ({
  createCarFromStream: async (stream: ReadableStream<Uint8Array>) => {
    const reader = stream.getReader()
    if (seen.failBeforeReading) {
      // Keeps pulling after it has failed, as an importer still draining its input does.
      setTimeout(() => reader.read().catch(() => undefined), 20)
      throw new Error('disk full')
    }
    for (let read = 0; read < 64 * 1024; ) read += (await reader.read()).value?.length ?? Number.POSITIVE_INFINITY
    throw new Error('disk full')
  },
}))

describe('stageGcsObject cleanup after a failed import', () => {
  let dir: string
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'fp-gcs-cleanup-'))
    opened.length = 0
    seen.closedAtRm = []
    seen.failBeforeReading = false
  })
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it('cancels the object download', async () => {
    let cancelled = false
    const body = new ReadableStream<Uint8Array>({
      pull: (controller) => controller.enqueue(new Uint8Array(1024)),
      cancel: () => {
        cancelled = true
      },
    })
    await expect(stageGcsObject('gs://bk/a', dir, {}, async () => new Response(body), 'g1')).rejects.toThrow(
      'disk full'
    )
    expect(cancelled).toBe(true)
  })

  it('closes the encrypted temporary copy before removing it', async () => {
    const { groupKey, descriptor } = await deriveGroupKey(OWNER, { owner: OWNER.address, groupKeyId: GROUP_KEY })
    const fetchFn = async () => new Response(new Uint8Array(3 * 1024 * 1024).fill(7))
    await expect(
      stageGcsObject('gs://bk/a', dir, {}, fetchFn, 'g1', writeTarget(descriptor, groupKey))
    ).rejects.toThrow('disk full')
    const spools = opened.filter((s) => String(s.path).endsWith('.spool'))
    expect(spools).toHaveLength(1)
    expect(spools[0]?.closed).toBe(true)
    expect(seen.closedAtRm).toEqual([true])
    expect(await readdir(dir)).toEqual([])
  })

  it('does not open the temporary copy for a read that comes after the failure', async () => {
    seen.failBeforeReading = true
    const { groupKey, descriptor } = await deriveGroupKey(OWNER, { owner: OWNER.address, groupKeyId: GROUP_KEY })
    const fetchFn = async () => new Response(new Uint8Array(1024).fill(7))
    await expect(
      stageGcsObject('gs://bk/a', dir, {}, fetchFn, 'g1', writeTarget(descriptor, groupKey))
    ).rejects.toThrow('disk full')
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(opened.filter((s) => String(s.path).endsWith('.spool'))).toEqual([])
    expect(await readdir(dir)).toEqual([])
  })
})
