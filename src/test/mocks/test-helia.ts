import { noise } from '@chainsafe/libp2p-noise'
import { yamux } from '@chainsafe/libp2p-yamux'
import { withBitswap } from '@helia/bitswap'
import { withLibp2pLight } from '@helia/libp2p/light'
import { identify } from '@libp2p/identify'
import { tcp } from '@libp2p/tcp'
import { createHeliaLight } from 'helia/light'

/**
 * Creates a Helia node for testing with TCP-only transport.
 *
 * This configuration avoids UDP socket issues that can occur on Windows CI
 * by using only TCP transport and localhost binding.
 *
 * @returns A Helia instance configured for testing
 */
export async function createTestHelia() {
  // TCP-only, same construction path as createPinningHeliaNode
  const helia = withBitswap(
    withLibp2pLight(createHeliaLight(), {
      addresses: {
        listen: ['/ip4/127.0.0.1/tcp/0'], // Localhost only, random port
      },
      transports: [tcp()],
      connectionEncrypters: [noise()],
      streamMuxers: [yamux()],
      services: {
        identify: identify(),
      },
    })
  )
  await helia.start()
  return helia
}
