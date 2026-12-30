# Cordon — Zyrelyx Global AI Hackathon Submission

## Project Name
Cordon

## One-Liner
**Let your AI agent pay for what you approve. Keep your money safe.**

## The Problem
**You can't take back a spending decision you've already trusted.**

Hand an AI agent your wallet key and one bad instruction, one poisoned tool result, or one stuck loop can spend everything. The agent has unlimited, permanent authority over your entire balance. The only way to revoke is key rotation — which stops all spending, everywhere.

The alternate — a programmable smart account with per-agent signing identity — requires deploying and auditing a contract per user and still leaves the agent holding a signing identity.

## The Solution: Outsmart the Problem
**Cordon lets you delegate the purchase without surrendering control of the money.**

You choose who can be paid, how much each time, how many purchases, and when it expires. The agent can only use what you approved — it cannot invent a new payment, change who gets paid, or change the amount. When you stop the window, unused permission dies onchain.

## How You Use It
1. **Set limits** — pick recipient, amount per purchase, total purchases, expiry
2. **Let it buy** — your agent completes purchases within your limits
3. **Stop the rest** — one click cancels every unused permission
4. **Check the result** — verify payment and delivery on the public ledger

## Real-World Consequence
A startup gives an AI agent a funded wallet keypair to pay for metered APIs. The agent is prompt-injected; within minutes the entire balance is drained. Cordon prevents this: the agent receives no key, only pre-signed envelopes with fixed destinations and amounts, and every execution passes an ordered guard. One on-chain transaction revokes all remaining authority instantly. No key rotation needed. No funds lost beyond the pre-approved budget.

## Technical Architecture
- **TypeScript + Node.js** — typed SDK, ordered policy guard, independent verifier, CLI
- **AI planner outside the guard** — local Ollama `llama3.2:latest` with Zod-validated tool calls; proposes offer/slot only, never signs or sets payment fields; unavailability becomes `AGENT_PROVIDER_UNAVAILABLE`, never a simulated purchase
- **Ledger substrate: Stellar testnet via Horizon** (Friendbot-funded demo accounts, no Soroban contract required)
- **Ed25519 signatures** for mandate ownership and receipt auditing
- **Canonical JSON + SHA-256** for commitment hashes
- **11-step ordered policy guard** with stable error codes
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

## Technical Accuracy Notes (Verbatim User Corrections)

**Correction 1:** OpenZeppelin gives an agent a restricted signing identity inside a programmable smart account. Cordon gives an agent pre-authorized transaction envelopes without giving it a signing identity.

**Correction 2:** Sequence numbers belong to transaction source accounts; one source account submits one transaction per ledger; operations can have different source accounts; sequence ordering, all-or-nothing revocation, shared revocation window.

**Correction 3:** MemoHash commits to a 32-byte hash and does not independently prove payment obeyed the mandate; verifier checks receipt signature vs known signing identity, MemoHash match, actual settlement, asset/destination/amount vs mandate, on-chain revocation state; receipt signer disclosed as Cordon service auditor key.

**Correction 4:** Cordon combines sequence-fenced pre-authorization, keyless agent execution, on-chain revocation and independent payment reconciliation in one implementation.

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
- **Technical Architecture & Engineering Depth (35%):** AI planner outside an ordered 11-step policy guard, keyless capability envelopes, canonical receipts, independent verifier, atomic revocation, typed SDK, 93 unit + 8 browser E2E tests, live Stellar testnet settlement
- **Innovation & Originality (25%):** Sequence-fenced mandates — combines sequence-fenced pre-authorization, keyless agent execution, on-chain revocation and independent payment reconciliation in one implementation
- **Real-World Utility & Scalability (25%):** Prevents prompt-injected agent fund drainage, bounded spend, instant revocation, no contract deployment per user
- **Execution & Demo Clarity (15%):** Live web app, Security Lab, narrated video, judge 60-second guide