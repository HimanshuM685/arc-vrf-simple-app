import { useCallback, useState } from 'react'
import { parseAbi, parseEventLogs, BaseError, ContractFunctionRevertedError, isAddressEqual, type Address, type Hash } from 'viem'
import { estimateFeesPerGas, getPublicClient, readContract, simulateContract, waitForTransactionReceipt, writeContract } from 'wagmi/actions'
import { playgroundAbi } from '../abi'
import { MIN_MAX_FEE, PLAYGROUND, VRF, wagmiConfig, type Mode } from './config'
import { gameIndex, type GameName } from './games'
import { coordinatorAbi } from './verify'

type GameFn = 'requestNumber' | 'rollDice' | 'flipCoin' | 'playHiLo' | 'drawWinners'

export type Status = 'signing' | 'requested' | 'settled' | 'failed'

export type Round = {
  key: number
  mode: Mode
  contract: Address
  game: GameName
  a: bigint
  b: bigint
  names?: string[]
  status: Status
  error?: string
  requestId?: bigint
  requestTx?: Hash
  requestBlock?: bigint
  fee?: bigint
  words?: readonly bigint[]
  fulfillTx?: Hash
  startedAt: number
  settledAt?: number
}

export type PlayArgs = { game: GameName; fn: GameFn; args: readonly unknown[]; numWords: number; a: bigint; b: bigint; names?: string[] }

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** Log-scan window per poll, well under common RPC block-range limits; it catches up far faster than Arc's ~0.5 s blocks. */
const MAX_SCAN_BLOCKS = 2000n
/** Re-scan this many blocks per window in case an RPC node had not indexed the latest logs yet. */
const SCAN_OVERLAP_BLOCKS = 20n

/** Arc VRF reverts that bubble up through the playground (signatures from arc-vrf contracts/src). */
const vrfErrorsAbi = parseAbi([
  'error InvalidConsumer(uint256 subId, address consumer)',
  'error InvalidSubscription()',
  'error LinkPaymentNotSupported()',
  'error GasLimitTooBig(uint32 have, uint32 want)',
  'error NumWordsTooBig(uint32 have, uint32 want)',
  'error InvalidRequestConfirmations(uint16 have, uint16 min, uint16 max)',
  'error FeeTooLow(uint256 paid, uint256 price)',
])
const callAbi = [...playgroundAbi, ...vrfErrorsAbi] as const

/** What each revert means and how to fix it, following the Arc VRF docs' error list. */
const ERROR_HELP: Record<string, string> = {
  InvalidConsumer: 'The playground is not a consumer of this subscription yet. Add its address on the Arc VRF subscriptions page.',
  InvalidSubscription: 'The subscription id is wrong or the subscription was cancelled. Check VITE_SUB_ID.',
  LinkPaymentNotSupported: 'Arc VRF only bills in USDC. Use nativeExtraArgs() or empty extraArgs.',
  GasLimitTooBig: 'The callback gas limit is above the coordinator maximum (2,500,000).',
  NumWordsTooBig: 'Too many random words: at most 500 with a subscription, 10 with direct funding.',
  InvalidRequestConfirmations: 'requestConfirmations is out of range (0 to 200).',
  FeeTooLow: 'The wrapper was paid less than the request price. Try again so the fee is re-quoted at the current gas price.',
  InsufficientPayment: 'You sent less USDC than this play costs. Try again so the fee is re-quoted at the current gas price.',
  HiLoRoundPending: 'You already have a higher-or-lower round waiting for its answer.',
  HiLoNotAbandonable: 'There is no round to give up yet, or it has not waited long enough.',
  BadRange: '“To” must be at least “From”.',
  BadDice: 'Use 1 to 10 dice with 2 to 100 sides.',
  BadRaffle: 'Use 1 to 1000 entries and 1 to 20 winners, no more winners than entries.',
  RefundFailed: 'The contract could not send your change back to this address.',
}

export function errorText(e: unknown) {
  if (e instanceof BaseError) {
    const revert = e.walk((x) => x instanceof ContractFunctionRevertedError)
    const name = revert instanceof ContractFunctionRevertedError ? revert.data?.errorName : undefined
    if (name) return ERROR_HELP[name] ? `${name}: ${ERROR_HELP[name]}` : name
    return e.shortMessage
  }
  return e instanceof Error ? e.message : String(e)
}

/** Quote the direct-funding fee at the fee cap we will send with. The wrapper prices at tx.gasprice,
 * which is never above maxFeePerGas, so paying the quote at the cap always covers it; change is refunded. */
export async function quoteDirect(game: GameName, numWords: number) {
  const contract = PLAYGROUND.direct
  if (!contract) return undefined
  const { maxFeePerGas } = await estimateFeesPerGas(wagmiConfig)
  const cap = maxFeePerGas > MIN_MAX_FEE ? maxFeePerGas : MIN_MAX_FEE
  const fee = await readContract(wagmiConfig, {
    address: contract,
    abi: playgroundAbi,
    functionName: 'quote',
    args: [gameIndex(game), numWords, cap],
  })
  return { fee, maxFeePerGas: cap }
}

