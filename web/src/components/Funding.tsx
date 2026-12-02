import { useQuery } from '@tanstack/react-query'
import { formatEther, parseAbi } from 'viem'
import { useEstimateFeesPerGas, useReadContract } from 'wagmi'
import { MIN_MAX_FEE, PLAYGROUND, SUB_ID, VRF, explorerAddress, type Mode } from '../lib/config'
import { callbackGas, type GameName } from '../lib/games'
import { quoteDirect } from '../lib/play'

const subAbi = parseAbi([
  'function getSubscription(uint256 subId) view returns (uint96 balance, uint96 nativeBalance, uint64 reqCount, address owner, address[] consumers)',
])
// The wrapper's quote is the coordinator price plus a small wrapper overhead: a close upper bound for
// what one answer will take from the subscription.
const wrapperAbi = parseAbi([
  'function estimateRequestPriceNative(uint32 callbackGasLimit, uint32 numWords, uint256 requestGasPriceWei) view returns (uint256)',
])

const usdc = (v: bigint) => `${Number(formatEther(v)).toFixed(4)} USDC`

/** What one play costs, and who pays, in the current funding mode. */
export function Funding({ mode, game, numWords }: { mode: Mode; game: GameName; numWords: number }) {
  const quote = useQuery({
    queryKey: ['quote', game, numWords],
    queryFn: () => quoteDirect(game, numWords),
    enabled: mode === 'direct' && !!PLAYGROUND.direct,
    refetchInterval: 15_000,
  })
  const sub = useReadContract({
    address: VRF.coordinator,
    abi: subAbi,
    functionName: 'getSubscription',
    args: [SUB_ID ?? 0n],
    query: { enabled: mode === 'subscription' && SUB_ID !== undefined, refetchInterval: 15_000 },
  })
  const fees = useEstimateFeesPerGas({ query: { enabled: mode === 'subscription', refetchInterval: 15_000 } })
  const feeCap = fees.data && fees.data.maxFeePerGas > MIN_MAX_FEE ? fees.data.maxFeePerGas : MIN_MAX_FEE
  const answerCost = useReadContract({
    address: VRF.wrapper,
    abi: wrapperAbi,
    functionName: 'estimateRequestPriceNative',
    args: [callbackGas(game, numWords), numWords, feeCap],
    query: { enabled: mode === 'subscription', refetchInterval: 15_000 },
  })

  const gas = callbackGas(game, numWords).toLocaleString('en')

  if (mode === 'direct') {
    return (
      <p className="text-sm text-muted">
        You pay the wrapper{' '}
        <strong className="font-semibold text-ink">{quote.data ? usdc(quote.data.fee) : '…'}</strong> with this play
        ({numWords} word{numWords > 1 ? 's' : ''}, {gas} callback gas). Quoted at your fee cap; the contract refunds any change.
      </p>
    )
  }

  const consumers = sub.data?.[4] ?? []
  const added = PLAYGROUND.subscription && consumers.some((c) => c.toLowerCase() === PLAYGROUND.subscription!.toLowerCase())
  return (
    <p className="text-sm text-muted">
      Subscription {SUB_ID !== undefined ? <span className="hex">#{SUB_ID.toString().slice(0, 8)}…</span> : '(not set)'} pays
      on fulfilment, so you only pay gas. Balance{' '}
      <strong className="font-semibold text-ink">{sub.data ? usdc(sub.data[1]) : '…'}</strong>
      {sub.data && ` after ${sub.data[2]} answered requests`}.{' '}
      {sub.data && !added && (
        <span className="text-fail">
          The playground{' '}
          <a className="underline" href={explorerAddress(PLAYGROUND.subscription ?? '')} target="_blank" rel="noreferrer">
            contract
          </a>{' '}
          is not a consumer yet: add it on the{' '}
          <a className="underline" href="https://arcvrf.007575.xyz/subscriptions" target="_blank" rel="noreferrer">
            subscriptions page
          </a>
          .
        </span>
      )}
      {sub.data && added && sub.data[1] < (answerCost.data ?? 1n) && (
        <span className="text-fail">
          {sub.data[1] === 0n ? 'The subscription is empty' : `The balance is below the cost of one answer (about ${usdc(answerCost.data!)})`}, so
          requests will wait unanswered until it is funded on the{' '}
          <a className="underline" href="https://arcvrf.007575.xyz/subscriptions" target="_blank" rel="noreferrer">
            subscriptions page
          </a>
          .
        </span>
      )}
    </p>
  )
}
