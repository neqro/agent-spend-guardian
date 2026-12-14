# Agent Spend Guardian — x402 payments on Stellar, with a leash

**Give your AI agent a wallet, not your keys.**

Agents can now pay for APIs per call with [x402](https://developers.stellar.org/docs/build/agentic-payments/x402)
on Stellar: the agent signs a USDC transfer authorization, a facilitator
settles it on-chain in ~5 seconds, no gas token needed. That is powerful —
and exactly why nobody wants to hand an agent an unbounded key.

This project is the missing policy layer. Before any payment is signed, a
**guardian** checks:

1. **Allowlist** — is this endpoint approved for spending?
2. **Daily budget** — does today's spending + this price stay under the cap?
3. **Receipts** — every settled payment is recorded with its Stellar tx hash.

When the budget is gone, the guardian refuses to sign. The agent stops
spending, provably.

## Named user, real flow

Built by [@neqro](https://github.com/neqro), who already sells a paid agent
tool — Stonk Scout Premium charges **$0.01 per call** over x402 — and runs
agents that spend real money on inference and API calls. The demo below is
that exact flow on Stellar: a buyer agent paying $0.01/call for a premium
market signal, with a $0.05/day guardian budget. Five calls settle on-chain;
the sixth is blocked before signing.

## Architecture

```
buyer agent ──GET /api/premium-signal──▶ seller (Express + @x402/express)
            ◀──402 + price──────────────
   guardian check: allowlist? budget?
            ──signed payment auth──────▶ facilitator ──▶ Stellar testnet
            ◀──200 + signal + tx hash───   (USDC SAC transfer, ~5s)
   receipt recorded (amount, tx, explorer link)
```

- `src/guardian.js` — policy core (budget, allowlist, receipts), unit-tested
- `src/seller.js` — paid endpoint + dashboard UI
- `src/buyer.js` — agent that pays through the guardian (`--calls N` demo)
- `scripts/setup-testnet.js` — keypairs, Friendbot funding, USDC trustlines

Payments use the testnet USDC SAC contract
`CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA`
(issuer `GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5`).
Mainnet is a config change: `NETWORK=stellar:pubnet` + mainnet facilitator.

## Run it (Stellar testnet)

```bash
npm install
npm run setup:testnet     # creates buyer+seller, Friendbot XLM, USDC trustlines
# then fund the printed BUYER address with testnet USDC: https://faucet.circle.com
npm start                 # seller + dashboard on http://localhost:3001
npm run buyer -- --calls 7   # 5 settle, 6th blocked by the $0.05 budget
npm test                  # guardian unit tests
```

Open http://localhost:3001 to watch budget, receipts (with Stellar Expert
tx links) and blocked attempts update live.

## Proof (Stellar testnet, 2026-12-14)

First end-to-end run: buyer agent with a 0.05 USDC/day guardian budget paid
$0.01/call; five calls settled on-chain, the sixth was blocked before signing.

- Settle txs: [`69bf4334…`](https://stellar.expert/explorer/testnet/tx/69bf4334d2da5d1f3b22599d16a37842e86d0e12ae66c8bf51ef72ecaace3d1e),
  [`46c8393e…`](https://stellar.expert/explorer/testnet/tx/46c8393ef48888691c7aeead44553a814ff109a40e322adff534161a1482126b),
  [`58719e39…`](https://stellar.expert/explorer/testnet/tx/58719e39bbd7371ca466583ca08963e0aee8278130cea4c0a924dd864841455e),
  [`f6cff0c6…`](https://stellar.expert/explorer/testnet/tx/f6cff0c6b5018e655ef14b35a40068ce0e68a814a825986f164bb9cc84005e52),
  [`e21e49ab…`](https://stellar.expert/explorer/testnet/tx/e21e49ab4fba3d407cb7219a341c65aee0e852a05bca427ccb31d88306db2e44)
- Blocked 6th call: `daily budget exceeded: spent 0.05 + price 0.01 > budget 0.05 USDC`
- Facilitator: OpenZeppelin Channels testnet (`channels.openzeppelin.com/x402/testnet`,
  free API key from `/testnet/gen`, sent as Bearer auth). The default
  x402.org facilitator timed out on Stellar testnet verify during development.

## Roadmap

- MPP charge support on the same endpoint (dual-protocol seller)
- Per-endpoint budgets and approval prompts for large payments
- Soroban smart-account policies so the budget is enforced on-chain,
  not just by the client

## Status

Built for Stellar Hacks: Full Orbit (Dec 2026). Testnet demo; not audited,
do not use these keys or this code with mainnet funds as-is.
