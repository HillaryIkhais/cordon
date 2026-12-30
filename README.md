# Cordon

[![License: MIT](https://img.shields.io/badge/license-MIT-black)](./LICENSE) [![Tests](https://img.shields.io/badge/tests-93%20unit%20%2B%208%20E2E-brightgreen)](#tests) [![Security](https://img.shields.io/badge/AI%20agent%20spending%20authority-1f2937)](#the-problem) [![Runtime](https://img.shields.io/badge/runtime-TypeScript%20%2B%20Node%2024%2B-1f2937)](#how-to-run)

### Give agents spending authority — without giving them signing authority.

Autonomous agents now pay for APIs, data and compute. The usual shortcut — handing the agent a wallet key — turns a single prompt injection, poisoned tool result, or leaked credential into full-balance loss, with no way to revoke one spending decision.

Cordon replaces that key with a **finite set of pre-authorized payment envelopes**. The owner signs the envelopes up front; the agent receives only `{ mandate, envelopes, mode }` and **zero private keys**. A deterministic policy engine gates every execution, an independent verifier checks every receipt, and one revocation transaction invalidates all unspent authority. The model proposes; it never signs, never widens a budget, and is never a trust anchor.

Cordon combines sequence-fenced pre-authorization, keyless agent execution, on-chain revocation and independent payment reconciliation in one implementation.

> **Hard invariant:** An agent can spend only through a finite set of pre-signed transaction envelopes from a dedicated channel account; authority is enforced by ledger consensus (sequence numbers + time bounds + signatures), never by a server, a gateway flag, or an LLM. Every claim of compliance is independently checkable from the public ledger plus a canonical receipt.

[![Cordon: sequence-fenced mandates](/docs/banner.svg)](#the-problem)

---

## The problem: agent credentials are a blast-radius problem

An AI agent that pays for metered resources needs spend authority. Today there are two familiar answers, and both miss the middle ground:

1. **Give the agent a wallet key.** Simple, and catastrophic: unlimited, permanent authority over the whole balance. Revocation means rotating the key and re-funding; a prompt-injected agent can drain everything before a human notices.
2. **Give the agent a restricted signing identity in a programmable smart account.** Powerful and stateful, but it requires deploying and auditing a contract per user, and the agent still holds a signing identity. OpenZeppelin's [Agent Wallet](https://docs.openzeppelin.com/stellar-contracts/accounts/agent-wallet) does this well on Stellar.

There is a third option that needs **no smart-contract deployment and no agent-held private key**: bounded, pre-authorized transaction envelopes.

**OpenZeppelin gives an agent a restricted signing identity inside a programmable smart account. Cordon gives an agent pre-authorized transaction envelopes without giving it a signing identity.**

The agent cannot sign anything; it can only submit envelopes the owner already signed. Any change to destination, amount, asset, expiry, or memo invalidates the signatures.

| | OpenZeppelin Agent Wallet | Cordon |
| --- | --- | --- |
| Agent credential | Restricted signing identity inside a smart account | **No signing identity** — pre-signed envelopes only |
| Where policy runs | `__check_auth` on the smart account | Deterministic off-ledger gate + ledger sequence rules and time bounds |
| Policy style | Flexible, stateful rules (per-period limits, token scopes) | Fixed, bounded set of pre-authorized payments |
| Setup | Deploy a Soroban smart account per user | Existing classic accounts; no contract deployment |
| Revocation | Smart-account state change | One `BumpSequence` tx invalidates all unspent envelopes instantly |

Cordon trades policy flexibility for a **demonstrable authorization capability**: exactly N signed payments, each with a fixed destination and amount, expiring on-chain, revocable atomically across an entire mandate tree — with zero agent-held signing material. If you need flexible, stateful policy rules, use a smart account such as OpenZeppelin's Agent Wallet instead.

---

## The closed loop

**`ISSUE → PROPOSE → POLICY GATE → EXECUTE → ATTACK → REVOKE → RECONCILE & VERIFY`**

1. **Issue** — the owner creates a dedicated channel account C and pre-signs N payment envelopes: `tx.source = C`, `seq = S+i`, `timeBounds.maxTime = expiry`, `MemoHash(commitment_i)`, `Operation.payment({ source: payer, destination, amount })`, signed by both C and the payer. The owner signs a canonical `Mandate` with an Ed25519 owner key.
2. **Capability** — the agent receives ONLY `{ mandate, envelopes, mode }`. **Zero private keys.** It can submit an envelope as-is; it cannot change recipient, amount, asset, expiry, or mint new authority (any mutation invalidates the signatures).
3. **Propose (AI, outside the boundary)** — a local Ollama model (`llama3.2:latest`, demo-only) may propose an offer and a slot through native two-phase tool calls. It chooses from disclosed offers; the host resolves every payment field from the signed mandate and the provider quote. No usable provider → `AGENT_PROVIDER_UNAVAILABLE`, never a simulated purchase.
4. **Policy gate + execute** — an 11-step deterministic engine checks ordered conditions and releases one exact signed XDR envelope to the ledger adapter. It never constructs or signs a transaction. A canonical receipt is signed by a disclosed Cordon service auditor key.
5. **Attack** — the live Security Lab runs 13 named adversarial attacks against the real policy engine, receipts, verifier and ledger — 12 executed and blocked, 1 honestly skipped (on-chain replay verified separately as `tx_bad_seq`) — no simulated answers.
6. **Revoke** — one transaction containing `BumpSequence` operations for the parent channel **and all child channels** fences the entire mandate tree atomically. Settlement of already-confirmed payments is immutable; unspent envelopes die instantly.
7. **Reconcile & verify** — every slot is classified `SETTLED | FENCED | EXPIRED | PENDING | ANOMALY` from Horizon. `npm run verify -- <receipt.json> --mandate <mandate.json> --auditor-key <hex> --owner-key <hex>` independently checks: (1) the receipt signature is valid against the pinned auditor signing identity; (2) the receipt commitment hash matches the transaction's MemoHash; (3) the transaction actually settled on Stellar (`successful: true`); (4) the payment's asset, destination and amount satisfy the original mandate commitment; and (5) revocation state is confirmed on-chain via the channel sequence number. `MemoHash commits to a 32-byte hash and does not independently prove payment obeyed the mandate`; the verifier checks receipt signature vs known signing identity, MemoHash match, actual settlement, asset/destination/amount vs mandate, and on-chain revocation state — the full verification chain above is required. The receipt signer is disclosed as Cordon's service auditor key (testnet public key in `PROOF_INDEX.md` / `proof.json`). This is a service-side attestation, not an owner-signed proof — owners who need non-repudiation should add their own countersignature.

---

## Verify it yourself in 30 seconds

```bash
npm install
npm test                                     # 93 deterministic unit tests (+ 8 browser E2E)
npm run proof                                # live testnet issue → pay → revoke → reconcile
npm run verify -- evidence/testnet/parent-receipt-1.json \
  --mandate evidence/testnet/parent-mandate.json \
  --auditor-key <64-hex-auditor-seed> --owner-key <64-hex-owner-seed>
```

Run locally: `npm start` → `http://127.0.0.1:8787` (Stellar testnet via Horizon, no secrets required). Public judging deployment: `https://cordon-nine.vercel.app` (live UI + Horizon proof; local Ollama is required for live agent execution, otherwise the app fails closed with `AGENT_PROVIDER_UNAVAILABLE` rather than simulating AI). See `vercel.json` and `REPRODUCE.md`. Testnet only; testnet XLM has no monetary value.

Demo videos (genuine footage from a single live testnet session): [`demo/cordon-demo-technical.mp4`](./demo/cordon-demo-technical.mp4) (Zyrelyx walkthrough) and [`demo/cordon-demo-stellar.mp4`](./demo/cordon-demo-stellar.mp4) (Stellar-focused cut). Judge guide: [`JUDGES.md`](./JUDGES.md) · Reproduction: [`REPRODUCE.md`](./REPRODUCE.md) · Live proof index: [`PROOF_INDEX.md`](./PROOF_INDEX.md).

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
    │  AI Planner (Ollama llama3.2:latest)  │  ← OUTSIDE the security boundary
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

**Where the security lives.** In ledger consensus: Ed25519 signatures over immutable transaction fields, monotonic single-use sequence numbers, `BumpSequence` fencing, and `timeBounds.maxTime` expiry. The policy engine prevents bad proposals from reaching the ledger; the ledger guarantees the envelope cannot be altered or replayed. Cordon's server and the LLM are convenience layers, not trust anchors.

### Ledger substrate and honest limitations

Cordon's current implementation settles on Stellar testnet. `Sequence numbers belong to transaction source accounts; one source account submits one transaction per ledger; operations can have different source accounts` (in Cordon, `tx.source = channel`, `payment.source = payer`). This creates three constraints:

1. **Sequence ordering.** Transactions using one channel account must be submitted in strictly increasing sequence order. Concurrent submissions to the same channel fail with `tx_bad_seq` — the server's per-channel lock serializes submissions and a sequence race is classified as `CHANNEL_FENCED`.
2. **All-or-nothing revocation.** `BumpSequence(bumpTo = S+N)` invalidates every outstanding authorization at or below sequence `S+N`, not just a selectively chosen payment. You cannot revoke slot 3 while keeping slot 2 alive on the same channel — once the window moves, all earlier unspent envelopes are dead.
3. **Shared revocation window.** Cascade revocation across parent and child mandates works when they share the relevant sequence account and revocation window. A child mandate on a different channel is revoked independently.

This is the trade-off behind Cordon's simplicity: bounded, auditable authorization in exchange for a fixed, sequence-ordered payment window.

---

## Real testnet proof

_Populated by `npm run proof` against `https://horizon-testnet.stellar.org` — see [`evidence/testnet/proof.json`](./evidence/testnet/proof.json)._

Generated `2026-12-30T00:53:10.069Z`, artifact SHA-256 `2ed5e6bc083676511683004cd5b8f2c39a05ed69979d6e35bb597fa702a3ec93` (see [`PROOF_INDEX.md`](./PROOF_INDEX.md) for every hash and identity):

| Step | Verification |
| --- | --- |
| Parent mandate issued | channel `GAKMIKJ5MY54LY5AD74HKWPCACTQIJ63VBW2EWE6MGWHL4VYHZZG6YRO`, policy hash `c95d2c0a2dcebfcf1b5ed1cefb82be4408b7fddd0f1e71cb8e3eeb434d1cf6a0`, 3 slots |
| Child delegation attenuated | `validateDelegation` + `verifyAncestorsAtExecution` both returned `ok: true` on live channels |
| Authorized settlement #1 | `2503035d03ed38ca25c499fc71768bdf2aaa8781a8f9103593f407bcf6af151f`, ledger `6513667`, `successful: true` |
| Authorized settlement #2 | `13db3e883b1a38b34d32c6045132a1972ea69ebfee30956322091db9f3443602`, ledger `6513668`, `successful: true` |
| Atomic cascade revocation (`BumpSequence`) | `53bcfb8a1f694a30f641f52ea79bbd84a01d89ddaef77293554c14e9d4a4557c`, ledger `6513670` |
| Unspent envelope replay after revoke | `7acc9eb1fc38c39127f8ae34922ae0aae00994bfcea9ccabc184c9ccdb2d5020` → `tx_bad_seq` from Horizon |
| Receipts independently verified | 3/3 against live ledger (parent ×2, child ×1) |
| Adversarial attacks blocked | 12 executed, 12 blocked; 1 honestly skipped (on-chain replay verified separately as `tx_bad_seq`) |
| Reconciliation | Parent: 2 SETTLED, 1 FENCED; child: 1 SETTLED (`b182549ddc93fc1e52c49fc6de2e06bd05572370a74f3851a02b6c3545e9584e`, ledger `6513669`) |

Separate live autonomous-agent E2E (`evidence/live/e2e-report.json`, `2026-12-29T11:04:26.867Z`): `llama3.2:latest` native tool calls selected offer/slot, host settled `f41f6ba388062dcd60b8f9b06a6c6f85f69d61b2fe4a1b6ec7b5a74e67b75712` (ledger `6503716`), 17 verification checks passed, live CoinGecko XLM/USD `0.109142` delivered with digest `5aab22100de936b5a24f93b5b272969db01676d7e5efb77c8be4ebb47f61806b`, revocation `a954a34d35fb911f6a12e9be453502783b0457e1bbca58da396352596dce1837` (ledger `6503718`).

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
  capability, slot: 1, nowSeconds: Math.floor(Date.now() / 1000), channelSequence: await ledger.loadAccountSequence(capability.mandate.channel),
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

Open `http://127.0.0.1:8787` → **Issue Mandate** → **Run autonomous agent** → **Security Lab** → **Revoke** → **Verify**.

Optional environment variables (no secrets required):

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `8787` | HTTP port |
| `CORDON_HORIZON` | `https://horizon-testnet.stellar.org` | Horizon endpoint |
| `CORDON_MODE` | `stellar-testnet` | `stellar-testnet` or `fixture` (labelled in every response) |
| `CORDON_AUDITOR_SECRET` | ephemeral if unset | Ed25519 receipt auditor seed (set explicitly for reproducible proof runs) |
| `CORDON_DATA_DIR` | `./data` | Local mandate/receipt store |
| `OLLAMA_URL` / `OLLAMA_MODEL` | `http://127.0.0.1:11434` / `llama3.2:latest` | Optional local LLM planner (never a spending authority) |

To run offline with zero network: `CORDON_MODE=fixture npm start`.

### Tests

```bash
npm run typecheck
npm test            # Vitest — protocol, issuance, policy, verifier, reconciliation, attacks, planner
npm run proof       # Live testnet end-to-end proof, writes evidence/testnet/proof.json
```

---

## What is real vs simplified — honesty table

| Capability | Status |
| --- | --- |
| Sequence-fenced pre-signed mandates on Stellar testnet | **Real.** Signed XDR envelopes from a dedicated channel account; settled tx hashes on Horizon. |
| On-chain `BumpSequence` revocation + atomic cascade | **Real.** One transaction fences parent + child channels on the same channel; replay returns `tx_bad_seq`. |
| On-chain `timeBounds.maxTime` expiry | **Real.** Enforced by ledger consensus, not by a server flag. |
| 11-step deterministic policy engine | **Real.** Pure code, ordered first-failure, stable error codes, never mints authority. |
| Canonical signed receipts + independent verifier | **Real.** Verifier checks receipt signature, MemoHash match, actual settlement, payment details vs mandate, and on-chain revocation state. Receipt is signed by Cordon's auditor key — a service-side attestation, not an owner-signed proof. |
| Definitive reconciliation (`SETTLED/FENCED/EXPIRED/PENDING/ANOMALY`) | **Real.** Enumerates every slot in the sequence window from Horizon. |
| Sequence limitation disclosure | **Honest.** Sequence ordering, all-or-nothing revocation, and shared revocation window constraints are documented above. |
| Real Ollama `llama3.2:latest` planner (native tool calls) | **Real.** Planner is outside the security boundary; invalid output or unavailability becomes `AGENT_PROVIDER_UNAVAILABLE`, never a purchase. |
| Security Lab (13 named attacks; 12 executed/12 blocked, 1 honestly skipped) | **Real.** Executes against the actual engine, receipts, verifier and ledger; on-chain replay verified separately as `tx_bad_seq`. |
| Owner / channel key custody | **Simplified.** Testnet-only ephemeral or explicitly-set distinct keys; no HSM, passkey or multisig owner policy. |
| Live provider delivery (CoinGecko XLM/USD snapshot) | **Real.** Provider independently verifies settlement on Horizon, then signs a delivery receipt over the delivered payload digest; E2E covers agent → settlement → delivery → verification. |
| Mainnet deployment | **Not built.** Testnet only; testnet XLM has no monetary value. |

Full threat model: [`THREAT_MODEL.md`](./THREAT_MODEL.md).

---

## License

MIT — see [`LICENSE`](./LICENSE).
