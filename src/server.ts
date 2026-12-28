import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { join, extname } from 'node:path';
import { Hono } from 'hono';
import { cors } from 'hono/cors';
import {
  issueMandate,
  toAgentCapability,
  verifyMandateSignature,
  parseEnvelope,
  revokeTree,
  revokeMandate,
} from './mandate.ts';
import { evaluateRequest } from './policy.ts';
import { StellarTestnetAdapter, FixtureLedgerAdapter } from './ledger.ts';
import { buildReceipt } from './receipts.ts';
import { verifyReceipt } from './verifier.ts';
import { reconcileMandate } from './reconcile.ts';
import { runAttackSuite } from './attacks.ts';
import { planPurchase } from './agents.ts';
import {
  saveBundle, getBundle, listBundles, publicBundleView,
  saveReceipt, getReceipt, listReceipts, saveRevocation, getRevocations, flush,
} from './store.ts';
import type {
  MandateBundle, SettlementReceipt, AgentCapability, Mandate,
} from './protocol.ts';
import { PORT, HORIZON_URL, OLLAMA_URL, OLLAMA_MODEL, AUDITOR_SECRET } from './config.ts';
import { generateKeyPair } from './keys.ts';
import { deriveAuditorPublicKey } from './receipts.ts';
import { Keypair } from '@stellar/stellar-sdk';

const ledger = PORT ? (process.env.CORDON_MODE === 'fixture' ? new FixtureLedgerAdapter() : new StellarTestnetAdapter(HORIZON_URL)) : new StellarTestnetAdapter(HORIZON_URL);
let AUDITOR_PUB = '';
deriveAuditorPublicKey(AUDITOR_SECRET).then((pk) => { AUDITOR_PUB = pk; });

const app = new Hono();
app.use('*', cors());

function json(c: any, obj: unknown, status = 200) {
  return c.json(obj, status);
}

app.get('/api/health', (c) => {
  let nM = 0, nR = 0;
  try { nM = listBundles().length; } catch {}
  try { nR = listReceipts().length; } catch {}
  return json(c, { status: 'ok', mode: ledger.network, horizon: HORIZON_URL, mandates: nM, receipts: nR });
});

app.get('/api/meta', (c) => {
  return json(c, {
    name: 'Cordon',
    tagline: 'Sequence-fenced spending mandates for autonomous agents on Stellar',
    mode: ledger.network,
    horizon: HORIZON_URL,
    auditorPublicKey: AUDITOR_PUB,
    policyOrder: ['MANDATE_SIGNATURE','EXPIRY','CHANNEL_FENCE','SLOT_RANGE','SLOT_UNUSED','PAYEE_ALLOWED','AMOUNT_MATCH','ENVELOPE_INTEGRITY','COMMITMENT_BIND','PARENT_ACTIVE','RATE_LIMIT'],
    features: ['sequence-fenced-mandates','keyless-agent-capability','onchain-bumpsequence-revoke','canonical-receipts','independent-verifier','security-lab','ollama-planner'],
    honestNote: 'Testnet only. Testnet XLM has no monetary value. Owner key custody is simplified (disclosed/ephemeral testnet keys).',
  });
});

app.get('/api/mandates', async (c) => {
  const out: any[] = [];
  for (const b of listBundles()) {
    let rec: any;
    try { rec = await reconcileMandate(b.mandate, ledger); } catch { rec = undefined; }
    out.push({ mandateId: b.mandate.mandateId, label: b.mandate.label, channel: b.mandate.channel, payer: b.mandate.payer, windowSize: b.mandate.windowSize, maxTime: b.mandate.maxTime, createdAt: b.mandate.createdAt, mode: b.mode, reconciliation: rec });
  }
  return json(c, out);
});

app.post('/api/mandates', async (c) => {
  const body = await c.req.json<{
    label?: string; payer?: string; payees?: string[]; amountsStroops?: string[]; expiresAt?: string; parentMandateId?: string; createFunding?: boolean;
  }>();
  const { label, payer, payees, amountsStroops, expiresAt, parentMandateId, createFunding } = body;

  if (!amountsStroops || !amountsStroops.length || amountsStroops.length > 16) {
    return json(c, { ok: false, code: 'AMOUNT_EXCEEDS_SLOT', message: 'Provide 1-16 amountsStroops' }, 400);
  }
  if (!expiresAt) return json(c, { ok: false, code: 'MANDATE_EXPIRED', message: 'expiresAt required' }, 400);

  const channelKp = Keypair.random();
  const payerKp = Keypair.random();
  let funding: { status: string; txHash?: string; error?: string } = { status: 'skipped' };

  if (createFunding !== false && ledger.network === 'stellar-testnet') {
    try {
      await Promise.all([
        fetch(`https://friendbot.stellar.org?addr=${channelKp.publicKey()}`),
        fetch(`https://friendbot.stellar.org?addr=${payerKp.publicKey()}`),
      ]);
      funding = { status: 'friendbot-funded' };
    } catch (e) {
      funding = { status: 'friendbot-failed', error: String(e) };
    }
  }

  const channelSecret = channelKp.secret();
  const payerSecret = payerKp.secret();
  const ownerSecret = generateKeyPair().secretKey;

  const bundle = await issueMandate(
    { label: label ?? 'untitled', payer: payerKp.publicKey(), payees: payees ?? [payerKp.publicKey()], asset: 'XLM', amountsStroops, expiresAt, parentMandateId },
    { channelSecret, payerSecret, ownerSecret },
    ledger,
    { now: Date.now(), policySigner: { publicKey: channelKp.publicKey(), secretKey: ownerSecret } },
  );

  await saveBundle(bundle);
  return json(c, { ok: true, ...publicBundleView(bundle), channelPublic: bundle.mandate.channel, payerPublic: bundle.mandate.payer, funding });
});

