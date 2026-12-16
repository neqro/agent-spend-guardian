# Agent Spend Guardian — agent payments on Stellar, with a leash

![Agent Spend Guardian logo](assets/logo.png)

[![CI](https://github.com/neqro/agent-spend-guardian/actions/workflows/ci.yml/badge.svg)](https://github.com/neqro/agent-spend-guardian/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

**Give your AI agent a wallet, not your keys.**

Agents can now pay for APIs per call on Stellar, over
[x402](https://developers.stellar.org/docs/build/agentic-payments/x402)
(facilitator-settled) or [MPP](https://developers.stellar.org/docs/build/agentic-payments/mpp)
(server-broadcast, no facilitator): the agent signs a USDC transfer, it
settles on-chain in seconds, no gas token needed. That is powerful — and
exactly why nobody wants to hand an agent an unbounded key. This demo runs
**both protocols against one guardian budget**: spend over x402 counts
against the same daily cap as spend over MPP.

This project is the missing policy layer. Before any payment is signed, a
**guardian** checks:

1. **Allowlist** — is this endpoint approved for spending?
2. **Daily budget** — does today's spending + this price stay under the cap?
   Endpoints can also carry their own tighter **per-endpoint sub-budget**
   (host- or URL-prefix-keyed), so one API can't eat the whole day.
3. **Approval threshold** — a single payment above the threshold is blocked
   unless the human explicitly approves it (`--approve`).
4. **Receipts** — every settled payment is recorded with its Stellar tx hash.

When the budget is gone, the guardian refuses to sign. The agent stops
spending, provably.

## One-command demo (no keys, no faucet)

```bash
npm install && npm run demo
```

Runs the exact guardian policy offline: five $0.01 calls settle inside a
$0.05/day budget, the sixth is blocked before signing, MPP shares the same
cap, and non-allowlisted / over-threshold payments are refused.

![npm run demo output](assets/demo.gif)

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
- `src/seller.js` — paid endpoints (x402 + MPP charge) + dashboard UI
- `src/buyer.js` — agent that pays through the guardian
  (`--calls N`, `--protocol x402|mpp`)
- `src/mcp-server.js` — MCP server exposing the guardian as agent tools
- `scripts/demo.js` — one-command offline policy demo
- `scripts/mainnet-preflight.js` — read-only mainnet readiness check
- `scripts/setup-testnet.js` — keypairs, Friendbot funding, USDC trustlines

Payments use the testnet USDC SAC contract
`CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA`
(issuer `GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5`).
Mainnet is a config change: `NETWORK=stellar:pubnet` + mainnet facilitator.
Preparation is done (template, preflight check, exact funding amounts):
see [docs/MAINNET.md](docs/MAINNET.md). The one real $0.01 settle is a
human-funded step; `npm run mainnet:preflight` verifies readiness without
sending anything.

## How to run (Stellar testnet)

```bash
npm install
npm run setup:testnet     # creates buyer+seller, Friendbot XLM, USDC trustlines
# then fund the printed BUYER address with testnet USDC: https://faucet.circle.com
npm start                 # seller + dashboard on http://localhost:3001
npm run buyer -- --calls 7              # x402: 5 settle, 6th blocked by the $0.05 budget
npm run buyer -- --protocol mpp --calls 4   # same budget, MPP charge instead
npm test                  # guardian unit tests
```

Open http://localhost:3001 to watch budget, receipts (with Stellar Expert
tx links) and blocked attempts update live.

The dashboard (also live at
[agent-spend-guardian.vercel.app](https://agent-spend-guardian.vercel.app))
includes a **"Try the guardian yourself"** panel: set a daily budget, an
endpoint sub-budget and an approval threshold, then let the agent buy
signals until the guardian cuts it off — including a non-allowlisted
endpoint and an over-threshold payment. That panel is an interactive
simulation of the exact policy in `src/guardian.js` running in the browser;
it makes no real payment (the server never signs from a visitor's click).
The real on-chain settles are in the proof section below.

Optional buyer policy knobs: `ENDPOINT_BUDGET_USDC` (sub-cap for the target
host) or `ENDPOINT_BUDGETS` (JSON map), and `APPROVAL_THRESHOLD_USDC`
(payments above it require `--approve`):

```bash
ENDPOINT_BUDGET_USDC=0.03 APPROVAL_THRESHOLD_USDC=0.02 \
  npm run buyer -- --calls 7            # endpoint cap cuts in at 0.03
npm run buyer -- --calls 1 --approve    # explicitly approve a large payment
```

## MCP tools — how agents actually call this

The guardian is also an [MCP](https://modelcontextprotocol.io) server
(stdio, JSON-RPC). The agent gets tools, not keys: `BUYER_SECRET` stays in
the server process env and is never returned by any tool.

| Tool | What it does |
| --- | --- |
| `guardian_check` | Ask the policy before paying: allowlist, daily + per-endpoint budget, approval threshold |
| `guardian_summary` | Today's budget / spent / remaining, receipts, blocked attempts |
| `guardian_pay` | Pay for one API call (x402 or MPP) through the guardian; blocked = nothing signed |

```json
{
  "mcpServers": {
    "agent-spend-guardian": {
      "command": "node",
      "args": ["src/mcp-server.js"],
      "env": {
        "DAILY_BUDGET_USDC": "0.05",
        "ALLOWLIST": "localhost:3001",
        "APPROVAL_THRESHOLD_USDC": "0.02"
      }
    }
  }
}
```

Or simply `npm run mcp`. Covered by `test/mcp-server.test.js`, including a
real stdio JSON-RPC round-trip.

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

MPP run the same day, budget raised to 0.08 to show the shared cap
(0.05 already spent over x402): three MPP charge calls settled —
[`6925e568…`](https://stellar.expert/explorer/testnet/tx/6925e5685aa3d9a9e0e70ec27570233e012a458d1ee0f5e65fe3295832e2fc8e),
[`95737793…`](https://stellar.expert/explorer/testnet/tx/9573779341b8d39cfdc7ad3af374030b67cbed6b2d72ea255508674200bb7924),
[`3935add4…`](https://stellar.expert/explorer/testnet/tx/3935add4796fc52c371bb33c57a355f20ef3d61aefb3105ad98e05af6c3fab15) —
and the fourth was blocked at the shared 0.08 cap. Seller balance after
both runs plus one regression call: 0.09 USDC, verified on Horizon.

Live deployment proof, same day: the buyer paid the public Vercel endpoints
([agent-spend-guardian.vercel.app](https://agent-spend-guardian.vercel.app))
over both protocols — x402 settle
[`40c00982…`](https://stellar.expert/explorer/testnet/tx/40c009825cd54062b374636b3a42362c122a51e8397a4b7bf58e8c4e70c1416b),
MPP settle
[`2be87a60…`](https://stellar.expert/explorer/testnet/tx/2be87a60abe25281896cecfe6bb2b913ec50bf4b065122dbaa21bd71cd2ad8eb).
Seller balance after: 0.11 USDC, verified on Horizon.

Dependency note: `@stellar/mpp@0.7.1` peers `stellar-sdk@^15.1.0` and
`mppx@^0.6.29`, so those are pinned (plus `viem@2.51.0` to satisfy mppx's
peer range and an `axios` override); x402 works on the same SDK line.

## Roadmap

- Soroban smart-account policies so the budget is enforced on-chain,
  not just by the client
- Mainnet deployment with a real paid tool behind the guardian
  (prepared: [docs/MAINNET.md](docs/MAINNET.md) + preflight check)

## Status

Built for Stellar Hacks: Full Orbit (Dec 2026). Testnet demo; not audited,
do not use these keys or this code with mainnet funds as-is.
