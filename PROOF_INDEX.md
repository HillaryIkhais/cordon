# Cordon — live Stellar testnet proof index

All values below are generated from `evidence/testnet/proof.json` and
`evidence/live/e2e-report.json`, never from hand-written claims.
**Stellar testnet only — testnet XLM has no monetary value.**

- Proof generated: `2027-01-01T02:35:15.857Z` (window expires `2027-01-01T02:45:15.857Z`)
- Network: `stellar-testnet` via `https://horizon-testnet.stellar.org`

## Signing identities (distinct, disposable testnet keys)

- Owner mandate signer: `19b067c1c7ce017181c764f651294c2fe3a91f42e5ef2e117deb82cb0f70f7b6`
- Cordon service auditor (receipt attestation — NOT an external neutral authority): `a02d191b7e619b44d8da9805d5497435ec881849adbb3deedf692c9c85bdb347`
- Resource provider delivery signer: `57f3b092f52ab613bac0c564e929572c8f0871cbb706b83d4095647b180e4c3f`

## Parent mandate

- Mandate ID: `4daef0db4c5489f4e5947d320010a79c8807001115bd043ae5c37e1e6b1269d0`
- Channel account: `GBSMZMDZ526ZMZEYWTITCQCXPR5W7NSHNUWOZ5FCIHYRYWLNMRXIRRM2` (base sequence `28129673556787200`, `3` slots)
- Declared payer (operation source): `GBIIL46ZWVZXM3IP7TD7NVGXLSEYRTLLJAWBB7NUSPJKE3Z3T6WENKQG`
- Fixed payee: `GD6JYVL5R6QNEXEYP2AAV2RGG5QDW5HTTMQ2L5RMNFAKVCT7CFAW4MXZ`
- Policy hash: `325a2c398fbeab56e15aa24a5156169855f3e902afeb6f2456cd39f51bbbfe34`

## Settled payments (parent)

- Slot 1: [`4b760da0f8ea2c08608437b0f1028210ed14401b74713b2ffcb0f821871fcb62`](https://stellar.expert/explorer/testnet/tx/4b760da0f8ea2c08608437b0f1028210ed14401b74713b2ffcb0f821871fcb62) — ledger `6549452` — auditor-verified `True`
- Slot 2: [`4b1bfc49bd1fa67e6e6c00e9ccb689eefd0fc98be631310721d83a87fca57bea`](https://stellar.expert/explorer/testnet/tx/4b1bfc49bd1fa67e6e6c00e9ccb689eefd0fc98be631310721d83a87fca57bea) — ledger `6549453` — auditor-verified `True`
- Slot 3: `FENCED-BY-REVOCATION` — replay returns Horizon exact code `tx_bad_seq`

## Delegated child mandate

- Mandate ID: `0a47bc401c1f3d95503969afa42bb8129ee297bcf6bae5094ef85307e6027a33` (parent `4daef0db4c5489f4e5947d320010a79c8807001115bd043ae5c37e1e6b1269d0`)
- Channel account: `GCIWMS7XNAPAEJK5Y4GLRGO6MZBSRR2BXBAI7PHSYN2CYH23D3IC3DQH`
- Delegation validation: `ok: true` (child inherits parent payer, attenuated amounts/destinations)
- Child settlement: [`f0ef0ec86c0cbd6bfd29b72afabde02f9f01019ed25a73c15a3f21868e278747`](https://stellar.expert/explorer/testnet/tx/f0ef0ec86c0cbd6bfd29b72afabde02f9f01019ed25a73c15a3f21868e278747) — ledger `6549454` — auditor-verified `True`

## On-chain revocation and exact replay rejection

- BumpSequence revocation: [`a3c5782da2b6d93c642052cf18bec9802cb293e7caa2a1166da40337e4549472`](https://stellar.expert/explorer/testnet/tx/a3c5782da2b6d93c642052cf18bec9802cb293e7caa2a1166da40337e4549472) — ledger `6549455`
- Confirmed bump target: `28129673556787203`
- Exact Horizon replay response: `tx_bad_seq`

## Reconciliation after revocation

- Parent slots: `{"SETTLED": 2, "FENCED": 1, "EXPIRED": 0, "PENDING": 0, "ANOMALY": 0}` (settled payments stay SETTLED; unspent slots FENCED)
- Child slots: `{"SETTLED": 1, "FENCED": 0, "EXPIRED": 0, "PENDING": 0, "ANOMALY": 0}`

  - Parent slot 1 seq `28129673556787201` → `SETTLED`: Settled in ledger 6549452 as 4b760da0f8ea2c08608437b0f1028210ed14401b74713b2ffcb0f821871fcb62
  - Parent slot 2 seq `28129673556787202` → `SETTLED`: Settled in ledger 6549453 as 4b1bfc49bd1fa67e6e6c00e9ccb689eefd0fc98be631310721d83a87fca57bea
  - Parent slot 3 seq `28129673556787203` → `FENCED`: Confirmed BumpSequence a3c5782da2b6d93c642052cf18bec9802cb293e7caa2a1166da40337e4549472 target 28129673556787203 invalidated slot seq 28129673556787203

## Honest attack-suite accounting

- Total named attacks: `13`
- Executed: `12`; blocked with exact expected code: `12`
- Failed (executed but not blocked): `0`
- Skipped: `1`; errors: `0`
- The skipped on-chain replay attack has separate live Horizon evidence above; it is NOT counted as a blocked suite attack.

## Files in this directory

- `proof.json` — full machine-readable proof artifact
- `parent-mandate.json`, `child-mandate.json` — mandate definitions
- `parent-receipt-1.json`, `parent-receipt-2.json`, `child-receipt-1.json` — canonical signed receipts
- `revocation.json` — BumpSequence revocation record
