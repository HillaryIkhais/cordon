# Judge guide — verify Cordon in 60 seconds

1. **Read the invariant** in `README.md`: an AI agent gets only signed payment envelopes and no signing identity; deterministic policy plus ledger consensus enforce authority; every verdict is independently checkable from the ledger + canonical receipt.
2. **Run the proof** (`npm install && npm run proof`): creates fresh testnet accounts via Friendbot, issues parent + attenuated child mandates, settles two payments, runs the attack suite (12 executed / 12 blocked; 1 honestly skipped — on-chain replay verified separately as `tx_bad_seq`), revokes the whole tree in ONE `BumpSequence` transaction, replays an unused envelope (Horizon returns `tx_bad_seq`), reconciles every slot, and re-verifies receipts against Horizon.
3. **Open `evidence/testnet/proof.json`** or [`PROOF_INDEX.md`](./PROOF_INDEX.md) and paste any `txHash` into `https://stellar.expert/explorer/testnet/tx/<hash>` or query Horizon directly. These list the distinct owner/auditor/provider public keys.
4. **Verify a receipt with pinned identities**:
   `npm run verify -- evidence/testnet/parent-receipt-1.json --mandate evidence/testnet/parent-mandate.json --auditor-key <auditorPubKey> --owner-key <ownerPubKey>`
   (keys from `evidence/testnet/proof.json` / `PROOF_INDEX.md`). Tamper one digit in `amountStroops` or `receiptId` → fails with `RECEIPT_TAMPERED`. Omitting the keys fails closed with exit code 1 (no trust anchor assumed).
5. **Use the live Security Lab** (`#lab-heading` on `/`): attack suite against the real engine — 12 executed/12 blocked, 1 honestly skipped; every rejection is structured data from the code path, not a canned string.
6. **Check the AI security boundary**: `toAgentCapability()` strips all secrets; `src/agents.ts` passes only `{ mandate, envelopes, mode }` to Ollama; `src/policy.ts` contains no key material and never builds a transaction; no Ollama means `AGENT_PROVIDER_UNAVAILABLE`, never a simulated decision.
