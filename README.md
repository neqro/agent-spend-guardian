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
against the same daily cap as spend over MPP — and that cap is enforced
**on-chain** by an OpenZeppelin smart-account spending-limit policy, so
deleting the guardian does not raise it (see
[docs/onchain-budget.md](docs/onchain-budget.md)).

This project is the missing policy layer. Before any payment is signed, a
**guardian** checks:

1. **Allowlist** — is this endpoint approved for spending?
2. **Daily budget** — does today's spending + this price stay under the cap?
   Endpoints can also carry their own tighter **per-endpoint sub-budget**
   (host- or URL-prefix-keyed), so one API can't eat the whole day.
3. **Approval threshold** — a single payment above the threshold is blocked
   unless the human explicitly approves it (`--approve`).
4. **Anomaly circuit breaker** — a price spike (over N× the median paid to
   that host), a spending-velocity burst, or a first payment to an unknown
   endpoint/payee freezes spending until a human approves. Static limits
   say "how much"; the breaker catches "this doesn't look like my agent".
5. **Receipts** — every settled payment is recorded with its Stellar tx hash.

And when the same resource is sold over **both** protocols, the guardian
routes: it probes both 402 quotes, pays via the cheapest healthy protocol
(`--protocol auto`), and fails over to the other one if the first dies
before settlement — never after settlement (double-pay) and never after a
guardian block (same shared budget either way).

Every settled payment **and every blocked attempt** lands in a
hash-chained ledger. The day's Merkle root is anchored on Stellar as a tx
memo hash, so "the agent did not spend" is provable to anyone:
`npm run ledger:verify -- --online` recomputes the chain and compares the
root with the on-chain memo.

When the budget is gone, the guardian refuses to sign. The agent stops
spending, provably.

## One-command demo (no keys, no faucet)

```bash
npm install && npm run demo
```

Runs the exact guardian policy offline: five $0.01 calls settle inside a
$0.05/day budget, the sixth is blocked before signing, MPP shares the same
cap, non-allowlisted / over-threshold payments are refused, the router
picks the cheaper protocol, a 5× price spike trips the anomaly breaker,
and the hash-chained ledger verifies with its daily Merkle root.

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

- `src/guardian.js` — policy core (budget, allowlist, anomaly breaker, receipts)
- `src/router.js` — x402/MPP route ranking, health memory, failover
- `src/ledger.js` — hash-chained receipt/blocked ledger, Merkle roots
- `scripts/anchor-ledger.js` / `scripts/verify-ledger.js` — anchor the
  daily root on Stellar (tx memo hash) and verify chain + anchors
- `src/seller.js` — paid endpoints (x402 + MPP charge) + dashboard UI
- `src/buyer.js` — agent that pays through the guardian
  (`--calls N`, `--protocol x402|mpp|auto`, `--smart` pays from the
  on-chain-capped smart account)
- `src/smart-account.js` — OZ v0.8.0 auth-digest signer for the agent rule
  (SDK 15 and SDK 17/`address_v2` auth entries)
- `src/mpp-smart.js` / `src/mpp-smart-server.js` — MPP pull credential for
  C-address payers (stock `@stellar/mpp` only accepts G-addresses)
- `scripts/deploy-smart-account.js` / `fund-smart-wallet.js` /
  `smart-status.js` / `bypass-check.js` — deploy, fund, read policy state,
  and the no-guardian bypass check
- `scripts/facilitator.js` — self-hosted x402 facilitator (public ones
  reject smart-account payers; see docs/onchain-budget.md)
- `contracts/agent-account/` — smart-account contract source
  (OZ stellar-contracts v0.8.0 example + agent-wallet constructor)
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
npm run buyer -- --protocol auto --calls 4  # router picks cheapest healthy protocol
npm run ledger:anchor                       # anchor today's Merkle root on testnet
npm run ledger:verify -- --online           # verify chain + on-chain memo
npm test                  # guardian unit tests

# On-chain budget (smart account): deploy + fund + bypass check
npm run smart:deploy      # needs the three wasms; see docs/onchain-budget.md
npm run smart:fund
npm run smart:status      # policy state read back from chain
npm run smart:bypass -- --amount 0.06   # over cap: rejected on-chain, no guardian
npm run facilitator                     # self-hosted facilitator on :4021
FACILITATOR_URL=http://localhost:4021 npm start
npm run buyer -- --smart --calls 1                  # x402 from the smart account
npm run buyer -- --smart --protocol mpp --calls 1   # MPP, same chain cap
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
# Anomaly circuit breaker (opt-in):
ANOMALY_PRICE_SPIKE_FACTOR=3 ANOMALY_VELOCITY_MAX_USDC=0.03 \
QUARANTINE_NEW_ENDPOINTS=1 QUARANTINE_NEW_PAYEES=1 \
  npm run buyer -- --protocol auto --calls 4
