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
| Canonical Ed25519 receipts + independent verifier | **Real** | `npm run verify -- <receipt.json> --mandate <mandate.json> --auditor-key <hex> --owner-key <hex>`; checks receipt signature, MemoHash match, actual settlement, payment details vs mandate, on-chain revocation state. Receipt is signed by Cordon's auditor key — service-side attestation, not owner-signed proof |
| Sequence limitations disclosed | **Honest** | Sequence ordering, all-or-nothing revocation, shared revocation window documented in THREAT_MODEL.md |
| Definitive reconciliation | **Real** | `/api/mandates/:id` enumerates all slots against Horizon |
| Local Ollama `llama3.2:latest` planner | **Real** | `OLLAMA_MODEL` + `modelDigest` in `/api/meta` and execute responses; labelled `ai_generated`; planner is outside the security boundary |
| Fixture planner / fixture ledger | **Explicitly labelled** | `mode: 'fixture'`, `ai_generated: false`; never presented as on-chain or AI-generated |
| Owner key custody | **Simplified** | Ephemeral/disclosed testnet keys; no HSM, passkey or multisig |
| Live provider delivery (CoinGecko XLM/USD snapshot) | **Real** | Provider verifies settlement on Horizon, then signs a delivery receipt over the delivered payload digest; E2E covers agent → settlement → delivery → verification |
| Mainnet | **Not built** | Testnet only |
