import { paginate } from '@filoz/synapse-core'
import { getApprovedProviderIds } from '@filoz/synapse-core/warm-storage'

/** Every provider id approved in the warm storage service, across all pages. */
export async function getAllApprovedProviderIds(
  client: Parameters<typeof getApprovedProviderIds>[0]
): Promise<bigint[]> {
  const providerIds: bigint[] = []
  for await (const providerId of paginate(({ cursor }) => getApprovedProviderIds(client, { cursor }))) {
    providerIds.push(providerId)
  }
  return providerIds
}
