# Arc VRF Playground

A small example dApp that shows what you can build with [Arc VRF](https://arcvrf.007575.xyz/docs), the verifiable random function on Arc Testnet. It has five games, both ways of paying for randomness, and an on-chain verifier for every result.

| Game | Words | How the result is derived |
|---|---|---|
| Random number | 1 | `min + word mod (max - min + 1)` |
| Dice (1–10 dice, d4–d100) | one per die | `word[i] mod sides + 1` |
| Coin flip | 1 | even word = heads; your call is locked in with the request |
| Higher or lower | 1 | next card `word mod 13 + 1` against your stored card; one open round per player, which you can give up (as a loss: streak resets and the card goes back to 7) if no answer lands within ~1 hour |
| Raffle | 1 | partial Fisher–Yates over the entries; only the list hash goes on-chain, before the draw |

Each result opens as a receipt that shows the random words and the math that produced the result. **Verify on-chain** then rebuilds the whole chain of evidence from raw Arc Testnet data in your browser:

1. The coordinator's `RandomWordsRequested` event: pre-seed, official key hash, and sender.
2. `requestId == keccak256(keyHash, preSeed)`.
3. `seed = keccak256(preSeed ‖ blockhash(requestBlock))`.
4. The proof in the fulfilment calldata uses the registered key and this pre-seed. `VRF.sol` checked it on-chain.
5. `randomness == keccak256(3, γ)` matches the coordinator's `RandomWordsFulfilled` event.
6. `words[i] == keccak256(randomness, i)`, and the game result recomputed in the browser matches the contract's `resultOf`.

Each receipt also links to Arc VRF's public pages: `arcvrf.007575.xyz/requests/<requestId>` for the request, and `arcvrf.007575.xyz/tx/<hash>` for the request a transaction made or answered.

## Layout

```
contracts/   Foundry
  src/PlaygroundGames.sol         all game logic, shared by both funding modes
  src/PlaygroundDirect.sol        direct funding: the player pays the wrapper per request, change refunded
  src/PlaygroundSubscription.sol  subscription: the app's subscription pays, the player pays only gas
  script/Deploy.s.sol             deploys both contracts
  test/Playground.t.sol           unit tests, plus one fork test against the live wrapper
web/         Vite + React + wagmi/viem + Tailwind
  src/lib/play.ts      quote, then send, then wait for the answer (it never re-requests)
  src/lib/verify.ts    the on-chain fairness check
  src/lib/games.ts     result math, mirrors the Solidity code
```

## Run it

You need [Foundry](https://getfoundry.sh), Node 20+, and a wallet holding some Arc Testnet USDC. A direct-funded play costs about 0.007 USDC at 25 gwei.

```bash
git submodule update --init --recursive
cd contracts && forge test
```

Optionally, run a smoke test of a real request against the live Arc VRF wrapper:

```bash
forge test --fork-url arc_testnet --mt test_fork
```

### Deploy

1. Create and fund a subscription at <https://arcvrf.007575.xyz/subscriptions>. 1 USDC covers many test requests. Note its id.
2. Deploy both playgrounds:
   ```bash
   PRIVATE_KEY=0x... SUB_ID=<id> forge script script/Deploy.s.sol --rpc-url arc_testnet --broadcast
   ```
3. On the subscription page, add the printed `PlaygroundSubscription` address as a consumer. Until you do, subscription-mode plays revert with `InvalidConsumer`.
4. Copy the three printed `VITE_*` lines into `web/.env`. See `web/.env.example`.

### Web

```bash
cd web && npm install && npm run dev
```

If you change the contracts, run `npm run abi` to regenerate `src/abi.ts` (this needs `forge` on your PATH).

## Network

Arc Testnet, chain `5042002`, gas paid in USDC with a 20 gwei floor. The web app uses the same public RPCs as the Arc VRF docs, in this order with automatic fallback: `arc-testnet-rpc.publicnode.com`, `rpc.blockdaemon.testnet.arc.io`, `rpc.testnet.arc.io`, `rpc.quicknode.testnet.arc.io`. Foundry's `arc_testnet` alias points at publicnode.

| Arc VRF contract | Address |
|---|---|
| Coordinator | `0xe852aab2d5c609b89ea2b39e1451608d8649827a` |
| Wrapper | `0xd854d5f611938f60d614a69ec58033d37af54d75` |
| Key hash | `0xcf39e27191d1d13c8fec1a175eda831392ef974fe21a5a0a0680c3a22c6deb88` |
| BlockhashStore | `0x57b28753a79edcea25f1790c971135a853ef82e2` |
| Batch helper | `0x8861dcba2d13d6d0723c9b7e56a0d88758dc8273` |

## Troubleshooting

The app simulates every play before you sign, so a revert shows up by name with a fix:

| You see | What to do |
|---|---|
| `InvalidConsumer` | Add `PlaygroundSubscription` as a consumer on the subscription page. |
| `InvalidSubscription` | Wrong `VITE_SUB_ID`, or the subscription was cancelled. |
| `FeeTooLow` / `InsufficientPayment` | Gas moved between the quote and the send. Play again to re-quote. |
| `GasLimitTooBig` / `NumWordsTooBig` | Over 2,500,000 callback gas, or over 500 words (subscription). |
| `NumWordsTooHigh` | Over 10 words with direct funding (wrapper limit). |
| `IsDisabled` / `NotConfigured` | The wrapper is paused or not set up; direct funding is unavailable. Use subscription mode. |
| `LinkPaymentNotSupported` | Arc VRF only takes USDC: use `nativeExtraArgs()` or empty `extraArgs`. |
| `InvalidRequestConfirmations` | `requestConfirmations` outside 0–200. |
| Still waiting after ~30 s | The request waits on-chain: an empty subscription, expensive gas, or the node is down. It still lands later. Don't re-request. |
| Callback reverted | The answer arrived but the callback failed. The request is charged and not re-run; play again. |

Removing a consumer or cancelling a subscription waits until no requests are pending. Cancellation refunds are claimed with **Withdraw to my address** on the subscription page.

## Fair-play rules the contracts follow

- **Lock inputs before requesting.** Ranges, guesses, dice counts and the raffle list hash are stored in the transaction that asks for randomness.
- **Never re-request.** A slow answer is still coming, and asking again would let someone discard results they dislike.
- **Keep the callback trivial.** `fulfillRandomWords` only stores words and updates counters. It never reverts, because a failed callback is charged and not retried.
- **Never spend the house balance.** Direct mode requires `msg.value >= price` and refunds the difference.
- **Match answers by request id.** Answers can arrive in any order, so each one is stored under its `requestId`.
- **Results are public math.** `resultOf` and `winnersOf` are views over the stored words.

Arc VRF is unaudited testnet software that runs on a single operator. The operator can delay an answer but cannot change it.
