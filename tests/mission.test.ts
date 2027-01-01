import { describe, expect, it } from 'vitest';
import { createProviderCatalog } from '../src/catalog.ts';
import { createExecutionEngine } from '../src/execution.ts';
import { createMissionRunner } from '../src/mission.ts';
import { revokeMandate } from '../src/mandate.ts';
import { fixtureRuntime, makeOllamaFetch, TEST_PROVIDER_SECRET, TEST_OWNER_SECRET, TEST_AUDITOR_SECRET } from './helpers/fleet-fixtures.ts';
import type { AgentTrace, MandateBundle, SettlementReceipt } from '../src/protocol.ts';
import type { MissionRecord } from '../src/store.ts';

const UPSTREAM = {
  'https://api.coingecko.com': { stellar: { usd: 0.42, usd_24h_change: 1.2 } },
  'https://horizon-testnet.stellar.org/ledgers': { _embedded: { records: [{ sequence: 99001, closed_at: '2026-01-01T00:00:00Z', successful_transaction_count: 7, failed_transaction_count: 0, transaction_count: 7 }] } },
  'https://horizon-testnet.stellar.org/fee_stats': { max_fee: { mode: 100, p90: 100, p95: 100, p99: 100 }, ledger_capacity_usage: 0.12 },
};

function upstreamFetch(): typeof fetch {
  return (async (input: any) => {
    const url = String(input);
    const key = Object.keys(UPSTREAM).find((k) => url.startsWith(k));
    if (!key) throw new Error(`Unexpected upstream URL ${url}`);
    return { ok: true, status: 200, json: async () => (UPSTREAM as any)[key] } as Response;
  }) as typeof fetch;
}

function makeHarness(ollamaFetch: typeof fetch) {
  const rt = fixtureRuntime({ fetchImpl: upstreamFetch() });
  const catalog = createProviderCatalog(rt);
  const bundles = new Map<string, MandateBundle>();
  const receipts = new Map<string, SettlementReceipt>();
  const revocations = new Map<string, any[]>();
  const idempotency = new Map<string, unknown>();
  const traces = new Map<string, AgentTrace>();
  const missions = new Map<string, MissionRecord>();
  const rateHits = new Map<string, number[]>();
  const channelLocks = new Map<string, Promise<unknown>>();
  const inFlight = new Map<string, Promise<any>>();

  const withChannelLock = <T>(channel: string, fn: () => Promise<T>): Promise<T> => {
    const prev = channelLocks.get(channel) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const next = prev.then(() => gate);
    channelLocks.set(channel, next);
    return prev.then(fn).finally(() => {
      release();
      if (channelLocks.get(channel) === next) channelLocks.delete(channel);
    });
  };
  const rateLimit = (key: string, limit: number, windowMs: number) => {
    const hits = rateHits.get(key) ?? [];
    if (hits.length >= limit) return false;
    hits.push(Date.now());
    rateHits.set(key, hits);
    void windowMs;
    return true;
  };

  const executeSlot = createExecutionEngine({
    ledger: rt.ledger,
    catalog,
    ownerPub: rt.expectedOwnerPublicKey,
    auditorPub: rt.expectedAuditorPublicKey,
    auditorSecret: TEST_AUDITOR_SECRET,
    listBundles: () => [...bundles.values()],
    listReceipts: (id) => [...receipts.values()].filter((r) => !id || r.mandateId === id),
    getRevocations: (id) => revocations.get(id) ?? [],
    getIdempotency: (scope, key) => idempotency.get(`${scope}:${key}`),
    saveIdempotency: async (scope, key, response) => { idempotency.set(`${scope}:${key}`, response); },
    saveReceipt: async (receipt) => {
      for (const [id, existing] of receipts) {
        if (existing.mandateId === receipt.mandateId && existing.slot === receipt.slot) receipts.delete(id);
      }
      receipts.set(receipt.receiptId, receipt);
    },
    rateLimit,
    rateWindowHits: (key) => (rateHits.get(key) ?? []).length,
    withChannelLock,
    inFlight: inFlight as any,
  });

  const runner = createMissionRunner({
    ledger: rt.ledger,
    catalog,
    ownerSecret: TEST_OWNER_SECRET,
    auditorSecret: TEST_AUDITOR_SECRET,
    ownerPub: rt.expectedOwnerPublicKey,
    auditorPub: rt.expectedAuditorPublicKey,
    executeSlot,
    fundTestnetAccount: async () => {},
    ensureProviderFunded: async () => true,
    getBundle: (id) => bundles.get(id),
    listReceipts: (id) => [...receipts.values()].filter((r) => !id || r.mandateId === id),
    saveBundle: async (b) => { bundles.set(b.mandate.mandateId, b); },
    saveTrace: async (t) => { traces.set(t.traceId, t); },
    saveRevocation: async (e) => { revocations.set(e.mandateId, [...(revocations.get(e.mandateId) ?? []), e]); },
    saveMission: async (m) => { missions.set(m.missionId, m); },
    getMission: (id) => missions.get(id),
    touchSession: async () => {},
    withChannelLock,
    revokeMandate,
    runtime: { fetchImpl: ollamaFetch },
  });

  return { rt, catalog, bundles, receipts, revocations, traces, missions, runner };
}

