# Cordon — Autonomous Purchasing Control Plane (`future/autonomous-purchasing-plane`)

> **Give AI agents purchasing power. Not control of your money.**

This branch extends the judged release (`93b332f`, left untouched on `master` and `competition/cordon-upgrade`) from a single-agent spending guard into a **continuous, multi-role purchasing mission** with real providers, real delivery and one shared execution state.

**OpenZeppelin gives an agent a restricted signing identity inside a programmable smart account. Cordon gives an agent pre-authorized transaction envelopes without giving it a signing identity.**

---

## What is new

### 1. Multi-provider catalog (`src/catalog.ts`)
Three real providers with **distinct Ed25519 delivery-signing identities** and **distinct Stellar receiving accounts**:

| `offerId` | Real upstream | Attribution |
| --- | --- | --- |
| `xlm-usd-market-snapshot` | CoinGecko `/api/v3/simple/price` | CoinGecko public API (no API key) |
| `stellar-ledger-pulse` | Horizon `/ledgers?order=desc&limit=1` | Stellar Horizon public testnet API |
| `stellar-fee-stats` | Horizon `/fee_stats` | Stellar Horizon public testnet API |

Every offer is `20000` stroops (`0.002 XLM` testnet). `PROVIDER_SIGNING_SECRET` remains the primary identity; the other two derive via `sha256Hex("cordon:catalog-provider:v1:" + baseSecret + ":" + providerId)`. Providers verify the on-chain settlement against the mandate before delivering a canonical, signed payload receipt.

### 2. Specialised agent fleet (`src/fleet.ts`)
| Role | Runtime | Power |
| --- | --- | --- |
| **Scout** | Local Ollama tool-calling | Read-only catalog discovery and exact `offerId` selection; cannot spend |
| **Buyer** | Local Ollama tool-calling | Binds the Scout's offer to one exact pre-signed mandate slot; host resolves all payment fields |
| **Auditor** | Deterministic (no LLM) | Verifies settlement receipt, provider payment check, signed delivery receipt, payload digest and settlement→delivery linkage |

All LLM roles fail closed with `AGENT_PROVIDER_UNAVAILABLE`, `AGENT_TIMEOUT` or `AGENT_INVALID_OUTPUT`. There are no paid inference calls, no API subscriptions and no fabricated AI outputs. `llama3.2:latest` is installed locally for demo use; the hosted Vercel deployment has no local Ollama and therefore fails closed.

### 3. Shared mission state + continuous scenario (`src/mission.ts`, `src/store.ts`)
One persisted `MissionRecord` (`goal`, selected offer, role traces, mandate, settlement, delivery, audit, overrun rejection, revocation/replay) carries the entire workflow:

1. Need → **Scout** discovers and proposes one exact catalog offer.
2. **Owner** signs a bounded 2-slot mandate (fixed destination, fixed amount, expiry, sequence fence).
3. **Buyer** proposes one exact slot; host submits the pre-signed envelope through the *same* execution engine as `/api/mandates/:id/execute` (`src/execution.ts`); provider verifies settlement and delivers signed real data; **Auditor** independently checks 6 invariants.
4. An over-mandate attempt (`40000` stroops against a `20000` stroop slot) is rejected with `AMOUNT_EXCEEDS_SLOT` before any ledger submission.
5. One on-chain `BumpSequence` revokes the unused slot; Horizon replay of the unused pre-signed envelope is denied with `tx_bad_seq`.

Sequence numbers belong to transaction source accounts; one source account submits one transaction per ledger; operations can have different source accounts; sequence ordering, all-or-nothing revocation, shared revocation window.

MemoHash commits to a 32-byte hash and does not independently prove payment obeyed the mandate; verifier checks receipt signature vs known signing identity, MemoHash match, actual settlement, asset/destination/amount vs mandate, on-chain revocation state; receipt signer disclosed as Cordon service auditor key.

### 4. Route and UI
- `/mission` page (`src/web/mission.html`, `src/web/mission.js`): goal input, step-by-step or full-run controls, shared mission record, delivered payload, audit checks, Scout/Buyer tool-call traces, session history. New `05 Autonomous fleet` tab across all pages.
- New routes: `GET /api/missions`, `GET /api/mission/:id`, `POST /api/mission/run`, `POST /api/mission/start`, `POST /api/mission/:id/authorize`, `/purchase`, `/overrun`, `/revoke`.
- `/api/meta` exposes the 3 distinct catalog provider identities, 4 new feature flags and the new tagline.

---

## Verified live testnet proof

`evidence/testnet/mission-proof.json` records a complete browser-driven run on Stellar testnet (local Ollama `llama3.2:latest`, digest `a80c4f17acd55265feec403c7aef86be0c25983ab279d83f3bcd3abbcb5b8b72`, real CoinGecko upstream):

- Mission `24a284b2-332a-4228-afff-81c67271cf23`, offer `xlm-usd-market-snapshot`, **status `REVOKED`**, 0 errors.
- Settlement: `bfa426805a83ef1b09f6f2353a58e37c906eb7bc573125959e481ff7d8b48ed6` on ledger `6555956`, slot `1`.
- Delivered real payload: `{"source":"CoinGecko","asset":"XLM","currency":"USD","priceUsd":0.107541,"change24hPct":-1.2769508846331676,"observedAt":"2027-01-01T11:37:25.831Z"}`, digest `9ed7d05f1edd082ad261e34f9f0e068787703f9a721985169a36cabc505f051a`.
- Independent audit: **6/6 checks passed** (`independentSettlementVerification`, `offerAndMandateExactMatch`, `providerVerifiedSettlement`, `providerDeliverySignature`, `deliverySettlementLinkage`, `realResourcePayload`).
- Overrun: `AMOUNT_EXCEEDS_SLOT` (`Requested 40000 stroops, slot allows 20000`, HTTP 400).
- Revocation: `4d60b39d1c7367af15dfaf1316d29798ff8caee7e04f5a61e8b9ddfb06c817d0` on ledger `6555958`, bump target `28157595139178498`; directly replaying the unused pre-signed envelope (`03347e5998493202d204fd2d223cd5d7f70fc71a855f170cf04d1e52048348a0`) against Horizon returned `tx_bad_seq`.

Test suite: **107 unit/integration tests** across 7 files + **9 Playwright E2E** tests passing, `npx tsc --noEmit` and `npm run build` clean. Browser `/mission` full run had zero console/page errors.

---

## Running locally

```bash
ollama serve                 # local llama3.2:latest only; no paid inference
CORDON_MODE=stellar-testnet CORDON_DATA_KEY=<operator-64-hex-seed> \
  NODE_OPTIONS="--require /path/to/horizon-dns.cjs" npx tsx src/server.ts
# open http://127.0.0.1:8787/mission
```

Hosted Vercel production remains on the judged `93b332f` release; this branch is not deployed to production.
