import { createServer } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const tmpData = mkdtempSync(join(tmpdir(), 'cordon-mission-api-'));
let mockServer: any;
let base: string;
let app: any;

const chatScript: Array<Array<{ name: string; arguments: unknown }>> = [
  [{ name: 'list_catalog_offers', arguments: {} }],
  [{ name: 'select_offer', arguments: { offerId: 'xlm-usd-market-snapshot', reasoning: 'Goal needs live XLM price' } }],
  [{ name: 'inspect_available_slots', arguments: {} }],
  [{ name: 'request_purchase', arguments: { offerId: 'xlm-usd-market-snapshot', slot: 1, reasoning: 'Exact match' } }],
];
let chatStep = 0;

beforeAll(async () => {
  mockServer = createServer(async (req, res) => {
    const url = req.url ?? '/';
    res.setHeader('Content-Type', 'application/json');
    if (url === '/api/tags') {
      res.end(JSON.stringify({ models: [{ name: 'llama3.2:latest', digest: 'sha256:test' }] }));
      return;
    }
    if (url === '/api/chat') {
      const calls = chatScript[chatStep++] ?? [];
      res.end(JSON.stringify({ message: { content: '', tool_calls: calls.map((c) => ({ function: { name: c.name, arguments: JSON.stringify(c.arguments) } })) } }));
      return;
    }
    if (url.startsWith('/upstream/price')) {
      res.end(JSON.stringify({ stellar: { usd: 0.42, usd_24h_change: 1.5 } }));
      return;
    }
    if (url.startsWith('/horizon/ledgers')) {
      res.end(JSON.stringify({ _embedded: { records: [{ sequence: 99001, closed_at: '2026-01-01T00:00:00Z', successful_transaction_count: 7, failed_transaction_count: 0, transaction_count: 7 }] } }));
      return;
    }
    if (url.startsWith('/horizon/fee_stats')) {
      res.end(JSON.stringify({ max_fee: { mode: 100 }, ledger_capacity_usage: 0.1 }));
      return;
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ error: 'not found' }));
  });
  await new Promise<void>((r) => mockServer.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${mockServer.address().port}`;
  process.env.CORDON_MODE = 'fixture';
  process.env.CORDON_DATA_DIR = tmpData;
  process.env.CORDON_HORIZON = `${base}/horizon`;
  process.env.CORDON_MARKET_URL = `${base}/upstream/price`;
  process.env.OLLAMA_URL = base;
  ({ app } = await import('../src/server.ts'));
});

afterAll(async () => {
  await new Promise<void>((r) => mockServer.close(() => r()));
  rmSync(tmpData, { recursive: true, force: true });
});

describe('mission HTTP API', () => {
  it('runs the complete purchasing scenario over real routes and persists shared state', async () => {
    const run = await app.request('/api/mission/run', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ goal: 'Get the live XLM/USD price snapshot' }),
    });
    const body: any = await run.json();
    expect(run.status, JSON.stringify(body.error ?? body)).toBe(200);
    expect(body.steps.map((s: any) => [s.step, s.ok])).toEqual([
      ['01_SCOUT_DISCOVERS_NEED', true],
      ['02_CORDON_ISSUES_BOUNDED_AUTHORITY', true],
      ['03_BUYER_SETTLES_PROVIDER_DELIVERS_AUDITOR_VERIFIES', true],
      ['04_OVER_MANDATE_ATTEMPT_REJECTED', true],
      ['05_REVOKE_AND_LEDGER_REPLAY_DENIAL', true],
    ]);
    expect(body.mission.delivery.payload).toMatchObject({ source: 'CoinGecko', priceUsd: 0.42 });
    expect(body.mission.audit.ok).toBe(true);
    expect(body.mission.overrunAttempt.code).toBe('AMOUNT_EXCEEDS_SLOT');
    expect(body.mission.revocation.replayCode).toBe('tx_bad_seq');
    expect(body.traces.length).toBeGreaterThanOrEqual(2);

    const cookie = run.headers.get('set-cookie')?.split(';')[0];
    const detail = await app.request(`/api/mission/${body.mission.missionId}`, { headers: { Cookie: cookie ?? '' } });
    expect(detail.status).toBe(200);
    const detailBody: any = await detail.json();
    expect(detailBody.mission.status).toBe('REVOKED');

    const list = await app.request('/api/missions', { headers: { Cookie: cookie ?? '' } });
    expect((await list.json() as any).missions.length).toBeGreaterThanOrEqual(1);

    const meta = await app.request('/api/meta');
    const metaBody: any = await meta.json();
    expect(metaBody.tagline).toBe('Give AI agents purchasing power. Not control of your money.');
    expect(metaBody.identities.catalogProviders.length).toBe(3);
  });
});
