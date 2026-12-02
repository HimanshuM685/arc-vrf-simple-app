import { createPublicClient, defineChain, isAddress, type Address } from 'viem'
import { createConfig, fallback, http } from 'wagmi'
import { injected } from 'wagmi/connectors'

const RPCS = [
  'https://arc-testnet-rpc.publicnode.com',
  'https://rpc.blockdaemon.testnet.arc.io',
  'https://rpc.testnet.arc.io',
  'https://rpc.quicknode.testnet.arc.io',
]

// Arc's native gas token is USDC with 18 decimals (same definition as @arc-vrf/sdk chains.ts).
export const arcTestnet = defineChain({
  id: 5042002,
  name: 'Arc Testnet',
  nativeCurrency: { name: 'USDC', symbol: 'USDC', decimals: 18 },
  // Public RPCs in the order the Arc VRF docs and @arc-vrf/sdk use. rpc.testnet.arc.io keeps full log history.
  rpcUrls: { default: { http: RPCS } },
  blockExplorers: { default: { name: 'Arc Explorer', url: 'https://explorer.testnet.arc.io' } },
  // ~0.5 s blocks. viem derives its polling interval and block-number cache from this (default 4 s).
  blockTime: 500,
  testnet: true,
})

export const wagmiConfig = createConfig({
  chains: [arcTestnet],
  connectors: [injected()],
  // Try each public RPC in turn when one fails or rate limits.
  transports: { [arcTestnet.id]: fallback(RPCS.map((url) => http(url))) },
})

/** RPC that keeps full history. The others prune old logs and transactions and answer null for them,
 * which viem's fallback does not retry, so lookups by hash and old log ranges go here. */
const FULL_HISTORY_RPC = 'https://rpc.testnet.arc.io'

export const historyClient = createPublicClient({
  chain: arcTestnet,
  transport: fallback([FULL_HISTORY_RPC, ...RPCS.filter((u) => u !== FULL_HISTORY_RPC)].map((url) => http(url))),
})

/** Arc's mempool drops transactions with maxFeePerGas below 20 gwei. */
export const MIN_MAX_FEE = 20_000_000_000n

// Arc VRF on Arc Testnet, from https://arcvrf.007575.xyz/docs#addresses
export const VRF = {
  coordinator: '0xe852aAb2d5c609B89Ea2B39e1451608D8649827a',
  wrapper: '0xD854D5F611938F60D614a69Ec58033d37aF54d75',
  blockhashStore: '0x57b28753a79edcEa25F1790C971135a853Ef82E2',
  batchCoordinator: '0x8861dCBA2D13d6D0723C9b7E56A0D88758Dc8273',
  keyHash: '0xcf39e27191d1d13c8fec1a175eda831392ef974fe21a5a0a0680c3a22c6deb88',
} as const

const env = (v: string | undefined) => (v && isAddress(v) ? (v as Address) : undefined)

export type Mode = 'direct' | 'subscription'

export const PLAYGROUND: Record<Mode, Address | undefined> = {
  direct: env(import.meta.env.VITE_DIRECT_ADDRESS),
  subscription: env(import.meta.env.VITE_SUB_ADDRESS),
}
export const SUB_ID = import.meta.env.VITE_SUB_ID ? BigInt(import.meta.env.VITE_SUB_ID) : undefined

export const explorerTx = (hash: string) => `https://explorer.testnet.arc.io/tx/${hash}`
export const explorerAddress = (a: string) => `https://explorer.testnet.arc.io/address/${a}`
// Arc VRF's own pages: each request's derivation, and the request a transaction made or answered.
export const vrfRequestPage = (id: bigint) => `https://arcvrf.007575.xyz/requests/${id}`
export const vrfTxPage = (hash: string) => `https://arcvrf.007575.xyz/tx/${hash}`

export const short = (hex: string, n = 6) => (hex.length <= 2 * n + 2 ? hex : `${hex.slice(0, n + 2)}…${hex.slice(-n)}`)
