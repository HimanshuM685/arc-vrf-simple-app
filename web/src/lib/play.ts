import { useCallback, useState } from 'react'
import { parseAbi, parseEventLogs, BaseError, ContractFunctionRevertedError, isAddressEqual, zeroHash, type Address, type Hash } from 'viem'
import { estimateFeesPerGas, getPublicClient, readContract, simulateContract, waitForTransactionReceipt, writeContract } from 'wagmi/actions'
import { playgroundAbi } from '../abi'
import { PLAYGROUND, feeCap, VRF, historyClient, wagmiConfig, type Mode } from './config'
import { gameIndex, type GameName } from './games'
import { coordinatorAbi, findAnswerTx } from './verify'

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
  requestedAt?: number
  fee?: bigint
  words?: readonly bigint[]
  fulfillTx?: Hash
  startedAt: number
  settledAt?: number
}

export type PlayArgs = { game: GameName; fn: GameFn; args: readonly unknown[]; numWords: number; a: bigint; b: bigint; names?: string[] }

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** Arc VRF reverts that bubble up through the playground (signatures from arc-vrf contracts/src). */
const vrfErrorsAbi = parseAbi([
  'error InvalidConsumer(uint256 subId, address consumer)',
  'error InvalidSubscription()',
  'error LinkPaymentNotSupported()',
  'error GasLimitTooBig(uint32 have, uint32 want)',
  'error NumWordsTooBig(uint32 have, uint32 want)',
  'error InvalidRequestConfirmations(uint16 have, uint16 min, uint16 max)',
  'error FeeTooLow(uint256 paid, uint256 price)',
  // Wrapper (direct funding) request path.
  'error NumWordsTooHigh(uint32 have, uint8 max)',
  'error IsDisabled()',
  'error NotConfigured()',
])
const callAbi = [...playgroundAbi, ...vrfErrorsAbi] as const

/** What each revert means and how to fix it, following the Arc VRF docs' error list. The How it works
 * page renders this same list, so it is the one place to edit. */
export const ERROR_HELP: Record<string, string> = {
  InvalidConsumer: 'The playground is not a consumer of this subscription yet. Add its address on the Arc VRF subscriptions page.',
  InvalidSubscription: 'The subscription id is wrong or the subscription was cancelled. Check VITE_SUB_ID.',
  LinkPaymentNotSupported: 'Arc VRF only bills in USDC. Use nativeExtraArgs() or empty extraArgs.',
  GasLimitTooBig: 'The callback gas limit is above the coordinator maximum (2,500,000).',
  NumWordsTooBig: 'Too many random words for the coordinator: at most 500 per subscription request.',
  NumWordsTooHigh: 'Too many random words for the wrapper: direct funding allows at most 10 per request.',
  IsDisabled: 'The Arc VRF wrapper is paused by its operator, so direct funding is unavailable. Use the subscription mode or try later.',
  NotConfigured: 'The Arc VRF wrapper has not been configured yet, so direct funding is unavailable.',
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
    // `Error(string)` and `Panic(uint256)` decode by name too; their reason string is the useful part.
    if (name && name !== 'Error' && name !== 'Panic') return ERROR_HELP[name] ? `${name}: ${ERROR_HELP[name]}` : name
    return e.shortMessage
  }
  return e instanceof Error ? e.message : String(e)
}

/** Quote the direct-funding fee at the fee cap we will send with. The wrapper prices at tx.gasprice,
 * which is never above maxFeePerGas, so paying the quote at the cap always covers it; change is refunded. */
export async function quoteDirect(game: GameName, numWords: number) {
  const contract = PLAYGROUND.direct
  if (!contract) return undefined
  const cap = feeCap((await estimateFeesPerGas(wagmiConfig)).maxFeePerGas)
  const fee = await readContract(wagmiConfig, {
    address: contract,
    // The quote calls the wrapper, so its reverts (IsDisabled, NotConfigured) need the wrapper errors.
    abi: callAbi,
    functionName: 'quote',
    args: [gameIndex(game), numWords, cap],
  })
  return { fee, maxFeePerGas: cap }
}