export function useRounds() {
  const [rounds, setRounds] = useState<Round[]>([])
  const patch = (key: number, p: Partial<Round>) => setRounds((rs) => rs.map((r) => (r.key === key ? { ...r, ...p } : r)))

  const play = useCallback(async (mode: Mode, p: PlayArgs) => {
    const contract = PLAYGROUND[mode]
    if (!contract) return
    const key = Date.now()
    setRounds((rs) => [{ key, mode, contract, game: p.game, a: p.a, b: p.b, names: p.names, status: 'signing', startedAt: key }, ...rs])
    try {
      // 1. Pay (direct) or not (subscription), and send the request.
      let value = 0n
      let maxFeePerGas: bigint | undefined
      if (mode === 'direct') {
        const q = await quoteDirect(p.game, p.numWords)
        if (!q) throw new Error('Direct playground address missing')
        value = q.fee
        maxFeePerGas = q.maxFeePerGas
      }
      // Simulate first so a revert (not a consumer, fee too low, round pending…) shows a named reason
      // instead of an opaque wallet error, and nothing is signed.
      const { request } = await simulateContract(wagmiConfig, {
        address: contract,
        abi: callAbi,
        // The union of game functions is checked by the contract ABI at runtime; args shapes come from each game form.
        functionName: p.fn as 'flipCoin',
        args: p.args as [boolean],
        value,
        maxFeePerGas,
      })
      const hash = await writeContract(wagmiConfig, request)
      const receipt = await waitForTransactionReceipt(wagmiConfig, { hash })
      if (receipt.status !== 'success') throw new Error('Request transaction reverted')
      const ev = parseEventLogs({ abi: playgroundAbi, logs: receipt.logs, eventName: 'Requested' }).find((l) =>
        isAddressEqual(l.address, contract),
      )
      if (!ev) throw new Error('No Requested event in the request transaction')
      const requestId = ev.args.requestId
      // Use the inputs the contract stored (e.g. the HiLo card), not what the form showed.
      patch(key, { status: 'requested', requestId, requestTx: hash, requestBlock: receipt.blockNumber, fee: value, a: ev.args.a, b: ev.args.b })

      // 2. Wait for the Arc VRF node. The answer arrives in a separate transaction, usually within seconds.
      // Each poll pins one recent block `head`: it scans the coordinator's RandomWordsFulfilled logs up to
      // `head` in short windows (so the range never outgrows RPC limits) and reads the playground at `head`
      // (recent, so pruned nodes still serve it). Settled shows the result at once; an answer at or before
      // `head` with the playground still unsettled means the callback failed and nothing more will come.
      const client = getPublicClient(wagmiConfig)!
      let answer: { blockNumber: bigint; transactionHash: Hash } | undefined
      let scanFrom = receipt.blockNumber
      let settledPolls = 0
      for (let i = 0; ; i++) {
        try {
          const head = await client.getBlockNumber()
          if (!answer && head >= scanFrom) {
            const toBlock = head < scanFrom + MAX_SCAN_BLOCKS ? head : scanFrom + MAX_SCAN_BLOCKS
            const [log] = await client.getContractEvents({
              address: VRF.coordinator,
              abi: coordinatorAbi,
              eventName: 'RandomWordsFulfilled',
              args: { requestId },
              fromBlock: scanFrom,
              toBlock,
            })
            if (log) answer = log
            // Overlap the next window so a log a lagging RPC node had not indexed yet is not skipped.
            else if (toBlock - SCAN_OVERLAP_BLOCKS > scanFrom) scanFrom = toBlock - SCAN_OVERLAP_BLOCKS
          }
          const r = await client.readContract({ address: contract, abi: playgroundAbi, functionName: 'getRequest', args: [requestId], blockNumber: head })
          if (r.settled) {
            if (settledPolls === 0) patch(key, { status: 'settled', words: r.words, settledAt: Date.now() })
            // Keep scanning only to find the answer tx for Verify, and give up on that after a while.
            if (answer || ++settledPolls > 20) {
              if (answer) patch(key, { fulfillTx: answer.transactionHash })
              return
            }
          } else if (answer && answer.blockNumber <= head) {
            patch(key, { status: 'failed', error: 'Callback reverted: the answer arrived but the playground callback did not store it. The request was charged and is not re-run, so make a new request.', fulfillTx: answer.transactionHash })
            return
          }
        } catch {
          // A flaky RPC call is not a failed round: the answer is still coming, so keep waiting.
        }
        // Never re-request: a slow answer is still coming. Just keep waiting.
        await sleep(i < 15 ? 2000 : 6000)
      }
    } catch (e) {
      patch(key, { status: 'failed', error: errorText(e) })
    }
  }, [])

  return { rounds, play }
}
