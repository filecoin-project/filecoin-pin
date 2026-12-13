import { randomBytes } from 'node:crypto'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Writable } from 'node:stream'
import { describe, expect, it, vi } from 'vitest'
import { createCarFromStream } from '../../core/unixfs/car-builder.js'

// A disk that fills mid-write, the same on every platform.
vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>()
  return {
    ...fs,
    createWriteStream: (path: string, ...rest: unknown[]) =>
      path.includes('disk-full')
        ? new Writable({
            write: (_chunk, _encoding, callback) =>
              callback(Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' })),
          })
        : (fs.createWriteStream as (...args: unknown[]) => Writable)(path, ...rest),
  }
})

describe('createCarFromStream', () => {
  it('rejects with the disk error when the CAR file cannot be written', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'disk-full-'))
    try {
      const body = new Response(randomBytes(3 * 2 ** 20)).body as ReadableStream<Uint8Array>
      await expect(createCarFromStream(body, 'x', { tempDir: dir })).rejects.toThrow(/ENOSPC/)
      expect(await readdir(dir)).toEqual([])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