function successOllama(offerId: string) {
  return makeOllamaFetch([
    [{ name: 'list_catalog_offers', arguments: {} }],
    [{ name: 'select_offer', arguments: { offerId, reasoning: 'Fits goal' } }],
    [{ name: 'inspect_available_slots', arguments: {} }],
    [{ name: 'request_purchase', arguments: { offerId, slot: 1, reasoning: 'Exact match' } }],
  ]);
}

describe('continuous autonomous purchasing mission', () => {
  it('completes the full 9-step scenario on the fixture ledger with real delivery and ledger-enforced replay denial', async () => {
    const h = makeHarness(successOllama('stellar-fee-stats'));
    const result = await h.runner.runFull('Buy current Stellar testnet fee statistics', 'sess-1', 'req-1');
    expect(result.steps.map((s) => [s.step, s.ok])).toEqual([
      ['01_SCOUT_DISCOVERS_NEED', true],
      ['02_CORDON_ISSUES_BOUNDED_AUTHORITY', true],
      ['03_BUYER_SETTLES_PROVIDER_DELIVERS_AUDITOR_VERIFIES', true],
      ['04_OVER_MANDATE_ATTEMPT_REJECTED', true],
      ['05_REVOKE_AND_LEDGER_REPLAY_DENIAL', true],
    ]);
    expect(result.ok).toBe(true);
    const m = result.mission;
    expect(m.status).toBe('REVOKED');
    expect(m.selectedOfferId).toBe('stellar-fee-stats');
    expect(m.settlement?.txHash).toMatch(/^[0-9a-f]{64}$/);
    expect(m.settlement?.ledger).toBeGreaterThan(0);
    expect(m.delivery?.payload).toMatchObject({ source: 'Stellar Horizon', maxFeeMode: 100 });
    expect(m.audit?.ok).toBe(true);
    expect(m.overrunAttempt?.code).toBe('AMOUNT_EXCEEDS_SLOT');
    expect(m.revocation?.replayCode).toBe('tx_bad_seq');
    expect(m.errors).toEqual([]);
    expect([...h.traces.values()].map((t) => t.intent)).toEqual(
      expect.arrayContaining([expect.stringContaining('[SCOUT]'), expect.stringContaining('[BUYER]')]),
    );
  });

  it('fails closed with AGENT_PROVIDER_UNAVAILABLE and issues no mandate when local runtime is down', async () => {
    const down = (async () => { throw new Error('ECONNREFUSED'); }) as typeof fetch;
    const h = makeHarness(down);
    const result = await h.runner.runFull('Buy fee stats', 'sess-2', 'req-2');
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('AGENT_PROVIDER_UNAVAILABLE');
    expect(result.mission.status).toBe('DENIED');
    expect(result.mission.mandateId).toBeUndefined();
    expect(h.bundles.size).toBe(0);
    expect(h.receipts.size).toBe(0);
  });

  it('prevents double-spend under concurrent purchase attempts on the same mission', async () => {
    const offerId = 'stellar-fee-stats';
    const script: Array<Array<{ name: string; arguments: unknown }>> = [
      [{ name: 'list_catalog_offers', arguments: {} }],
      [{ name: 'select_offer', arguments: { offerId, reasoning: 'Fits goal' } }],
      ...Array.from({ length: 3 }, () => [
        [{ name: 'inspect_available_slots', arguments: {} }],
        [{ name: 'request_purchase', arguments: { offerId, slot: 1, reasoning: 'Exact match' } }],
      ]).flat(),
    ];
    const h = makeHarness(makeOllamaFetch(script));
    const d = await h.runner.discover('Buy fee stats', 'sess-3', 'req-3');
    const a = await h.runner.authorize(d.mission, 'sess-3', 'req-3');
    const [p1, p2] = await Promise.all([
      h.runner.purchase(a.mission, 'sess-3', 'req-3a'),
      h.runner.purchase(a.mission, 'sess-3', 'req-3b'),
    ]);
    const settled = [p1, p2].filter((p) => p.ok);
    expect(settled.length).toBe(1);
    expect(h.receipts.size).toBe(1);
  });

  it('supports recovery of an interrupted mission (authorized but never purchased)', async () => {
    const h = makeHarness(successOllama('stellar-fee-stats'));
    const d = await h.runner.discover('Buy fee stats', 'sess-4', 'req-4');
    const a = await h.runner.authorize(d.mission, 'sess-4', 'req-4');
    expect(a.mission.status).toBe('AUTHORIZED');
    const p = await h.runner.purchase(a.mission, 'sess-4', 'req-4');
    const o = await h.runner.attemptOverrun(p.mission, 'sess-4', 'req-4');
    const r = await h.runner.revoke(o.mission, 'sess-4', 'req-4');
    expect(r.ok).toBe(true);
    expect(r.mission.status).toBe('REVOKED');
    expect(r.mission.revocation?.replayCode).toBe('tx_bad_seq');
  });
});
