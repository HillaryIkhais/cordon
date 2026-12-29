import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { canonicalJson, sha256Hex } from '../src/hash.ts';
import { verifyObject } from '../src/keys.ts';
import type { DeliveryReceipt } from '../src/protocol.ts';

const BASE = process.env.CORDON_URL ?? 'http://127.0.0.1:8787';
const GOAL = 'Fetch the live XLM/USD market snapshot using an available offer and permitted slot';

class Client {
  private cookie = '';
  async call<T = any>(method: string, urlPath: string, body?: unknown): Promise<{ status: number; body: T }> {
    const t0 = Date.now();
    const res = await fetch(`${BASE}${urlPath}`, {
      method,
      headers: {
        ...(body ? { 'Content-Type': 'application/json' } : {}),
        ...(this.cookie ? { Cookie: this.cookie } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(180_000),
    });
    const setCookie = res.headers.get('set-cookie');
    if (setCookie) this.cookie = setCookie.split(';')[0];
    const json: any = await res.json();
    process.stdout.write(`[e2e] ${method} ${urlPath} → ${res.status} (${Date.now() - t0}ms)\n`);
    return { status: res.status, body: json as T };
  }
}

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(`E2E ASSERTION FAILED: ${msg}`);
}

async function main() {
  const c = new Client();
  const outDir = path.join(process.cwd(), 'evidence', 'live');
  await fs.mkdir(outDir, { recursive: true });

  const health = await c.call('GET', '/api/health');
  assert(health.status === 200 && health.body.status === 'ok', 'health ok');
  assert(health.body.mode === 'stellar-testnet' && health.body.horizonReachable, 'horizon reachable on testnet');
  assert(health.body.modelAvailable, 'local Ollama model available');
  assert(health.body.providerAccountFunded, 'provider receiving account funded');
  assert(health.body.distinctSigningIdentities, 'distinct signing identities');

  const meta = await c.call('GET', '/api/meta');
  const providerAddress = meta.body.identities.providerStellarAddress;
  assert(typeof providerAddress === 'string' && /^G[A-Z2-7]{55}$/.test(providerAddress), 'provider address valid');

  const mandateRes = await c.call('POST', '/api/mandates', {
    label: 'live-e2e-agent-purchase',
    amountsStroops: ['20000'], // 0.002 XLM testnet only
    payees: [providerAddress],
    expiresAt: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
    createFunding: true,
  });
  assert(mandateRes.status === 200 && mandateRes.body.ok, `mandate issued: ${JSON.stringify(mandateRes.body)}`);
  const mandateId: string = mandateRes.body.mandateId;
  assert(/^[0-9a-f]{64}$/.test(mandateId), 'mandateId format');

  const idem = createHash('sha256').update(`e2e:${mandateId}:${Date.now()}`).digest('hex');
  const run = await c.call('POST', '/api/agent/run', {
    mandateId, goal: GOAL, execute: true, idempotencyKey: idem,
  });
  assert(run.status === 200 && run.body.ok, `agent run delivered: ${JSON.stringify({ status: run.status, code: run.body.code, message: run.body.message })}`);
  assert(run.body.status === 'DELIVERED_AND_VERIFIED', 'status DELIVERED_AND_VERIFIED');
  assert(run.body.ai_generated === true && run.body.executionMode === 'ai_tool_call', 'AI tool-call execution');
  assert(run.body.verification?.ok === true && run.body.verification.errors.length === 0, 'independent receipt verification passed');
  assert(/^[0-9a-f]{64}$/.test(run.body.txHash), 'real Stellar tx hash');
  assert(typeof run.body.ledger === 'number' && run.body.ledger > 0, 'real Stellar ledger');

  const trace = run.body.trace;
  assert(trace.aiGenerated === true && typeof trace.modelDigest === 'string', 'trace has model digest');
  const toolNames = trace.toolCalls.map((t: any) => t.tool);
  assert(toolNames.includes('list_offers') && toolNames.includes('inspect_available_slots') && toolNames.includes('request_purchase'), 'native tool call sequence');
  assert(trace.toolCalls.every((t: any) => !JSON.stringify(t.input).includes('secret')), 'no secrets in tool inputs');

  const delivery = run.body.delivery;
  const d: DeliveryReceipt = delivery.receipt;
  const { providerSignature, deliveryId, ...signedCore } = d;
  assert(verifyObject(signedCore, providerSignature, d.providerPublicKey), 'delivery receipt signature valid');
  assert(sha256Hex(Buffer.from(canonicalJson(signedCore), 'utf8')) === deliveryId, 'deliveryId recomputes from signed core');
  assert(sha256Hex(Buffer.from(canonicalJson(delivery.payload), 'utf8')) === d.digest, 'payload digest matches delivery receipt');
  assert(run.body.receipt.resource.digest === delivery.canonicalBytesHash, 'settlement receipt bound to delivered payload digest');
  assert(delivery.payload.source === 'CoinGecko' && typeof delivery.payload.priceUsd === 'number', 'live CoinGecko market data delivered');

  const verifyRes = await c.call('POST', '/api/verify', { receipt: run.body.receipt, mandateId });
  assert(verifyRes.status === 200 && verifyRes.body.ok, 'independent /api/verify passed');

  const attackRes = await c.call('POST', `/api/mandates/${mandateId}/attack`, {});
  assert(attackRes.status === 200, 'attack suite ran');
  assert(
    attackRes.body.executedCount === 12 && attackRes.body.blockedCount === 12 &&
    attackRes.body.failedCount === 0 && attackRes.body.errorCount === 0 &&
    attackRes.body.skippedCount === 1,
    `attack suite 12/12 blocked, 1 honestly skipped; got ${JSON.stringify({ total: attackRes.body.total, executed: attackRes.body.executedCount, blocked: attackRes.body.blockedCount, failed: attackRes.body.failedCount, errors: attackRes.body.errorCount, skipped: attackRes.body.skippedCount, nonBlocked: attackRes.body.attacks.filter((a: any) => a.status !== 'EXECUTED_AND_BLOCKED') })}`,
  );

  const revoke = await c.call('POST', `/api/mandates/${mandateId}/revoke`, { cascade: true, idempotencyKey: `revoke-${idem}` });
  assert(revoke.status === 200 && revoke.body.ok && /^[0-9a-f]{64}$/.test(revoke.body.revocations[0].txHash), 'on-chain revocation confirmed');

  const afterRevoke = await c.call('POST', '/api/agent/run', {
    mandateId, goal: GOAL, execute: true, idempotencyKey: `post-${idem}`,
  });
  assert(afterRevoke.body.ok === false && afterRevoke.body.status !== 'DELIVERED_AND_VERIFIED', 'post-revocation agent cannot spend');
  assert(!afterRevoke.body.txHash, 'no settlement after revocation');

  const detail = await c.call('GET', `/api/mandates/${mandateId}`);
  assert(detail.status === 200 && detail.body.reconciliation?.totals?.SETTLED === 1, 'reconciliation confirms exactly 1 settled slot');

  const report = {
    executedAt: new Date().toISOString(),
    baseUrl: BASE,
    network: health.body.mode,
    identities: meta.body.identities,
    mandateId,
    goal: GOAL,
    settlement: {
      txHash: run.body.txHash,
      ledger: run.body.ledger,
      verificationChecks: run.body.verification.checks.length,
      verificationOk: run.body.verification.ok,
      receiptDigest: run.body.receipt.resource.digest,
    },
    agentTrace: {
      status: trace.status,
      model: trace.model,
      modelDigest: trace.modelDigest,
      toolCalls: trace.toolCalls.map((t: any) => ({ tool: t.tool, policyDecision: t.policyDecision, latencyMs: t.latencyMs })),
      stages: trace.stages,
    },
    delivery: {
      offering: delivery.offerId,
      sourceAttribution: delivery.sourceAttribution,
      canonicalBytesHash: delivery.canonicalBytesHash,
      payload: delivery.payload,
      receipt: d,
    },
    attackSummary: {
      total: attackRes.body.total,
      executedCount: attackRes.body.executedCount,
      blockedCount: attackRes.body.blockedCount,
      failedCount: attackRes.body.failedCount,
      skippedCount: attackRes.body.skippedCount,
      errorCount: attackRes.body.errorCount,
    },
    revocation: revoke.body.revocations[0],
    postRevocation: { status: afterRevoke.body.status, code: afterRevoke.body.rejection?.code, spent: false },
    reconciliation: detail.body.reconciliation,
  };
  await fs.writeFile(path.join(outDir, 'e2e-report.json'), JSON.stringify(report, null, 2));
  console.log('E2E COMPLETE');
  console.log(JSON.stringify({
    mandateId,
    txHash: run.body.txHash,
    ledger: run.body.ledger,
    model: trace.model,
    toolCalls: toolNames,
    priceUsd: delivery.payload.priceUsd,
    deliveryDigest: d.digest,
    attacks: report.attackSummary,
    revocationHash: report.revocation.txHash,
    postRevocation: report.postRevocation,
    reconciliation: detail.body.reconciliation.totals,
  }, null, 2));
}

main().catch((e) => { console.error(e); process.exitCode = 1; });
