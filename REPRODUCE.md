# Reproduction

```bash
npm install
npm run typecheck
npm test
npm run proof
npm run verify -- evidence/testnet/parent-receipt-1.json --mandate evidence/testnet/parent-mandate.json --auditor-key <auditorPubKey> --owner-key <ownerPubKey>
```

- `npm test` is fully offline (fixture ledger). 92 deterministic tests across policy, mandate, agent and security-hardening suites.
- `npm run proof` hits `https://horizon-testnet.stellar.org` and `https://friendbot.stellar.org`, creates fresh testnet-only accounts, and writes `evidence/testnet/proof.json` plus receipt/mandate/revocation JSON files.
- The CLI verifier is fail-closed: it requires `--mandate`, `--auditor-key` and `--owner-key` (pinned from `evidence/testnet/proof.json` / `PROOF_INDEX.md`) and rejects any other identity. Omitting them exits 1.
- `npm start` serves the live web app on `http://127.0.0.1:8787` using real Stellar testnet. Set `CORDON_MODE=fixture` for an offline run.
- Every response and receipt carries `mode: 'stellar-testnet' | 'fixture'` and no secrets are ever returned to the agent or browser.

No Stellar CLI, Rust toolchain, Docker, or API keys are required.
