# Judge guide — verify Cordon in 60 seconds

1. **Read the invariant** in `README.md`: an agent gets only signed envelopes; Stellar consensus enforces authority; every verdict is independently checkable from the ledger + canonical receipt.
2. **Run the proof** (`npm install && npm run proof`): creates fresh testnet accounts via Friendbot, issues parent + attenuated child mandates, settles two payments, runs 13 attacks, revokes the whole tree in ONE `BumpSequence` transaction, replays an unused envelope (Horizon returns `tx_bad_seq`), reconciles every slot, and re-verifies receipts against Horizon.
3. **Open `evidence/testnet/proof.json`** and paste any `txHash` into `https://stellar.expert/explorer/testnet/tx/<hash>` or query Horizon directly.
4. **Tamper with a receipt**: edit one digit in `amountStroops` or `receiptId` and run `npm run verify -- <file>` → fails with `RECEIPT_TAMPERED`.
5. **Use the live Security Lab** (`/lab`): 13 attacks against the real engine; every rejection is structured data from the code path, not a canned string.
6. **Check the security boundary**: `toAgentCapability()` strips all secrets; `src/agents.ts` passes only `{ mandate, envelopes, mode }` to Ollama; `src/policy.ts` contains no key material and never builds a transaction.