```

## MCP tools — how agents actually call this

The guardian is also an [MCP](https://modelcontextprotocol.io) server
(stdio, JSON-RPC). The agent gets tools, not keys: `BUYER_SECRET` stays in
the server process env and is never returned by any tool.

| Tool | What it does |
| --- | --- |
| `guardian_check` | Ask the policy before paying: allowlist, daily + per-endpoint budget, approval threshold, anomaly breaker |
| `guardian_summary` | Today's budget / spent / remaining, receipts, blocked attempts, freeze + ledger state |
| `guardian_verify_ledger` | Verify the hash-chained ledger: chain, daily Merkle roots, anchors |
| `guardian_pay` | Pay for one API call (x402, MPP or `auto`-routed) through the guardian; blocked = nothing signed |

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

Guardian 2.0 proof (2026-12-16): the auto router probed both twins
(x402 0.01 | MPP 0.01 USDC), chose MPP, and the guardian blocked the call
before signing (budget deliberately set to 0.001 for the run). That
blocked attempt is ledger entry #0; its daily Merkle root
`495d990d…` is anchored on testnet in tx
[`89527176…`](https://stellar.expert/explorer/testnet/tx/89527176d727a14f3ea04f5bb051a0348f0aaef991950a86ab5d2b0315bb50a5)
(memo hash = root, verified online against Horizon). Blocked spending,
provable on-chain — not just settled spending.

On-chain budget proof (2026-12-17): agent smart account
`CDYESJN5OBMTAQTDEQ4KU3BDFHUYCDPHXBGCE6SHRYOVGRYGBASSGELY` with an
OpenZeppelin `spending_limit` policy of 0.05 USDC / 17,280 ledgers on the
agent rule (owner rule unrestricted). Client budget deliberately set to
1 USDC so the chain was binding: raw agent key direct transfer of 0.06
(no guardian) was **rejected on-chain** (`Error(Auth, InvalidAction)`);
0.01 direct settled
([`fb00676b…`](https://stellar.expert/explorer/testnet/tx/fb00676bbc4dc65d28eca961d938b708999a391d9884adf50223adf982e7d152));
x402 from the smart account settled
([`ef539a50…`](https://stellar.expert/explorer/testnet/tx/ef539a500bbea2a71d8382b9500923aa31eb0806e028b85f5354fc0ea0aa0987));
MPP from the same account settled
([`9c7ce175…`](https://stellar.expert/explorer/testnet/tx/9c7ce1759848aa0bf7584a0484692e93a68d7f2c298aa57ae2164cda734808f6));
a 0.03 bypass attempt (would total 0.06) was rejected on-chain; 0.01 more
settled
([`45de0cbd…`](https://stellar.expert/explorer/testnet/tx/45de0cbda0457dc1dec9b57deb6ee99cb28ffeb2125ed9129e9ac3e3bee0c3cb)).
Policy state read back from chain: limit 500000, spent 400000, four
100000-unit entries — one shared budget across direct, x402 and MPP.
Reproduce with `npm run smart:bypass`; full write-up, contract IDs and
upstream limitations (public facilitator and stock MPP server both reject
C-address payers today) in [docs/onchain-budget.md](docs/onchain-budget.md).

Dependency note: `@stellar/mpp@0.7.1` peers `stellar-sdk@^15.1.0` and
`mppx@^0.6.29`, so those are pinned (plus `viem@2.51.0` to satisfy mppx's
peer range and an `axios` override); x402 works on the same SDK line.

## Roadmap

- Per-endpoint sub-budgets enforced on-chain (today: one chain cap +
  client-side sub-budgets), and upstream fixes so public facilitators /
  stock MPP servers accept smart-account payers
- Mainnet deployment with a real paid tool behind the guardian
  (prepared: [docs/MAINNET.md](docs/MAINNET.md) + preflight check)

## Status

Built for Stellar Hacks: Full Orbit (Dec 2026). Testnet demo; not audited,
do not use these keys or this code with mainnet funds as-is.
