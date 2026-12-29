# Cordon — live Stellar testnet proof index

All values below are generated from `evidence/testnet/proof.json` and
`evidence/live/e2e-report.json`, never from hand-written claims.
**Stellar testnet only — testnet XLM has no monetary value.**

- Proof generated: `2026-12-29T10:59:49.951Z` (window expires `2026-12-29T11:09:49.951Z`)
- Network: `stellar-testnet` via `https://horizon-testnet.stellar.org`
- Proof artifact SHA-256: `9196858e41ef8767ff6e9fe9ab0492ec251b5059a5fca9bcd814f7196a1869f3`

## Signing identities (distinct, disposable testnet keys)

- Owner mandate signer: `2e0de01e3b8d8297bcba3ed200512733723d15e7645c59d1c4533d20a2c33a3f`
- Cordon service auditor (receipt attestation — NOT an external neutral authority): `fc73f21fc250169957bde16be81fd07b9d762d0d81328111d14bbc6eb87ed2e3`
- Resource provider delivery signer: `34b1d211edfbef6bcadfce0190e862704f475e809383c39cd098d6653eee1891`

## Parent mandate

- Mandate ID: `312792e5c1dd7d7e00762156f81e9737a8cec41035ff881238ccb940203ac85c`
- Channel account: `GCL2MYEAZOXU7UUTHHCFRZSAOKQTZBX373VI4MODIGAPUA6VHQJXPLT6` (base sequence `27933028479139840`, `3` slots)
- Declared payer (operation source): `GCSC5Y72WLIBLNHPBNELZXLX4AOEMAZX7WJQX2MO5Q3T3AVVARS5R5OT`
- Fixed payee: `GD6I4VXLBFWHZV2VRW5BKJY4TMAYWA4EOH4BZKNYYUIJCOZDVLVJE7YZ`
- Policy hash: `4e3a5a27b816c6bba3d5f06d60087e50384db25bbb28a0b05ce8067a1fc940bb`

## Settled payments (parent)

- Slot 1: [`fadbe98d65d37c671a129fc9faf7ef567fb5fd66ee534152ce7caa6bbe786a40`](https://stellar.expert/explorer/testnet/tx/fadbe98d65d37c671a129fc9faf7ef567fb5fd66ee534152ce7caa6bbe786a40) — ledger `6503667` — auditor-verified `True` — receipt `80babd7050edc42fd064e5fe2d46c9aa09353e2d6a5bdc722d1bbd99d7eb1679`
- Slot 2: [`7e3eaa758c1e61966af29e0411e27fe44a2ccf28a382d24031792cea0c30e33d`](https://stellar.expert/explorer/testnet/tx/7e3eaa758c1e61966af29e0411e27fe44a2ccf28a382d24031792cea0c30e33d) — ledger `6503668` — auditor-verified `True` — receipt `61bf5a82ba4252327bb0e32ce21e94fdb91b477ad9afe70aa46f582664f48558`
- Slot 3: `FENCED-BY-REVOCATION` — replay [`770234940f8d1ba82a7bef04a2fa25f34c9dfd7dc54ef33b6abbb5902581edab`](https://stellar.expert/explorer/testnet/tx/770234940f8d1ba82a7bef04a2fa25f34c9dfd7dc54ef33b6abbb5902581edab) — Horizon exact code `tx_bad_seq`

## Delegated child mandate

- Mandate ID: `313b9de8530d092937341c37ef1ab9f79a3efbad34d1fe48d319f229473316b8` (parent `312792e5c1dd7d7e00762156f81e9737a8cec41035ff881238ccb940203ac85c`)
- Channel account: `GCVRZMUJ7WCE4RO2HTUXXHTJEY2GWMJ4EB4BRAK5BDBI6NBQRSOD3INL`
- Child settlement: [`8bef11df303a2c6cca8d25625dcc9d1800e464676065440b8dfe55487f866448`](https://stellar.expert/explorer/testnet/tx/8bef11df303a2c6cca8d25625dcc9d1800e464676065440b8dfe55487f866448) — ledger `6503669` — auditor-verified `True`

## On-chain revocation and exact replay rejection

- BumpSequence revocation: [`c81ff2ce55137e34b700d0c5e8de98394c64300480212fb327f60f4c56c6bda4`](https://stellar.expert/explorer/testnet/tx/c81ff2ce55137e34b700d0c5e8de98394c64300480212fb327f60f4c56c6bda4) — ledger `6503670`
- Confirmed bump target: `27933028479139843`
- Exact Horizon replay response: `tx_bad_seq` (EXECUTED_AND_BLOCKED) on [`770234940f8d1ba82a7bef04a2fa25f34c9dfd7dc54ef33b6abbb5902581edab`](https://stellar.expert/explorer/testnet/tx/770234940f8d1ba82a7bef04a2fa25f34c9dfd7dc54ef33b6abbb5902581edab)

## Reconciliation after revocation

- Parent slots: `{"SETTLED": 2, "FENCED": 1, "EXPIRED": 0, "PENDING": 0, "ANOMALY": 0}` (settled payments stay SETTLED; unspent slots FENCED)
- Child slots: `{"SETTLED": 1, "FENCED": 0, "EXPIRED": 0, "PENDING": 0, "ANOMALY": 0}`

  - Parent slot 1 seq `27933028479139841` → `SETTLED`: Settled in ledger 6503667 as fadbe98d65d37c671a129fc9faf7ef567fb5fd66ee534152ce7caa6bbe786a40
  - Parent slot 2 seq `27933028479139842` → `SETTLED`: Settled in ledger 6503668 as 7e3eaa758c1e61966af29e0411e27fe44a2ccf28a382d24031792cea0c30e33d
  - Parent slot 3 seq `27933028479139843` → `FENCED`: Confirmed BumpSequence c81ff2ce55137e34b700d0c5e8de98394c64300480212fb327f60f4c56c6bda4 target 27933028479139843 invalidated slot seq 27933028479139843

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
