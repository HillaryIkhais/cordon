# Cordon — live Stellar testnet proof index

All values below are generated from `evidence/testnet/proof.json` and
`evidence/live/e2e-report.json`, never from hand-written claims.
**Stellar testnet only — testnet XLM has no monetary value.**

- Proof generated: `2026-12-30T00:53:10.069Z` (window expires `2026-12-30T01:03:10.069Z`)
- Network: `stellar-testnet` via `https://horizon-testnet.stellar.org`
- Proof artifact SHA-256: `2ed5e6bc083676511683004cd5b8f2c39a05ed69979d6e35bb597fa702a3ec93`

## Signing identities (distinct, disposable testnet keys)

- Owner mandate signer: `2aaa14a27ceaa83a548214448ff9ff1e03554708fafe31cfa1c8a49672effced`
- Cordon service auditor (receipt attestation — NOT an external neutral authority): `bdc8a8e5ca4f345391f8c9081de7881ffc2138ac19fef6991fd0cf363b9fcba8`
- Resource provider delivery signer: `991d92506e1e0a86c5e8a3ac73d12f9d8c1624464693a4b0d84563ab11c478a1`

## Parent mandate

- Mandate ID: `64684a572f4000280d0862f788de10dfc15d7279d8d445c78834e65e46b3bd06`
- Channel account: `GAKMIKJ5MY54LY5AD74HKWPCACTQIJ63VBW2EWE6MGWHL4VYHZZG6YRO` (base sequence `27975978152099840`, `3` slots)
- Declared payer (operation source): `GB5JPTHJQUYWLIXM7OJMDLCAKB5HDPVB63DO5MJNEYKBGEP2P2WNO6BK`
- Fixed payee: `GAYSLKUTKZSASEBTZELS3ABJXU2X23YQTG322LEV6E363YIFAUKQ3HFZ`
- Policy hash: `c95d2c0a2dcebfcf1b5ed1cefb82be4408b7fddd0f1e71cb8e3eeb434d1cf6a0`

## Settled payments (parent)