app.get('/api/mandates/:id', async (c) => {
  const id = c.req.param('id');
  const bundle = getBundle(id);
  if (!bundle) return json(c, { ok: false, code: 'MANDATE_NOT_FOUND', message: 'Mandate not found' }, 404);
  let recon: any;
  try { recon = await reconcileMandate(bundle.mandate, ledger); } catch { recon = undefined; }
  const receipts = listReceipts(id);
  const revocations = getRevocations(id);
  return json(c, { ok: true, ...publicBundleView(bundle), channelPublic: bundle.mandate.channel, payerPublic: bundle.mandate.payer, reconciliation: recon, receipts, revocations });
});

app.post('/api/mandates/:id/execute', async (c) => {
  const id = c.req.param('id');
  const body = await c.req.json<{
    slot?: number; requestedAmountStroops?: string; requestedDestination?: string; resource?: any; usePlanner?: boolean; goal?: string;
  }>();
  const { slot, requestedAmountStroops, requestedDestination, resource, usePlanner, goal } = body;
  const bundle = getBundle(id);
  if (!bundle) return json(c, { ok: false, code: 'MANDATE_NOT_FOUND', message: 'Mandate not found' }, 404);

  let ai_generated = false;
  let plannerResult: any = undefined;
  let useSlot = slot;
  let useAmount = requestedAmountStroops;
  let useDest = requestedDestination;

  if (usePlanner) {
    const cap = toAgentCapability(bundle);
    const used = listReceipts(id).map((r) => r.slot);
    plannerResult = await planPurchase(cap, goal ?? bundle.mandate.label, { usedSlots: used, mode: 'ollama' });
    ai_generated = plannerResult.ai_generated;
    if (plannerResult.proposal.action === 'refuse') {
      return json(c, { ok: false, code: 'SLOT_OUT_OF_RANGE', message: plannerResult.proposal.reasoning, ai_generated, planner: plannerResult }, 400);
    }
    useSlot = plannerResult.proposal.slot ?? 1;
    useAmount = plannerResult.proposal.amountStroops ?? undefined;
    useDest = plannerResult.proposal.destination ?? undefined;
  }

  if (useSlot == null) return json(c, { ok: false, code: 'SLOT_OUT_OF_RANGE', message: 'slot required' }, 400);

  const channelSeq = await ledger.loadAccountSequence(bundle.mandate.channel);
  const usedSlots = listReceipts(id).map((r) => r.slot);
  const decision = evaluateRequest({
    capability: toAgentCapability(bundle),
    slot: useSlot,
    requestedAmountStroops: useAmount,
    requestedDestination: useDest,
    now: Math.floor(Date.now() / 1000),
    channelSequence: channelSeq,
    usedSlots,
  });

  if (!decision.ok) {
    return json(c, { ok: false, rejection: decision, ai_generated, planner: plannerResult }, 400);
  }

  let res: { hash: string; ledger: number };
  try {
    res = await ledger.submitEnvelope(decision.envelopeXdr);
  } catch (e) {
    return json(c, { ok: false, code: 'NETWORK_ERROR', message: e instanceof Error ? e.message : String(e), rejection: decision }, 502);
  }

  const receipt = await buildReceipt({ mandate: bundle.mandate, slot: decision.slot, txHash: res.hash, ledger: res.ledger, resource: resource ?? { kind: 'api', digest: 'sha256:demo' }, auditorSecret: AUDITOR_SECRET });
  const verification = await verifyReceipt(receipt, bundle.mandate, ledger);
  await saveReceipt(receipt);

  return json(c, { ok: true, receipt, verification, ai_generated, planner: plannerResult, txHash: res.hash, ledger: res.ledger });
});

