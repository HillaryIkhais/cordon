# Timestamp and UI-path diagnosis (2026-12-29)

## 1. Milliseconds vs seconds unit bug — proven and fixed

`mandate.maxTime` is derived from `Math.floor(expiresMs / 1000)` in `src/mandate.ts` and is a Stellar transaction `maxTime` (Unix seconds). `PolicyContext` previously exposed `now?: number` and `evaluateRequest()` defaulted it to `Date.now()` (milliseconds). Any caller omitting `now` compared ~1.79e12 against ~1.79e9 and hit `MANDATE_EXPIRED`.

Trace from `runAgentWorkflow()` (`src/agents.ts`) into `evaluateRequest()` (`src/policy.ts`):

- `runAgentWorkflow()` passed `now: input.now ?? Math.floor(Date.now() / 1000)` (correct seconds).
- `executeSlot()` (`src/server.ts`) passed `now: Math.floor(Date.now() / 1000)` (correct seconds).
- `evaluateRequest()` used `const { now = Date.now() } = ctx` (milliseconds default — the bug).
- `attacks.ts` `baseCtx()` passed seconds; `tests/policy.test.ts` passed `NOW_SECONDS`.

Fix:

- `PolicyContext` now has `nowSeconds?: number` and an injectable `clock?: () => number` returning Unix seconds.
- `AgentWorkflowInput` likewise has `nowSeconds?: number` and `clock?: () => number`, propagated into `evaluateRequest`.
- `evaluateRequest` resolves `clock() ?? nowSeconds ?? Math.floor(Date.now() / 1000)` and fails closed with `TIMESTAMP_UNIT_INVALID` on non-finite, negative, or `> 1e11` values (milliseconds are rejected, never normalized into an expiry bypass).
- All callers renamed to `nowSeconds`.

Regression tests (`tests/policy.test.ts`, `tests/agents.test.ts`): before expiry, exactly at expiry, after expiry, millisecond timestamp rejection, injectable clock precedence, and end-to-end propagation from `runAgentWorkflow` into `evaluateRequest`.

## 2. Exact `POLICY_REJECTED` reason in the recording runs

Captured from `demo/diag-reject.mjs` (trace `b284396f-301c-4409-86c1-3287b9e430c9`, mandate `195cbcd7d153116efd3152f8ea13d4db59a598306972c508431a8be8673d50ec`):

- Rule: `request_purchase` tool check in `runAgentWorkflow` (`exactMatch`), not the expiry policy and not the Stellar ledger.
- `nowSeconds=1798539390`, `mandate.maxTime=1798540278`, `expiresAt=2026-12-29T10:31:18.644Z` (valid, not expired).
- Offer `xlm-usd-market-snapshot`: `amountStroops="20000"`, `providerAddress="GA67FCMEVBXTNWV45QTXJ53T3EGDZCXPNYWEM6KWDJW4E4NKFGT3F4CJ"`, `expiresAt="2026-12-29T10:31:31.040Z"`.
- Mandate slot 1 commitment: `amountStroops="20000"`, `destination="GDFAK5OISCGNYAYWDYDEKMX4EVTKSYTIUNFGNNJVWQPS32V3QEZHE3X4"` (the mandate's own payer account, not the provider).
- Result: `policyDecision: "POLICY_REJECTED"`, `reason: "Offer/slot mismatch or unavailable slot"` → `trace.status = "POLICY_REJECTED"`, HTTP 400. The deterministic policy was right to refuse.

Root cause in the recording script: `#issueBtn` is the `form#issueForm` submit button. `record-final.mjs` clicked `#issueBtn` *before* filling the form. That first submit sent an empty `payees`, so `POST /api/mandates` defaulted `payees=[payerKp.publicKey()]`. The second submit was ignored by `state.busy.issue`. The recording then polled the first (wrong-payee) mandate.

## 3. UI button path comparison and fix

`diag-ui.mjs` clicked the real `#runAgentBtn` after issuing a correctly filled mandate:

- Request: `POST /api/agent/run` with `{ mandateId, goal, execute: true }`, same-origin cookie `cordon_session`, identical to the successful API call.
- Response: HTTP 200, `ok: true`, `txHash: 59c686f69a09a5abc4c4b32f31e00919d73d904876c3a1ecfaf2af4c19655723`, ledger `6503085`, 17 independent verification checks `ok`, CoinGecko `priceUsd: 0.110275`, delivered digest `7adc90536feb60f99da41f8ae233a53b8f59921b420ec0a5987e995a0e20c96d`.
- UI feedback: `Executed. Tx 59c686f69a…19655723 confirmed on ledger 6503085.`

So the UI button path was healthy; the recording harness was submitting the form prematurely. Product fix added: `renderMeta()` now pre-fills `#issuePayee` with the disclosed provider address from `/api/meta` when blank, so a judge who leaves the field untouched still gets a working end-to-end agent flow.

## 4. Final recording contract

`demo/record-final.mjs` triggers issue, agent execution, revocation, attack suite, and verification only through real UI buttons. Read-only API polling (`GET /api/mandates/:id`) is used solely to observe progress and retrieve the confirmed transaction hash. No `page.evaluate` POST triggers any payment.