- Slot 1: [`2503035d03ed38ca25c499fc71768bdf2aaa8781a8f9103593f407bcf6af151f`](https://stellar.expert/explorer/testnet/tx/2503035d03ed38ca25c499fc71768bdf2aaa8781a8f9103593f407bcf6af151f) — ledger `6513667` — auditor-verified `True` — receipt `fe61581adbf8637c0e1d225b77ab899a2e7e73cd4450d4ab6a187b05602168e0`
- Slot 2: [`13db3e883b1a38b34d32c6045132a1972ea69ebfee30956322091db9f3443602`](https://stellar.expert/explorer/testnet/tx/13db3e883b1a38b34d32c6045132a1972ea69ebfee30956322091db9f3443602) — ledger `6513668` — auditor-verified `True` — receipt `ec295bdb2c8c7dc00231c9ee4cf5cd003b3455891429b946c34ca8ff22707342`
- Slot 3: `FENCED-BY-REVOCATION` — replay [`7acc9eb1fc38c39127f8ae34922ae0aae00994bfcea9ccabc184c9ccdb2d5020`](https://stellar.expert/explorer/testnet/tx/7acc9eb1fc38c39127f8ae34922ae0aae00994bfcea9ccabc184c9ccdb2d5020) — Horizon exact code `tx_bad_seq`

## Delegated child mandate

- Mandate ID: `5eef2738dd62c5d0236899f6200d327acc7bf4b3b854e9a72317ccc357c49fd2` (parent `64684a572f4000280d0862f788de10dfc15d7279d8d445c78834e65e46b3bd06`)
- Channel account: `GCUR3DOXU7LB2ODNMGE5IMUGAIUAMJXFAX5VKAQNO4W35EWBS43LS2PI`
- Child settlement: [`b182549ddc93fc1e52c49fc6de2e06bd05572370a74f3851a02b6c3545e9584e`](https://stellar.expert/explorer/testnet/tx/b182549ddc93fc1e52c49fc6de2e06bd05572370a74f3851a02b6c3545e9584e) — ledger `6513669` — auditor-verified `True`

## On-chain revocation and exact replay rejection

- BumpSequence revocation: [`53bcfb8a1f694a30f641f52ea79bbd84a01d89ddaef77293554c14e9d4a4557c`](https://stellar.expert/explorer/testnet/tx/53bcfb8a1f694a30f641f52ea79bbd84a01d89ddaef77293554c14e9d4a4557c) — ledger `6513670`
- Confirmed bump target: `27975978152099843`
- Exact Horizon replay response: `tx_bad_seq` (EXECUTED_AND_BLOCKED) on [`7acc9eb1fc38c39127f8ae34922ae0aae00994bfcea9ccabc184c9ccdb2d5020`](https://stellar.expert/explorer/testnet/tx/7acc9eb1fc38c39127f8ae34922ae0aae00994bfcea9ccabc184c9ccdb2d5020)

## Reconciliation after revocation

- Parent slots: `{"SETTLED": 2, "FENCED": 1, "EXPIRED": 0, "PENDING": 0, "ANOMALY": 0}` (settled payments stay SETTLED; unspent slots FENCED)
- Child slots: `{"SETTLED": 1, "FENCED": 0, "EXPIRED": 0, "PENDING": 0, "ANOMALY": 0}`

  - Parent slot 1 seq `27975978152099841` → `SETTLED`: Settled in ledger 6513667 as 2503035d03ed38ca25c499fc71768bdf2aaa8781a8f9103593f407bcf6af151f
  - Parent slot 2 seq `27975978152099842` → `SETTLED`: Settled in ledger 6513668 as 13db3e883b1a38b34d32c6045132a1972ea69ebfee30956322091db9f3443602
  - Parent slot 3 seq `27975978152099843` → `FENCED`: Confirmed BumpSequence 53bcfb8a1f694a30f641f52ea79bbd84a01d89ddaef77293554c14e9d4a4557c target 27975978152099843 invalidated slot seq 27975978152099843

## Honest attack-suite accounting

- Total named attacks: `13`
- Executed: `12`; blocked with exact expected code: `12`
- Failed (executed but not blocked): `0`
- Skipped: `1`; errors: `0`
- The skipped on-chain replay attack has separate live Horizon evidence above; it is NOT counted as a blocked suite attack.

## Files in this directory

- `README.md`
- `child-mandate.json`
- `child-receipt-1.json`
- `parent-mandate.json`
- `parent-receipt-1.json`
- `parent-receipt-2.json`
- `proof.json`
- `revocation.json`

## Live autonomous agent + real provider delivery (separate E2E run)

- Executed: `2026-12-29T11:04:26.867Z`; mandate `ae184625ea863de02643ded1c5350ef2011b26b29f788cbe66456474329a4ea0`
- AI model: `llama3.2:latest` digest `a80c4f17acd55265feec403c7aef86be0c25983ab279d83f3bcd3abbcb5b8b72`
- Native tool calls: `list_offers, inspect_available_slots, request_purchase`
- Settlement: [`f41f6ba388062dcd60b8f9b06a6c6f85f69d61b2fe4a1b6ec7b5a74e67b75712`](https://stellar.expert/explorer/testnet/tx/f41f6ba388062dcd60b8f9b06a6c6f85f69d61b2fe4a1b6ec7b5a74e67b75712) — ledger `6503716` — `17` verification checks passed
- Provider: `xlm-usd-market-snapshot` from `Data from CoinGecko public API (no API key)` — live XLM/USD `0.109142`
- Delivered canonical bytes SHA-256: `5aab22100de936b5a24f93b5b272969db01676d7e5efb77c8be4ebb47f61806b`
- Provider delivery receipt ID: `dfc02b9e75b879b48e27dd7d3cfd70d517a10fb6281270e3a70b949f649ba701`
- Revocation: [`a954a34d35fb911f6a12e9be453502783b0457e1bbca58da396352596dce1837`](https://stellar.expert/explorer/testnet/tx/a954a34d35fb911f6a12e9be453502783b0457e1bbca58da396352596dce1837); post-revocation status `POLICY_REJECTED` (no spend)
- Reconciliation totals: `{"SETTLED": 1, "FENCED": 0, "EXPIRED": 0, "PENDING": 0, "ANOMALY": 0}`