app.post('/api/mandates/:id/revoke', async (c) => {
  const id = c.req.param('id');
  const body = await c.req.json<{ cascade?: boolean }>();
  const { cascade } = body;
  const bundle = getBundle(id);
  if (!bundle) return json(c, { ok: false, code: 'MANDATE_NOT_FOUND', message: 'Mandate not found' }, 404);

  const entries: Array<{ channel: string; channelSecret: string; bumpTo: string }> = [];
  const baseSeq = BigInt(bundle.mandate.baseSeq);
  const bumpTo = (baseSeq + BigInt(bundle.mandate.windowSize)).toString();
  entries.push({ channel: bundle.mandate.channel, channelSecret: bundle.channelSecret!, bumpTo });

  if (cascade) {
    const children = listBundles().filter((b) => (b as any).mandate?.parentMandateId === id);
    for (const child of children) {
      const cb = getBundle(child.mandate.mandateId);
      if (cb) entries.push({ channel: cb.mandate.channel, channelSecret: cb.channelSecret!, bumpTo: (BigInt(cb.mandate.baseSeq) + BigInt(cb.mandate.windowSize)).toString() });
    }
  }

  let rev: { hash: string; ledger: number };
  try {
    rev = entries.length === 1
      ? await revokeMandate(entries[0].channel, entries[0].channelSecret, entries[0].bumpTo, ledger)
      : await revokeTree(entries, ledger);
  } catch (e) {
    return json(c, { ok: false, code: 'NETWORK_ERROR', message: e instanceof Error ? e.message : String(e) }, 502);
  }

  await saveRevocation({ mandateId: id, txHash: rev.hash, ledger: rev.ledger, createdAt: new Date().toISOString() });
  let recon: any;
  try { recon = await reconcileMandate(bundle.mandate, ledger); } catch { recon = undefined; }
  return json(c, { ok: true, revocations: [{ mandateId: id, txHash: rev.hash, ledger: rev.ledger }], reconciliation: recon });
});

app.post('/api/mandates/:id/attack', async (c) => {
  const id = c.req.param('id');
  const bundle = getBundle(id);
  if (!bundle) return json(c, { ok: false, code: 'MANDATE_NOT_FOUND', message: 'Mandate not found' }, 404);
  const report = await runAttackSuite({ capability: toAgentCapability(bundle), bundle, ledger, receipts: listReceipts(id), now: Date.now(), allowTestnetReplay: false });
  return json(c, report);
});

app.post('/api/verify', async (c) => {
  const body = await c.req.json<{ receipt?: SettlementReceipt; mandateId?: string }>();
  const { receipt, mandateId } = body;
  if (!receipt) return json(c, { ok: false, code: 'RECEIPT_TAMPERED', message: 'receipt required' }, 400);
  let mandate: Mandate;
  if (mandateId) {
    const b = getBundle(mandateId);
    if (!b) return json(c, { ok: false, code: 'RECEIPT_TAMPERED', message: 'mandate not found' }, 404);
    mandate = b.mandate;
  } else {
    mandate = receipt as unknown as Mandate;
  }
  const result = await verifyReceipt(receipt, mandate, ledger);
  return json(c, result);
});

app.get('/api/receipts', async (c) => {
  return json(c, listReceipts());
});

const WEB_DIR = join(process.cwd(), 'src', 'web');

app.get('*', async (c) => {
  const p = c.req.path;
  if (p.startsWith('/api/')) return json(c, { ok: false, code: 'NOT_FOUND', message: 'Not found' }, 404);
  const filePath = join(WEB_DIR, p === '/' ? 'index.html' : p.slice(1));
  try {
    const content = await readFile(filePath);
    const mime: Record<string, string> = { '.html': 'text/html', '.js': 'application/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png' };
    return new Response(content, { headers: { 'Content-Type': mime[extname(filePath).toLowerCase()] ?? 'application/octet-stream' } });
  } catch {
    return json(c, { ok: false, code: 'NOT_FOUND', message: 'Not found' }, 404);
  }
});

function toNodeRequest(req: any): Request {
  const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(req.headers ?? {})) {
    if (v !== undefined) headers[k] = Array.isArray(v) ? v.join(', ') : String(v);
  }
  return new Request(url.toString(), {
    method: req.method ?? 'GET',
    headers,
    duplex: 'half' as any,
    body: (req.method === 'GET' || req.method === 'HEAD') ? null : (req as any),
  } as RequestInit);
}

async function respond(res: any, response: Response) {
  const headers: Record<string, string> = {};
  response.headers.forEach((v, k) => { headers[k] = v; });
  res.writeHead(response.status, headers);
  const body = await response.arrayBuffer();
  res.end(Buffer.from(body));
}

const server = createServer(async (req, res) => {
  try {
    const response: Response = await app.fetch(toNodeRequest(req));
    await respond(res, response);
  } catch (err: any) {
    if (res.writableEnded) return;
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: false, code: 'NETWORK_ERROR', message: String(err) }));
  }
});

const port = PORT ?? 8787;
server.listen(port, () => {
  console.log(`Cordon API listening on http://127.0.0.1:${port} (mode=${ledger.network})`);
});

process.on('SIGTERM', async () => { await flush(); server.close(); process.exit(0); });
process.on('SIGINT', async () => { await flush(); server.close(); process.exit(0); });

export { app, ledger };
