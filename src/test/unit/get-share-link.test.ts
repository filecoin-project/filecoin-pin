import { deriveGroupKey, keyForEnvelope, newSalt, pieceMetadata } from '@filoz/keysmith'
import { bytesToHex } from 'viem'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { fetchVerifiedCar } from '../../common/ipfs-car-fetch.js'
import { parseShareLink, shareKey, shareKeyResolver } from '../../common/share-link.js'
import { readOnlySynapse } from '../../get/get.js'
import { readRange, runGetShareLink } from '../../share/get-share-link.js'
import { GROUP_KEY, OWNER, OWNER_KEY } from '../fixtures/group-key-grants.js'

const header = vi.hoisted(() => ({ labels: undefined as unknown }))
const own = vi.hoisted(() => ({ providers: [] as string[], error: undefined as Error | undefined }))
const ipni = vi.hoisted(() => ({
  providers: [] as string[],
  error: undefined as Error | undefined,
  // Run the real lookups, for a test that watches the requests to cid.contact.
  real: false,
}))
// The ranged read fails unless a test says otherwise, so the whole-piece fallback runs.
const ranged = vi.hoisted(() => vi.fn(async (): Promise<unknown> => Promise.reject(new Error('HTTP 200'))))
vi.mock('../../common/envelope-labels.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../common/envelope-labels.js')>()),
  readEnvelopeLabels: async () => header.labels,
  envelopeLabelsFromCar: async () => header.labels,
  privateEnvelopeLabels: ranged,
}))
// The real fetch, watched: with no providers, none of the sharer's private uploads serves ROOT, so the link is for a public one
vi.mock('../../common/ipfs-car-fetch.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../common/ipfs-car-fetch.js')>()
  return {
    ...actual,
    publicIpniUrls: async (...args: Parameters<typeof actual.publicIpniUrls>) =>
      ipni.real ? actual.publicIpniUrls(...args) : [],
    approvedAclProviderUrls: async (...args: Parameters<typeof actual.approvedAclProviderUrls>) => {
      if (ipni.real) return actual.approvedAclProviderUrls(...args)
      if (ipni.error != null) throw ipni.error
      return ipni.providers
    },
    ownProviderUrls: async () => {
      if (own.error != null) throw own.error
      return own.providers
    },
    fetchVerifiedCar: vi.fn(actual.fetchVerifiedCar),
  }
})
vi.mock('../../get/get.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../get/get.js')>()),
  readOnlySynapse: vi.fn(async () => ({})),
}))
vi.mock('../../utils/cli-helpers.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../utils/cli-helpers.js')>()),
  intro: vi.fn(),
  outro: vi.fn(),
  cancel: vi.fn(),
  createSpinner: vi.fn(() => ({ start: vi.fn(), stop: vi.fn(), message: vi.fn(), clear: vi.fn() })),
}))

const ROOT = 'bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi'

