import { expect, it, vi } from 'vitest'
import { ownProviderUrls } from '../../common/ipfs-car-fetch.js'

const on = (serviceURL: string) => ({ provider: { pdp: { serviceURL } } })
vi.mock('../../core/data-set/index.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  listDataSets: async () => [on('https://a'), on('https://b'), on('https://a'), { provider: undefined }],
}))

it('names each provider once, however many data sets it holds', async () => {
  expect(await ownProviderUrls({} as never)).toEqual(['https://a', 'https://b'])
})
