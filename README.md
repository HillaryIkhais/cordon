# Cordon

[![License: MIT](https://img.shields.io/badge/license-MIT-black)](./LICENSE) [![Tests](https://img.shields.io/badge/tests-120%2B%20passing-brightgreen)](#tests) [![Network](https://img.shields.io/badge/network-Stellar%20testnet-yellow)](#real-testnet-proof) [![Runtime](https://img.shields.io/badge/runtime-TypeScript%20%2B%20Node%2024%2B-1f2937)](#how-to-run)

### Sequence-fenced spending mandates for autonomous agents on Stellar.

**An agent receives signed transaction envelopes. Never a key. One `BumpSequence` transaction kills every unspent authorization on-chain.**

> **Hard invariant:** An agent can spend only through a finite set of pre-signed Stellar transaction envelopes from a dedicated channel account; authority is enforced by Stellar consensus (sequence numbers + time bounds + signatures), never by a server, a gateway flag, or an LLM. Every claim of compliance is independently checkable from the public ledger plus a canonical receipt.

[![Cordon: sequence-fenced mandates](/docs/banner.svg)](#the-problem)

---

## The problem

Autonomous agents that pay for APIs on Stellar (x402, MPP, or direct payments) need spending authority. Today that means either:

1. Handing the agent a classic account's secret key — **unlimited, permanent authority** over the entire balance, with revocation requiring key rotation; or
2. Deploying and auditing a programmable Soroban smart account per user — powerful, but a significant infrastructure step (OpenZeppelin's [Agent Wallet](https://docs.openzeppelin.com/stellar-contracts/accounts/agent-wallet) does this well).

There is a third option that works with **existing Stellar accounts, no smart-contract deployment, and no agent-held private key**: sequence-fenced mandates.

Stellar assigns every account a monotonically increasing sequence number. If an owner pre-signs a finite window of capped payments `S+1 … S+N` from a dedicated **channel account**, then submits a single `BumpSequence(bumpTo = S+N)` operation, **every unspent envelope becomes permanently invalid on-chain** (`tx_bad_seq`). Add `timeBounds.maxTime` to each envelope and expiry is also enforced by consensus. No server flag decides whether an agent is still authorized — the ledger does.

### Cordon vs. smart-account approaches

| Smart-account approach (e.g. OpenZeppelin Agent Wallet) | Cordon |
| --- | --- |
| Deploy/use a programmable Soroban contract account | Works with existing classic Stellar accounts |
| Agent signs within installed policies | Agent receives already-signed XDR envelopes |
| Policy executes during `__check_auth` | Stellar sequence rules + time bounds enforce the window |
| Flexible, stateful policy rules | Fixed, bounded set of pre-authorized payments |
| Requires smart-account infrastructure | No contract deployment; instant revocation in 1 tx |

Cordon trades policy flexibility for a **much narrower, auditable authorization capability**: exactly N signed payments, each with a fixed destination and amount, expiring on-chain, revocable atomically across an entire mandate tree.

---

## The closed loop

**`ISSUE → EXECUTE → ATTACK → BumpSequence REVOKE → RECONCILE & VERIFY`**

1. **Issue** — the owner creates a dedicated channel account C and pre-signs N payment envelopes: `tx.source = C`, `seq = S+i`, `timeBounds.maxTime = expiry`, `MemoHash(commitment_i)`, `Operation.payment({ source: payer, destination, amount })`, signed by both C and the payer. The owner signs a canonical `Mandate` with an Ed25519 owner key.
2. **Capability** — the agent receives ONLY `{ mandate, envelopes, mode }`. **Zero private keys.** It can submit an envelope as-is; it cannot change recipient, amount, asset, expiry, or mint new authority (any mutation invalidates the signatures).
3. **Execute** — a deterministic policy engine checks 11 ordered conditions and releases one exact signed XDR envelope to the Horizon adapter. A canonical receipt is produced and signed by an independent auditor key.
4. **Attack** — the live Security Lab runs 13 adversarial attacks against the real policy engine, receipts, verifier and ledger — no simulated answers.
5. **Revoke** — one transaction containing `BumpSequence` operations for the parent channel **and all child channels** fences the entire mandate tree atomically. Settlement of already-confirmed payments is immutable; unspent envelopes die instantly.
6. **Reconcile & verify** — every slot is classified `SETTLED | FENCED | EXPIRED | PENDING | ANOMALY` from Horizon. `npm run verify -- <receipt.json>` reconstructs the commitment hash and independently checks the ledger payment, memo, sequence, time bounds, mandate signature and receipt signature. **There is no ambiguous "unknown payment outcome" state.**

---

## Verify it yourself in 30 seconds

```bash
npm install
npm test                                     # 120+ deterministic tests
npm run proof                                # live Stellar testnet issue → pay → revoke → reconcile
npm run verify -- evidence/testnet/parent-receipt.json
```

Live app: **Deploy via `npm start` → `http://127.0.0.1:8787`** · Demo video: [`demo/cordon-demo-narrated.mp4`](./demo/cordon-demo-narrated.mp4) · Judge guide: [`JUDGES.md`](./JUDGES.md) · Reproduction: [`REPRODUCE.md`](./REPRODUCE.md)

---

## Architecture

```
                 OWNER (holds channel + payer keys, owner signing seed)
                   │  issueMandate() → N signed XDR envelopes
                   ▼
        ┌──────────────────────────┐         BumpSequence(bumpTo=S+N)
        │  Channel account C       │◄─────── one tx fences parent + children
        │  seq S+1 ... S+N         │
        │  fee + sequence source   │
        └────────────┬─────────────┘
                     │ signed envelopes only (NO KEYS)
                     ▼
   ┌─────────────────────────────────────┐
   │  AI Planner (Ollama qwen3:4b)       │  ← OUTSIDE the security boundary
   │  Zod-validated structured output    │    proposes which slot / resource
   └──────────────────┬──────────────────┘
                      ▼
   ┌─────────────────────────────────────┐
   │  Cordon Policy Engine (pure)        │  11 ordered checks, first failure wins
   │  → releases exact pre-signed XDR    │  never constructs a new transaction
   └──────────────────┬──────────────────┘
                      ▼
        Horizon (Stellar testnet)  ──►  canonical signed receipt
                      │
                      ▼
   ┌─────────────────────────────────────┐
   │  Independent Verifier + Reconciler  │  hashes + Horizon facts, no trust in
   │  SETTLED / FENCED / EXPIRED / ...   │  the agent, gateway, or receipt prose
   └─────────────────────────────────────┘
```

**Dedicated channel account.** The owner's ordinary wallet never supplies the mandate's sequence numbers, so unrelated activity cannot collide with or invalidate a mandate. Multiple mandates get independent channels; a parent and its attenuated children can be revoked in a single multi-operation `BumpSequence` transaction.

**Where the security lives.** In Stellar consensus: Ed25519 signatures over immutable transaction fields, monotonic single-use sequence numbers, `BumpSequence` fencing, and `timeBounds.maxTime` expiry. Cordon's server is a convenience layer, not a trust anchor.

---

## Real testnet proof

_Populated by `npm run proof` against `https://horizon-testnet.stellar.org` — see [`evidence/testnet/proof.json`](./evidence/testnet/proof.json)._

| Step | Verification |
| --- | --- |
| Parent mandate issued | channel `G…`, policy hash `…`, N slots |
| Authorized settlement #1 | tx hash `…`, ledger `…`, `successful: true` |
| Authorized settlement #2 | tx hash `…`, ledger `…`, `successful: true` |
| Atomic cascade revocation (`BumpSequence`) | tx hash `…`, ledger `…` |
| Unspent envelope replay after revoke | `tx_bad_seq` from Horizon |
| Receipts independently verified | 2/2 against live ledger |
| Adversarial attacks blocked | 13/13 |
| Reconciliation | 2 SETTLED, 1 FENCED |

---

## SDK

```ts
import { issueMandate, toAgentCapability, parseEnvelope } from './src/mandate.js';
import { evaluateRequest } from './src/policy.js';
import { StellarTestnetAdapter } from './src/ledger.js';
import { buildReceipt } from './src/receipts.js';
import { verifyReceipt } from './src/verifier.js';

const ledger = new StellarTestnetAdapter();

// Owner side (holds keys):
const bundle = await issueMandate(request, { channelSecret, payerSecret, ownerSecret }, ledger);
const capability = toAgentCapability(bundle); // signed XDR envelopes only, NO KEYS

// Agent side (keyless):
const decision = evaluateRequest({
  capability, slot: 1, now: Date.now(), channelSequence: await ledger.loadAccountSequence(capability.mandate.channel),
});
if (decision.ok) {
  const { hash, ledger: ledgerSeq } = await ledger.submitEnvelope(decision.envelopeXdr);
  const receipt = buildReceipt({ mandate: capability.mandate, slot: 1, txHash: hash, ledger: ledgerSeq, resource });
  const result = await verifyReceipt(receipt, capability.mandate, ledger);
}
```

The policy engine never constructs or signs a transaction. `parseEnvelope()` verifies both channel and payer signatures on the XDR and checks the `MemoHash` commitment against the signed mandate.

---

## API

| Route | Purpose |
| --- | --- |
| `GET /api/health` | Mode (`stellar-testnet` / `fixture`), Horizon URL, store counts |
| `GET /api/meta` | Auditor public key, ordered policy checks, honest mode note |
| `GET /api/mandates` | Issued mandates + live reconciliation states |
| `POST /api/mandates` | Issue a mandate (one-click friendbot funding available) → keyless capability |
| `GET /api/mandates/:id` | Mandate, reconciliation, receipts, revocations |
| `POST /api/mandates/:id/execute` | Policy check → submit exact signed envelope → signed receipt + verification |
| `POST /api/mandates/:id/revoke` | Atomic `BumpSequence` cascade across parent + children |
| `POST /api/mandates/:id/attack` | Run 13 real adversarial attacks |
| `POST /api/verify` | Independently verify a canonical receipt against Horizon |
| `GET /api/receipts` | All signed receipts |

---

## How to run

**Prerequisites:** Node 20+ (Node 24 recommended). No secrets, API keys or Stellar CLI required — all testnet accounts are created and funded via Friendbot on demand.

```bash
npm install
npm start                 # http://127.0.0.1:8787  (Stellar testnet via Horizon)
```

Open `http://127.0.0.1:8787` → **Issue Mandate** → **Execute** → **Security Lab** → **Revoke** → **Verify**.

Optional environment variables (no secrets required):

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `8787` | HTTP port |
| `CORDON_HORIZON` | `https://horizon-testnet.stellar.org` | Horizon endpoint |
| `CORDON_MODE` | `stellar-testnet` | `stellar-testnet` or `fixture` (labelled in every response) |
| `CORDON_AUDITOR_SECRET` | disclosed demo hex seed | Ed25519 receipt auditor seed |
| `CORDON_DATA_DIR` | `./data` | Local mandate/receipt store |
| `OLLAMA_URL` / `OLLAMA_MODEL` | `http://127.0.0.1:11434` / `qwen3:4b` | Optional real LLM planner |

To run offline with zero network: `CORDON_MODE=fixture npm start`.

### Tests

```bash
npm run typecheck
npm test            # Vitest — protocol, issuance, policy, verifier, reconciliation, attacks, planner
npm run proof       # Live Stellar testnet end-to-end proof, writes evidence/testnet/proof.json
```

---

## What is real vs simplified — honesty table

| Capability | Status |
| --- | --- |
| Sequence-fenced pre-signed mandates on Stellar testnet | **Real.** Signed XDR envelopes from a dedicated channel account; settled tx hashes on Horizon. |
| On-chain `BumpSequence` revocation + atomic cascade | **Real.** One transaction fences parent + child channels; replay returns `tx_bad_seq`. |
| On-chain `timeBounds.maxTime` expiry | **Real.** Enforced by Stellar consensus, not by a server flag. |
| 11-step deterministic policy engine | **Real.** Pure code, ordered first-failure, stable error codes, never mints authority. |
| Canonical signed receipts + independent verifier | **Real.** Reconstructs commitment & receipt hashes; checks live Horizon tx facts and both signatures. |
| Definitive reconciliation (`SETTLED/FENCED/EXPIRED/PENDING/ANOMALY`) | **Real.** Enumerates every slot in the sequence window from Horizon. |
| Real Ollama `qwen3:4b` planner (structured JSON) | **Real.** Planner is outside the security boundary; invalid output becomes `refuse`, never repaired authority. |
| Security Lab (13 live attacks) | **Real.** Executes against the actual engine, receipts, verifier and ledger. |
| Owner / channel key custody | **Simplified.** Disclosed testnet-only demo keys or browser/server-generated ephemeral keys; no HSM, passkey or multisig owner policy. |
| Paid API / x402 resource delivery | **Simplified.** `resource` digest is recorded in the canonical receipt; the demo does not call a third-party metered API. |
| Mainnet deployment | **Not built.** Testnet only; testnet XLM has no monetary value. |

Full threat model: [`THREAT_MODEL.md`](./THREAT_MODEL.md).

---

## License

MIT — see [`LICENSE`](./LICENSE).