describe('runGetShareLink', () => {
  afterEach(() => {
    header.labels = undefined
    own.providers = []
    own.error = undefined
    ipni.providers = []
    ipni.error = undefined
    ipni.real = false
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('reads a private upload with ranged reads, naming the provider that served them, without the whole piece', async () => {
    header.labels = pieceMetadata({ owner: OWNER.address, groupKeyId: GROUP_KEY }, { salt: newSalt() })
    own.providers = ['https://a.test', 'https://b.test']
    // a.test can't serve the ranges; b.test can.
    ranged.mockRejectedValueOnce(new Error('HTTP 404')).mockResolvedValueOnce(header.labels)
    const printed: string[] = []
    vi.spyOn(console, 'log').mockImplementation((line: string) => printed.push(line))

    await runGetShareLink(ROOT, { privateKey: OWNER_KEY, network: 'calibration', viewer: 'https://viewer.test/' })

    const parsed = parseShareLink(printed.join('\n').match(/https:\/\/viewer\.test\/#\S+/)?.[0] ?? '')
    expect(parsed.providers).toEqual(['https://b.test'])
    expect(fetchVerifiedCar).not.toHaveBeenCalled()
  })

  it("also reads from the approved providers IPNI lists for the root, after the sharer's own", async () => {
    header.labels = pieceMetadata({ owner: OWNER.address, groupKeyId: GROUP_KEY }, { salt: newSalt() })
    own.providers = ['https://a.test']
    ipni.providers = ['https://a.test', 'https://listed.test']
    ranged.mockRejectedValueOnce(new Error('HTTP 404')).mockResolvedValueOnce(header.labels)
    const printed: string[] = []
    vi.spyOn(console, 'log').mockImplementation((line: string) => printed.push(line))

    await runGetShareLink(ROOT, { privateKey: OWNER_KEY, network: 'calibration', viewer: 'https://viewer.test/' })

    const parsed = parseShareLink(printed.join('\n').match(/https:\/\/viewer\.test\/#\S+/)?.[0] ?? '')
    expect(parsed.providers).toEqual(['https://listed.test'])
  })

  it("goes on with the sharer's own providers when the IPNI lookup fails", async () => {
    header.labels = pieceMetadata({ owner: OWNER.address, groupKeyId: GROUP_KEY }, { salt: newSalt() })
    own.providers = ['https://a.test']
    ipni.error = new Error('registry down')
    ranged.mockResolvedValueOnce(header.labels)
    const printed: string[] = []
    vi.spyOn(console, 'log').mockImplementation((line: string) => printed.push(line))

    await runGetShareLink(ROOT, { privateKey: OWNER_KEY, network: 'calibration', viewer: 'https://viewer.test/' })

    const parsed = parseShareLink(printed.join('\n').match(/https:\/\/viewer\.test\/#\S+/)?.[0] ?? '')
    expect(parsed.providers).toEqual(['https://a.test'])
  })

  it('asks cid.contact once for a public upload, though the private lookup and the envelope lookup both read it', async () => {
    header.labels = pieceMetadata({ owner: OWNER.address, groupKeyId: GROUP_KEY }, { salt: newSalt() })
    ipni.real = true
    const asked = vi.fn(async () => new Response('', { status: 404 }))
    vi.stubGlobal('fetch', asked)
    vi.spyOn(console, 'log').mockImplementation(() => undefined)

    await runGetShareLink(ROOT, { privateKey: OWNER_KEY, network: 'calibration', viewer: 'https://viewer.test/' })

    expect(asked).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['a restricted link', { restricted: true }, 'filecoin-pin get --share <link> --access-key <access-key>'],
    ['an open link', {}, 'filecoin-pin get --share <link>'],
  ])('tells the recipient of %s to open a private upload with `get --share`', async (_, mode, command) => {
    header.labels = pieceMetadata({ owner: OWNER.address, groupKeyId: GROUP_KEY }, { salt: newSalt() })
    own.providers = ['https://a.test']
    ranged.mockResolvedValueOnce(header.labels)
    const printed: string[] = []
    vi.spyOn(console, 'log').mockImplementation((line: string) => printed.push(line))

    await runGetShareLink(ROOT, {
      privateKey: OWNER_KEY,
      network: 'calibration',
      viewer: 'https://viewer.test/',
      ...mode,
    })

    expect(printed.join('\n')).toContain(`The recipient opens it with: ${command}`)
  })

  it('prints no `get --share` instruction for a public upload', async () => {
    header.labels = pieceMetadata({ owner: OWNER.address, groupKeyId: GROUP_KEY }, { salt: newSalt() })
    const printed: string[] = []
    vi.spyOn(console, 'log').mockImplementation((line: string) => printed.push(line))

    await runGetShareLink(ROOT, { privateKey: OWNER_KEY, network: 'calibration', viewer: 'https://viewer.test/' })

    expect(printed.join('\n')).not.toContain('The recipient opens it with')
  })

  it('reuses one read-only client for the private lookup and the envelope lookup', async () => {
    vi.mocked(readOnlySynapse).mockClear()
    header.labels = pieceMetadata({ owner: OWNER.address, groupKeyId: GROUP_KEY }, { salt: newSalt() })
    vi.spyOn(console, 'log').mockImplementation(() => undefined)

    await runGetShareLink(ROOT, { privateKey: OWNER_KEY, network: 'calibration', viewer: 'https://viewer.test/' })

    expect(readOnlySynapse).toHaveBeenCalledTimes(1)
  })

  it("falls back to the whole piece, naming only the provider that served it, not the sharer's others", async () => {
    header.labels = pieceMetadata({ owner: OWNER.address, groupKeyId: GROUP_KEY }, { salt: newSalt() })
    own.providers = ['https://a.test', 'https://b.test']
    vi.mocked(fetchVerifiedCar).mockResolvedValueOnce({ provider: 'https://b.test' })
    const printed: string[] = []
    vi.spyOn(console, 'log').mockImplementation((line: string) => printed.push(line))

    await runGetShareLink(ROOT, { privateKey: OWNER_KEY, network: 'calibration', viewer: 'https://viewer.test/' })

    const parsed = parseShareLink(printed.join('\n').match(/https:\/\/viewer\.test\/#\S+/)?.[0] ?? '')
    expect(parsed.providers).toEqual(['https://b.test'])
  })

  it.each([
    ['an open link', {}],
    ['a restricted link and its Access key', { restricted: true }],
  ])('prints %s that opens the upload whose header was read', async (_, mode) => {
    const labels = pieceMetadata({ owner: OWNER.address, groupKeyId: GROUP_KEY }, { salt: newSalt() })
    header.labels = labels
    const printed: string[] = []
    vi.spyOn(console, 'log').mockImplementation((line: string) => printed.push(line))

    await runGetShareLink(ROOT, {
      privateKey: OWNER_KEY,
      network: 'calibration',
      viewer: 'https://viewer.test/',
      ...mode,
    })

    // It looked among the sharer's private uploads first, asking for the root
    expect(vi.mocked(fetchVerifiedCar).mock.calls[0]?.[3]?.download?.cid).toBe(ROOT)
    const text = printed.join('\n')
    const parsed = parseShareLink(text.match(/https:\/\/viewer\.test\/#\S+/)?.[0] ?? '')
    expect(parsed.rootCid.toString()).toBe(ROOT)
    // Only a restricted link leaves its key out, printed on a line of its own.
    const accessKey = text.match(/^fak1_\S+/m)?.[0]
    expect(parsed.accessKey == null).toBe(accessKey != null)
    expect(accessKey != null).toBe('restricted' in mode)
    const key = await shareKeyResolver(parsed, shareKey(parsed, accessKey))({ appMetadata: labels } as never)
    const { groupKey: kk } = await deriveGroupKey(OWNER, { owner: OWNER.address, groupKeyId: GROUP_KEY })
    expect(bytesToHex(key)).toBe(bytesToHex(keyForEnvelope(kk, labels)))
  })

  it.each([
    ['view-only credentials', { viewAddress: OWNER.address }, /Sharing needs the owner wallet/],
    ['a --piece that is not a CID', { privateKey: OWNER_KEY, piece: 'nope' }, /Not a piece CID: nope/],
  ])('refuses %s before any RPC', async (_, flags, message) => {
    const { readOnlySynapse } = await import('../../get/get.js')
    vi.mocked(readOnlySynapse).mockClear()
    await expect(runGetShareLink(ROOT, { network: 'calibration', ...flags } as never)).rejects.toThrow(message)
    expect(readOnlySynapse).not.toHaveBeenCalled()
  })

  it('takes the upload as public when the private data sets cannot be listed', async () => {
    header.labels = pieceMetadata({ owner: OWNER.address, groupKeyId: GROUP_KEY }, { salt: newSalt() })
    own.error = new Error('HTTP request failed. URL: http://127.0.0.1:1/rpc/v1')
    const printed: string[] = []
    vi.spyOn(console, 'log').mockImplementation((line: string) => printed.push(line))

    await runGetShareLink(ROOT, { privateKey: OWNER_KEY, network: 'calibration', viewer: 'https://viewer.test/' })

    const parsed = parseShareLink(printed.join('\n').match(/https:\/\/viewer\.test\/#\S+/)?.[0] ?? '')
    expect(parsed.providers).toBeUndefined()
  })

  it('with --piece, fails without the RPC URL when the private data sets cannot be listed', async () => {
    own.error = new Error('HTTP request failed. URL: http://127.0.0.1:1/rpc/v1')
    const piece = 'bafkzcibcgmcfzo4vnay2rysh5udpp4ut7lprug3enpwikqvmnjgnekjjcnrwsjy'
    const failure = await runGetShareLink(ROOT, { privateKey: OWNER_KEY, network: 'calibration', piece }).catch(
      (error: unknown) => error
    )
    expect(String((failure as Error).message)).toMatch(/Could not list your private data sets: .*<url>/)
    expect(String((failure as Error).message)).not.toContain('127.0.0.1')
  })
})

describe('readRange', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  const grants = async () => ['FOC-Grant x']
  /** A provider answering 206 with `size` bytes streamed in 1 KiB chunks, and `headers`. */
  const serve = (size: number, headers: Record<string, string> = {}) => {
    const sent = { chunks: 0 }
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent.chunks * 1024 >= size) return controller.close()
        sent.chunks++
        controller.enqueue(new Uint8Array(1024))
      },
    })
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(body, { status: 206, headers }))
    )
    return sent
  }

  it('returns a range within what was asked', async () => {
    serve(4096, { 'content-range': 'bytes 0-4095/100000' })
    expect(await readRange('https://a.test', ROOT, grants, 'bytes=0-4095', 4096)).toHaveLength(4096)
  })

  it('stops reading a body without Content-Length once it passes what was asked', async () => {
    const sent = serve(64 * 1024 * 1024)
    await expect(readRange('https://a.test', ROOT, grants, 'bytes=-4096', 4096)).rejects.toThrow(
      /more than the 4096 bytes asked for/
    )
    expect(sent.chunks).toBeLessThan(10)
  })

  it.each([
    ['larger than asked', 'bytes 0-8191/100000'],
    ['malformed', 'bytes */100000'],
  ])('refuses a Content-Range %s', async (_, contentRange) => {
    serve(4096, { 'content-range': contentRange })
    await expect(readRange('https://a.test', ROOT, grants, 'bytes=0-4095', 4096)).rejects.toThrow(/more than the/)
  })

  it('refuses a body shorter than its Content-Range', async () => {
    serve(2048, { 'content-range': 'bytes 0-4095/100000' })
    await expect(readRange('https://a.test', ROOT, grants, 'bytes=0-4095', 4096)).rejects.toThrow(
      /2048 bytes for a range/
    )
  })
})