export function useRounds() {
  const [rounds, setRounds] = useState<Round[]>([])
  const patch = useCallback((key: number, p: Partial<Round>) => setRounds((rs) => rs.map((r) => (r.key === key ? { ...r, ...p } : r))), [])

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
      // viem trims `request.abi` to the called function; send with the full ABI so a revert in the
      // wallet's own gas estimate (state changed since the simulation) still decodes by name.
      const hash = await writeContract(wagmiConfig, { ...request, abi: callAbi })
      const receipt = await waitForTransactionReceipt(wagmiConfig, { hash })
      if (receipt.status !== 'success') throw new Error('Request transaction reverted')
      const ev = parseEventLogs({ abi: playgroundAbi, logs: receipt.logs, eventName: 'Requested' }).find((l) =>
        isAddressEqual(l.address, contract),
      )
      if (!ev) throw new Error('No Requested event in the request transaction')
      const { requestId, player } = ev.args
      // Use the inputs the contract stored (e.g. the HiLo card), not what the form showed.
      patch(key, { status: 'requested', requestId, requestTx: hash, requestBlock: receipt.blockNumber, requestedAt: Date.now(), fee: value, a: ev.args.a, b: ev.args.b })

      // 2. Wait for the Arc VRF node. The answer arrives in a separate transaction, usually within seconds.
      // No log scanning here: `settled` never flips back, so one read at latest shows the result. Every few
      // polls, a read pinned to one recent block also checks the coordinator's commitment, which it deletes
      // when it processes the answer: gone while the playground is still unsettled means it was not delivered.
      // A HiLo round the player gave up is also finished: its late answer no longer counts.
      const client = getPublicClient(wagmiConfig)!
      // Best effort: the answer tx is only for the receipt link; Verify looks it up again if missing.
      const attachAnswerTx = async () => {
        for (let tries = 0; tries < 10; tries++) {
          try {
            const tx = await findAnswerTx(requestId, receipt.blockNumber, await historyClient.getBlockNumber())
            if (tx) return patch(key, { fulfillTx: tx })
          } catch {
            // Lagging or rate-limited RPC: try again shortly.
          }
          await sleep(3000)
        }
      }
      for (let i = 0; ; i++) {
        try {
          let r = await client.readContract({ address: contract, abi: playgroundAbi, functionName: 'getRequest', args: [requestId] })
          const head = !r.settled && i % 5 === 4 ? await client.getBlockNumber() : undefined
          // A node behind the request block has no request yet, so its empty commitment would mean nothing.
          if (head !== undefined && head >= receipt.blockNumber) {
            const at = { blockNumber: head }
            const [commitment, atHead, stats, open] = await Promise.all([
              client.readContract({ address: VRF.coordinator, abi: coordinatorAbi, functionName: 's_requestCommitments', args: [requestId], ...at }),
              client.readContract({ address: contract, abi: playgroundAbi, functionName: 'getRequest', args: [requestId], ...at }),
              p.game === 'HiLo' ? client.readContract({ address: contract, abi: playgroundAbi, functionName: 'players', args: [player], ...at }) : undefined,
              p.game === 'HiLo' ? client.readContract({ address: contract, abi: playgroundAbi, functionName: 'hiloRounds', args: [player], ...at }) : undefined,
            ])
            r = atHead
            // Unsettled but no longer the open round: the player gave it up (abandonHiLo).
            if (!r.settled && stats && open && (!stats[6] || open[0] !== requestId)) {
              patch(key, { status: 'failed', error: 'You gave up this round: it counted as a loss and your card went back to 7. Its answer no longer counts.' })
              return
            }
            if (!r.settled && commitment === zeroHash) {
              patch(key, { status: 'failed', error: 'Not delivered: the coordinator closed this request without storing an answer in the playground. Either the callback reverted, or the subscription was cancelled while it waited. Requests are never re-run, so make a new request.' })
              void attachAnswerTx()
              return
            }
          }
          if (r.settled) {
            patch(key, { status: 'settled', words: r.words, settledAt: Date.now() })
            void attachAnswerTx()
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

  return { rounds, play, patch }
}
