# Cordon — Zyrelyx Global AI Hackathon Submission

## Project Name
Cordon

## One-Liner
Give agents spending authority — without giving them signing authority. Bounded, keyless payment capabilities for autonomous AI agents.

Cordon combines sequence-fenced pre-authorization, keyless agent execution, on-chain revocation and independent payment reconciliation in one implementation.

## The Problem
Autonomous AI agents that pay for APIs, data and compute need spending authority. Handing an agent a wallet key is the default — and the failure mode: a prompt injection, poisoned tool result, or leaked credential gives the agent **unlimited, permanent authority** over the entire balance, with revocation requiring key rotation. The alternative, a programmable smart account with a per-agent signing identity, is powerful but requires deploying and auditing a contract per user and still leaves the agent holding a signing identity.

There is a third option that requires **no smart-contract deployment and no agent-held private key**: pre-authorized transaction envelopes enforced by ledger consensus.

## The Solution: Cordon
Cordon closes the missing middle with **sequence-fenced spending mandates** — a capability boundary the model cannot talk its way past:

1. **ISSUE** — The owner creates a dedicated channel account C and pre-signs N payment envelopes: `tx.source = C`, `seq = S+i`, `timeBounds.maxTime = expiry`, `MemoHash(commitment_i)`, `Operation.payment({ source: payer, destination, amount })`, signed by both C and payer. The owner signs a canonical `Mandate` with an Ed25519 owner key.
2. **Capability** — The agent receives ONLY `{ mode, mandate, envelopes }`. **Zero private keys.** It can submit an envelope as-is; it cannot change recipient, amount, asset, expiry, or mint new authority (any mutation invalidates the signatures).
3. **Propose + policy gate + execute** — A local Ollama planner may *propose* an offer and slot through native two-phase tool calls, outside the security boundary. The host resolves every payment field from the signed mandate and the provider quote; a deterministic 11-step policy engine checks ordered conditions and releases one exact signed XDR envelope or returns a structured rejection. The engine never constructs or signs a transaction, and the model cannot invent a destination or amount.
4. **Revoke** — One transaction containing `BumpSequence(bumpTo = S+N)` operations for the parent channel **and all child channels** fences the entire mandate tree atomically. Settlement of already-confirmed payments is immutable; unspent envelopes die instantly.
5. **Reconcile & verify** — Every slot is classified `SETTLED | FENCED | EXPIRED | PENDING | ANOMALY` from Horizon. `npm run verify -- <receipt.json> --mandate <mandate.json> --auditor-key <hex> --owner-key <hex>` reconstructs the commitment hash and checks: receipt signature vs known signing identity (the receipt signer is disclosed as Cordon's service auditor key), MemoHash match, actual settlement, asset/destination/amount vs mandate, and on-chain revocation state. `MemoHash commits to a 32-byte hash and does not independently prove payment obeyed the mandate` — the full chain above is required.

## Real-World Consequence
A startup gives an AI agent a funded wallet keypair to pay for metered APIs. The agent is prompt-injected; within minutes the entire balance is drained. Cordon prevents this: the agent receives no key, only N pre-signed envelopes with fixed destinations and amounts, and every execution passes a deterministic policy gate. One on-chain transaction revokes all remaining authority instantly. No key rotation needed. No funds lost beyond the pre-approved budget.

## Technical Architecture
- **TypeScript + Node.js** — typed SDK, deterministic policy engine, independent verifier, CLI
- **AI planner outside the security boundary** — local Ollama `llama3.2:latest` with Zod-validated native two-phase tool calls; proposes offer/slot only, never signs or sets payment fields; unavailability or invalid output becomes `AGENT_PROVIDER_UNAVAILABLE`, never a simulated purchase
- **Ledger substrate: Stellar testnet via Horizon** (Friendbot-funded demo accounts, no Soroban contract required)
- **Ed25519 signatures** for mandate ownership and receipt auditing
- **Canonical JSON + SHA-256** for deterministic commitment hashes
- **11-step ordered policy engine** with stable error codes
- **12 executed / 12 blocked live adversarial attacks** in the Security Lab; 1 honestly skipped (on-chain replay verified separately as `tx_bad_seq`)
- **Typed SDK** and CLI verifier
- **93 deterministic Vitest tests + 8 browser E2E tests** (fixture ledger, fully offline)

## Links
- **GitHub:** https://github.com/HillaryIkhais/cordon
- **Live demo:** `https://cordon-nine.vercel.app` (deployed UI + live proof; local Ollama required for live agent execution, otherwise fails closed with `AGENT_PROVIDER_UNAVAILABLE`). Or run locally: `npm start` → `http://127.0.0.1:8787`.
- **Demo video:** `demo/cordon-demo-technical.mp4` (primary Zyrelyx walkthrough) and `demo/cordon-demo-stellar.mp4` (Stellar-focused cut) — genuine footage from a single live testnet session
- **Judge guide:** [`JUDGES.md`](./JUDGES.md) — verify in 60 seconds
- **Reproduction:** [`REPRODUCE.md`](./REPRODUCE.md) — `npm install && npm test && npm run proof`
- **Live proof index:** [`PROOF_INDEX.md`](./PROOF_INDEX.md)

## Sequence Limitations (Honest)
Sequence numbers belong to transaction **source accounts**; a source account submits at most one transaction per ledger, while the payment operation inside an envelope can have a different operation source account. Consequently: (1) one channel's envelopes must be submitted in strict sequence order (`tx_bad_seq` on concurrent attempts); (2) `BumpSequence` revokes all or nothing — unspent slots at or below `bumpTo` die together; (3) cascade revocation requires a shared revocation window, otherwise parent and child channels are revoked independently.

## Honesty (Real vs Simplified)
See `REAL_VS_MOCKED.md`. Key honest notes:
- Testnet only; testnet XLM has no monetary value
- Runtime AI: local Ollama `llama3.2:latest` is used for this local demonstration only; without a reachable local Ollama (or verified runtime endpoint/credentials), the app fails closed with `AGENT_PROVIDER_UNAVAILABLE` and never simulates an AI decision or lets the model choose payment fields
- Owner key custody is simplified (ephemeral or explicitly-set distinct testnet keys)
- Receipt is signed by Cordon's auditor key — service-side attestation, not owner-signed proof
- Live provider delivery via public CoinGecko XLM/USD snapshot (no paid API key); provider verifies settlement on Horizon then signs a delivery receipt over the delivered payload digest
- Sequence limitations documented in `THREAT_MODEL.md` (sequence ordering, all-or-nothing revocation, shared revocation window)

## Rubric Mapping (Zyrelyx: 35/25/25/15)
- **Technical Architecture & Engineering Depth (35%):** AI planner outside a deterministic 11-step policy gate, keyless capability envelopes, canonical receipts, independent verifier, atomic revocation, typed SDK, 93 unit + 8 browser E2E tests, live Stellar testnet settlement
- **Innovation & Originality (25%):** Sequence-fenced mandates — combines sequence-fenced pre-authorization, keyless agent execution, on-chain revocation and independent payment reconciliation in one implementation
- **Real-World Utility & Scalability (25%):** Prevents prompt-injected agent fund drainage, bounded spend, instant revocation, no contract deployment per user
- **Execution & Demo Clarity (15%):** Live web app, Security Lab, narrated video, judge 60-second guide

## Differentiation vs. OpenZeppelin Agent Wallet
OpenZeppelin gives an agent a restricted signing identity inside a programmable smart account. Cordon gives an agent pre-authorized transaction envelopes without giving it any signing identity — the agent cannot sign anything; it can only submit envelopes the owner already signed.