# Cordon — Real vs simplified

Every claim in the README maps to code and a checkable artifact. No simulated success is presented as a real settlement.

| Surface | Status | How to verify |
| --- | --- | --- |
| Pre-signed sequence-fenced mandates | **Real** | `POST /api/mandates`, decode any envelope with `parseEnvelope()`, check channel + payer signatures |
| Stellar testnet settlement | **Real** | `npm run proof` → tx hashes in `evidence/testnet/proof.json`; query `https://horizon-testnet.stellar.org/transactions/<hash>` |
| On-chain `BumpSequence` revocation | **Real** | `POST /api/mandates/:id/revoke` → tx hash with `bump_sequence` op |
| On-chain `tx_bad_seq` replay proof | **Real** | Proof runner submits an unused envelope after revocation and records Horizon's `tx_bad_seq` |
| On-chain `timeBounds.maxTime` expiry | **Real** | Envelope XDR contains maxTime; Stellar rejects late submissions |
| 11-step deterministic policy engine | **Real** | Unit tests in `tests/policy.test.ts`; Security Lab runs real checks |
| Canonical Ed25519 receipts + independent verifier | **Real** | `npm run verify -- <receipt.json>`; tamper any field → verifier fails |
| Definitive reconciliation | **Real** | `/api/mandates/:id` enumerates all slots against Horizon |
| Local Ollama `qwen3:4b` planner | **Real** | `OLLAMA_MODEL` + `modelDigest` in `/api/meta` and execute responses; labelled `ai_generated` |
| Fixture planner / fixture ledger | **Explicitly labelled** | `mode: 'fixture'`, `ai_generated: false`; never presented as on-chain or AI-generated |
| Owner key custody | **Simplified** | Ephemeral/disclosed testnet keys; no HSM, passkey or multisig |
| External paid API call | **Not built** | Receipt records `resource.kind` and `resource.digest`; no third-party metered API in demo |
| Mainnet | **Not built** | Testnet only |
