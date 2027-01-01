import { createServer } from 'node:http';
import { readFile, stat, mkdir, writeFile, unlink } from 'node:fs/promises';
import { randomUUID, randomBytes } from 'node:crypto';
import { join, extname } from 'node:path';
import { Hono } from 'hono';
import { z } from 'zod';
import {
  issueMandate,
  toAgentCapability,
  revokeTree,
  revokeMandate,
  planCascadeRevocations,
  ancestorChain,
  validateDelegation,
  verifyAncestorsAtExecution,
} from './mandate.ts';
import { evaluateRequest } from './policy.ts';
import { StellarTestnetAdapter, FixtureLedgerAdapter } from './ledger.ts';
import { buildReceipt } from './receipts.ts';
import { verifyReceipt } from './verifier.ts';
import { reconcileMandate } from './reconcile.ts';
import { runAttackSuite } from './attacks.ts';
import { getOllamaModelDigest, runAgentWorkflow } from './agents.ts';
import { createProviderCatalog } from './catalog.ts';
import { createExecutionEngine, ExecuteBodySchema } from './execution.ts';
import type { ExecOutcome } from './execution.ts';
import { createMissionRunner } from './mission.ts';
import {
  initStore, storeState, saveBundle, getBundle, listBundles, listBundlesForSession, publicBundleView,
  saveReceipt, getReceipt, listReceipts, saveRevocation, getRevocations,
  saveIdempotency, getIdempotency, saveTrace, listTracesForSession, getSession as getSessionRecord, listSessionIds, touchSession, flush, DATA_KEY_EPHEMERAL,
  saveAllocation, getAllocation, listAllocations, deleteAllocation,
  saveMission, getMission, listMissionsForSession,
} from './store.ts';
import type { AllocationRecord, MissionRecord } from './store.ts';
import type { MandateBundle, SettlementReceipt, AgentCapability, Mandate } from './protocol.ts';
import {
  PORT, HORIZON_URL, OLLAMA_URL, OLLAMA_MODEL,
  OWNER_SECRET, AUDITOR_SECRET, PROVIDER_SIGNING_SECRET,
  MAX_BODY_BYTES, MAX_ATOMIC_REVOKE_OPS,
} from './config.ts';
import { publicKeyFromSeed, assertDistinctIdentities } from './keys.ts';

const OWNER_PUB = publicKeyFromSeed(OWNER_SECRET);
const AUDITOR_PUB = publicKeyFromSeed(AUDITOR_SECRET);
const PROVIDER_PUB = publicKeyFromSeed(PROVIDER_SIGNING_SECRET);

export const ledger = process.env.CORDON_MODE === 'fixture'
  ? new FixtureLedgerAdapter()
  : new StellarTestnetAdapter(HORIZON_URL);

export const catalog = createProviderCatalog({
  ledger,
  expectedAuditorPublicKey: AUDITOR_PUB,
  expectedOwnerPublicKey: OWNER_PUB,
});
assertDistinctIdentities({
  owner: OWNER_PUB,
  auditor: AUDITOR_PUB,
  ...Object.fromEntries(catalog.providers.map((p) => [p.providerId, p.providerPublicKey])),
});
const primaryProvider = catalog.providers[0];

const app = new Hono<any>();

// No wildcard CORS. Same-origin policy enforced on mutating requests.
const rateWindows = new Map<string, number[]>();
const channelLocks = new Map<string, Promise<unknown>>();
const allocationLocks = new Set<string>(); // process-local guard; persistent allocation records are the cross-restart source of truth
const inFlight = new Map<string, Promise<ExecOutcome>>();
const DATA_DIR_PATH = process.env.CORDON_DATA_DIR ?? join(process.cwd(), 'data');
const ALLOC_LOCK_DIR = join(DATA_DIR_PATH, 'locks');

async function acquireAllocationFileLock(parentMandateId: string, timeoutMs = 15_000): Promise<() => Promise<void>> {
  await mkdir(ALLOC_LOCK_DIR, { recursive: true });
  const lockPath = join(ALLOC_LOCK_DIR, `alloc-${parentMandateId}.lock`);
  const start = Date.now();
  while (true) {
    try {
      await writeFile(lockPath, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }), { flag: 'wx' });
      return async () => { await unlink(lockPath).catch(() => {}); };
    } catch (e: any) {
      if (e?.code !== 'EEXIST') throw e;
      // stale lock breaker
      try {
        const st = await stat(lockPath);
        if (Date.now() - st.mtimeMs > 60_000) {
          await unlink(lockPath).catch(() => {});
          continue;
        }
      } catch {}
      if (Date.now() - start > timeoutMs) {
        throw new Error('Timed out waiting for parent allocation lock');
      }
      await new Promise((r) => setTimeout(r, 250));
    }
  }
}

function withChannelLock<T>(channel: string, fn: () => Promise<T>): Promise<T> {
  const prev = channelLocks.get(channel) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const next = prev.then(() => gate);
  channelLocks.set(channel, next);
  return prev.then(fn).finally(() => {
    release();
    if (channelLocks.get(channel) === next) channelLocks.delete(channel);
  });
}

function rateLimit(key: string, limit: number, windowMs: number): boolean {
  const now = Date.now();
  const hits = (rateWindows.get(key) ?? []).filter((t) => now - t < windowMs);
  if (hits.length >= limit) {
    rateWindows.set(key, hits);
    return false;
  }
  hits.push(now);
  rateWindows.set(key, hits);
  return true;
}

export const executeSlot = createExecutionEngine({
  ledger,
  catalog,
  ownerPub: OWNER_PUB,
  auditorPub: AUDITOR_PUB,
  auditorSecret: AUDITOR_SECRET,
  listBundles,
  listReceipts,
  getRevocations: (id) => getRevocations(id) as any[],
  getIdempotency,
  saveIdempotency,
  saveReceipt,
  rateLimit,
  rateWindowHits: (key, windowMs) => (rateWindows.get(key) ?? []).filter((t) => Date.now() - t < windowMs).length,
  withChannelLock,
  inFlight,
});

export const missionRunner = createMissionRunner({
  ledger,
  catalog,
  ownerSecret: OWNER_SECRET,
  auditorSecret: AUDITOR_SECRET,
  ownerPub: OWNER_PUB,
  auditorPub: AUDITOR_PUB,
  executeSlot,
  fundTestnetAccount,
  ensureProviderFunded,
  getBundle,
  listReceipts,
  saveBundle,
  saveTrace,
  saveRevocation,
  saveMission,
  getMission,
  touchSession,
  withChannelLock,
  revokeMandate,
});

function isHttps(c: any): boolean {
  return c.req.url.startsWith('https://') ||
    String(c.req.header('x-forwarded-proto') ?? '').split(',')[0]?.trim() === 'https';
}

const registeredSessions = new Set<string>();

function getSession(c: any): { id: string; isNew: boolean } {
  const secure = isHttps(c);
  const name = secure ? '__Host-cordon_session' : 'cordon_session';
  const cookie = c.req.header('cookie') ?? '';
  const match = new RegExp(`(?:^|;\\s*)${name}=([0-9a-f-]{36})(?:;|$)`).exec(cookie);
  // Session fixation defence: only accept a server-issued session id.
  if (match && (registeredSessions.has(match[1]) || getSessionRecord(match[1]))) {
    registeredSessions.add(match[1]);
    return { id: match[1], isNew: false };
  }
  const id = randomUUID();
  registeredSessions.add(id);
  const attrs = `Path=/; HttpOnly; SameSite=Lax; Max-Age=86400${secure ? '; Secure' : ''}`;
  c.header('Set-Cookie', `${name}=${id}; ${attrs}`);
  return { id, isNew: true };
}

function clientIp(c: any): string {
  // Never trust a client-supplied X-Forwarded-For unless a trusted proxy is configured.
  if (process.env.CORDON_TRUST_PROXY === '1') {
    return c.req.header('x-forwarded-for')?.split(',')[0]?.trim() ?? 'local';
  }
  return 'local';
}

function checkSameOrigin(c: any): boolean {
  const origin = c.req.header('origin');
  if (!origin) return true; // curl / server-to-server
  const host = c.req.header('host');
  if (!host) return false;
  return origin === `http://${host}` || origin === `https://${host}`;
}

const tooLarge = (c: any) => c.json({ ok: false, code: 'RATE_LIMIT_EXCEEDED', message: 'Request body too large' }, 413);

async function readJson(c: any, schema: z.ZodTypeAny): Promise<{ ok: true; data: any } | { ok: false; response: Response }> {
  const declared = Number(c.req.header('content-length') ?? '0');
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) return { ok: false, response: tooLarge(c) };
  const body = c.req.raw.body;
  let raw = '';
  if (body) {
    const reader = body.getReader();
    const decoder = new TextDecoder('utf-8');
    let bytes = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > MAX_BODY_BYTES) {
          await reader.cancel();
          return { ok: false, response: tooLarge(c) };
        }
        raw += decoder.decode(value, { stream: true });
      }
      raw += decoder.decode();
    } catch {
      return { ok: false, response: c.json({ ok: false, code: 'NETWORK_ERROR', message: 'Invalid request body' }, 400) };
    }
  }
  let json: unknown;
  try { json = JSON.parse(raw); } catch {
    return { ok: false, response: c.json({ ok: false, code: 'NETWORK_ERROR', message: 'Invalid JSON body' }, 400) };
  }
  const parsed = schema.safeParse(json);
  if (!parsed.success) {
    return { ok: false, response: c.json({ ok: false, code: 'NETWORK_ERROR', message: 'Schema validation failed', issues: parsed.error.issues.slice(0, 5) }, 400) };
  }
  return { ok: true, data: parsed.data };
}

async function recoverPendingAllocation(record: AllocationRecord, requestId: string): Promise<
  | { ok: true }
  | { ok: false; status: number; code: string; message: string }
> {
  const fresh = getAllocation(record.allocationId);
  if (!fresh || fresh.status !== 'pending') return { ok: true };

  // If the child was already saved, just complete the record.
  if (getBundle(fresh.childMandateId)) {
    fresh.status = 'completed';
    fresh.updatedAt = new Date().toISOString();
    await saveAllocation(fresh);
    return { ok: true };
  }

  const parent = getBundle(fresh.parentMandateId);
  if (!parent) {
    fresh.status = 'failed';
    fresh.error = 'Parent mandate missing during recovery';
    fresh.updatedAt = new Date().toISOString();
    await saveAllocation(fresh);
    return { ok: false, status: 409, code: 'NETWORK_ERROR', message: 'Pending allocation references missing parent; cannot recover safely' };
  }

  let recon;
  try {
    recon = await reconcileMandate(parent.mandate, ledger);
  } catch (e) {
    return { ok: false, status: 503, code: 'NETWORK_ERROR', message: `Cannot recover pending allocation: ${e instanceof Error ? e.message : String(e)}` };
  }

  const bySeq = new Map(recon.entries.map((e: any) => [String(e.seq), e]));
  const fenced = fresh.fencedSeqs.every((seq) => {
    const entry = bySeq.get(String(seq));
    return entry && (entry.state === 'FENCED' || entry.state === 'SETTLED');
  });
  const stillPending = fresh.fencedSeqs.every((seq) => bySeq.get(String(seq))?.state === 'PENDING');

  if (fenced) {
    // On-chain fence is in effect; complete by saving the intended child bundle.
    if (!fresh.childBundle) {
      fresh.status = 'failed';
      fresh.error = 'Fence confirmed on-chain but child bundle missing from allocation record';
      fresh.updatedAt = new Date().toISOString();
      await saveAllocation(fresh);
      return { ok: false, status: 409, code: 'NETWORK_ERROR', message: 'Allocation fence confirmed on-chain but child bundle is missing; manual recovery required' };
    }
    await saveBundle(fresh.childBundle);
    fresh.status = 'completed';
    fresh.updatedAt = new Date().toISOString();
    await saveAllocation(fresh);
    return { ok: true };
  }

  if (stillPending && !fresh.txHash) {
    // No evidence bump landed; safe to mark failed and allow retry.
    fresh.status = 'failed';
    fresh.error = 'Allocation interrupted before on-chain fence confirmation';
    fresh.updatedAt = new Date().toISOString();
    await saveAllocation(fresh);
    return { ok: true };
  }

  return {
    ok: false,
    status: 409,
    code: 'NETWORK_ERROR',
    message: `Allocation ${fresh.allocationId} is ambiguous (txHash=${fresh.txHash ?? 'none'}). Refusing to double-allocate; verify parent reconciliation before retrying.`,
  };
}

function fail(c: any, status: number, code: string, message: string, requestId: string, extra: Record<string, unknown> = {}) {
  return c.json({ ok: false, code, message, requestId, ...extra }, status);
}

// Ensure persisted state is loaded before serving any request, including when
// the Hono app is imported directly (e.g. serverless handlers) without start().
let storeInitPromise: Promise<void> | undefined;
app.use('*', async (c, next) => {
  if (!storeState().ready) {
    storeInitPromise ??= initStore()
      .then(() => undefined)
      .finally(() => { storeInitPromise = undefined; });
    await storeInitPromise;
    for (const id of listSessionIds()) registeredSessions.add(id);
  }
  const requestId = randomUUID();
  c.set('requestId', requestId);
  c.header('X-Request-Id', requestId);
  c.header('X-Content-Type-Options', 'nosniff');
  c.header('Referrer-Policy', 'same-origin');
  if (c.req.method !== 'GET' && c.req.method !== 'HEAD' && !checkSameOrigin(c)) {
    return fail(c, 403, 'ORIGIN_MISMATCH', 'Cross-origin write requests are not permitted', requestId);
  }
  await next();
});

async function fundTestnetAccount(address: string, tries = 4): Promise<void> {
  let last = '';
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(`https://friendbot.stellar.org?addr=${address}`, { signal: AbortSignal.timeout(12000) });
      if (res.ok) return;
      last = `HTTP ${res.status}`;
      if (res.status === 400) {
        const text = await res.text().catch(() => '');
        if (/already funded/i.test(text)) return;
      }
    } catch (e) {
      last = e instanceof Error ? e.message : String(e);
    }
    await new Promise((r) => setTimeout(r, 800 * (i + 1)));
  }
  throw new Error(`Friendbot failed for ${address}: ${last}`);
}

// The provider's Stellar receiving account must exist before a pre-signed
// payment envelope can settle (otherwise Horizon rejects with op_no_destination).
const fundedProviders = new Set<string>(ledger.network !== 'stellar-testnet' ? catalog.providers.map((p) => p.providerAddress) : []);
async function fundCatalogProvider(address: string): Promise<boolean> {
  if (fundedProviders.has(address)) return true;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const acc = await fetch(`${HORIZON_URL}/accounts/${address}`, { signal: AbortSignal.timeout(6000) });
      if (acc.ok) { fundedProviders.add(address); return true; }
    } catch {}
    try {
      await fundTestnetAccount(address, 2);
      fundedProviders.add(address);
      return true;
    } catch {}
    await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
  }
  return false;
}
async function ensureProviderFunded(): Promise<boolean> {
  let all = true;
  for (const p of catalog.providers) {
    all = (await fundCatalogProvider(p.providerAddress)) && all;
  }
  return all;
}

let horizonReachability = { ok: false, checkedAt: 0 };
async function horizonStatus(): Promise<boolean> {
  const ttl = horizonReachability.ok ? 10_000 : 3_000;
  if (Date.now() - horizonReachability.checkedAt < ttl) return horizonReachability.ok;
  let ok = false;
  for (let i = 0; i < 3 && !ok; i++) {
    try {
      const res = await fetch(`${HORIZON_URL}/`, { signal: AbortSignal.timeout(6000) });
      ok = res.ok;
    } catch {}
    if (!ok) await new Promise((r) => setTimeout(r, 500));
  }
  horizonReachability = { ok, checkedAt: Date.now() };
  return ok;
}

let agentAvailability = { ok: false, checkedAt: 0 };
async function agentStatus(): Promise<boolean> {
  if (Date.now() - agentAvailability.checkedAt < 10_000) return agentAvailability.ok;
  try {
    const res = await fetch(`${OLLAMA_URL}/api/tags`, { signal: AbortSignal.timeout(1500) });
    const data = res.ok ? await res.json() : null;
    const models: any[] = data?.models ?? [];
    agentAvailability = { ok: res.ok && models.some((m) => m.name === OLLAMA_MODEL || m.name === `${OLLAMA_MODEL}:latest`), checkedAt: Date.now() };
  } catch {
    agentAvailability = { ok: false, checkedAt: Date.now() };
  }
  return agentAvailability.ok;
}

async function loadProofSummary(): Promise<Record<string, unknown> | undefined> {
  try {
    const raw = await readFile(join(process.cwd(), 'evidence', 'testnet', 'proof.json'), 'utf8');
    const p = JSON.parse(raw);
    return {
      issuedAt: p.issuedAt,
      horizon: p.horizon,
      identities: {
        ownerPublicKey: p.ownerPublicKey,
        auditorPublicKey: p.auditorPublicKey,
        providerPublicKey: p.providerPublicKey,
      },
      settlements: p.settlements?.map((s: any) => ({ slot: s.slot, txHash: s.txHash, ledger: s.ledger, verified: s.verified, replayCode: s.replayCode, status: s.status })),
      childSettlement: p.childSettlement && { slot: p.childSettlement.slot, txHash: p.childSettlement.txHash, ledger: p.childSettlement.ledger, verified: p.childSettlement.verified },
      revocation: p.revocation,
      replay: p.attacks?.liveReplayEvidence,
      reconciliation: p.reconciliation,
      attackSummary: p.attacks && {
        total: p.attacks.total, executedCount: p.attacks.executedCount,
        blockedCount: p.attacks.blockedCount, failedCount: p.attacks.failedCount,
        skippedCount: p.attacks.skippedCount, errorCount: p.attacks.errorCount,
      },
    };
  } catch {
    return undefined;
  }
}

app.get('/api/health', async (c) => {
  const [horizonOk, agentOk] = await Promise.all([horizonStatus(), agentStatus()]);
  const s = storeState();
  return c.json({
    status: s.ready ? 'ok' : 'starting',
    mode: ledger.network,
    horizon: HORIZON_URL,
    horizonReachable: horizonOk,
    storeReady: s.ready,
    storeRestored: s.restored,
    agentProvider: 'ollama',
    agentModel: OLLAMA_MODEL,
    modelAvailable: agentOk,
    providerAvailable: true,
    providerAccountFunded: catalog.providers.every((p) => fundedProviders.has(p.providerAddress)),
    catalogProviders: catalog.providers.length,
    distinctSigningIdentities: true,
    secretsAtRest: DATA_KEY_EPHEMERAL ? 'ephemeral-key' : 'encrypted-with-operator-key',
    persistenceWarning: DATA_KEY_EPHEMERAL ? 'Set CORDON_DATA_KEY for restart-persistent sealed secrets' : undefined,
    testnetWarning: 'STELLAR TESTNET ONLY — Testnet XLM has no monetary value.',
  });
});

app.get('/api/meta', async (c) => {
  const agentOk = await agentStatus();
  return c.json({
    name: 'Cordon',
    tagline: 'Give AI agents purchasing power. Not control of your money.',
    mode: ledger.network,
    horizon: HORIZON_URL,
    identities: {
      ownerPublicKey: OWNER_PUB,
      auditorPublicKey: AUDITOR_PUB,
      providerPublicKey: PROVIDER_PUB,
      providerStellarAddress: primaryProvider.providerAddress,
      catalogProviders: catalog.providers.map((p) => ({
        providerId: p.providerId,
        providerPublicKey: p.providerPublicKey,
        providerAddress: p.providerAddress,
        offerId: p.offer.offerId,
      })),
      distinct: true,
    },
    auditorPublicKey: AUDITOR_PUB,
    ownerPublicKey: OWNER_PUB,
    providerPublicKey: PROVIDER_PUB,
    policyOrder: ['MANDATE_SIGNATURE','EXPIRY','CHANNEL_FENCE','SLOT_RANGE','SLOT_UNUSED','PAYEE_ALLOWED','AMOUNT_MATCH','ENVELOPE_INTEGRITY','COMMITMENT_BIND','PARENT_ACTIVE','RATE_LIMIT'],
    features: ['sequence-fenced-mandates','keyless-agent-capability','onchain-bumpsequence-revoke','canonical-receipts','service-auditor-signed-receipts','independent-verifier','security-lab','ollama-tool-calling','provider-delivery-receipts','multi-provider-catalog','specialised-agent-fleet','shared-mission-state','continuous-purchasing-mission'],
    agentProvider: { kind: 'ollama', model: OLLAMA_MODEL, available: agentOk },
    maxAtomicRevokeOps: MAX_ATOMIC_REVOKE_OPS,
    honestNote: 'Testnet only. Testnet XLM has no monetary value. Auditor and provider signatures are service-side attestations from distinct disclosed public keys, not owner signatures or a neutral external authority.',
    proof: await loadProofSummary(),
  });
});

const MandateBodySchema = z.object({
  label: z.string().min(1).max(80).default('demo-mandate'),
  amountsStroops: z.array(z.string().regex(/^[1-9][0-9]*$/)).min(1).max(16),
  payees: z.array(z.string().regex(/^G[A-Z2-7]{55}$/)).max(8).optional(),
  expiresAt: z.string().datetime(),
  parentMandateId: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  createFunding: z.boolean().default(true),
});

app.get('/api/mandates', async (c) => {
  const { id: sessionId } = getSession(c);
  await touchSession(sessionId);
  const out: any[] = [];
  for (const b of listBundlesForSession(sessionId)) {
    let rec: any;
    try { rec = await reconcileMandate(b.mandate, ledger); } catch { rec = undefined; }
    out.push({ mandateId: b.mandate.mandateId, label: b.mandate.label, channel: b.mandate.channel, payer: b.mandate.payer, windowSize: b.mandate.windowSize, maxTime: b.mandate.maxTime, createdAt: b.mandate.createdAt, mode: b.mode, reconciliation: rec });
  }
  return c.json(out);
});

app.post('/api/mandates', async (c) => {
  const requestId = c.get('requestId') as string;
  const { id: sessionId } = getSession(c);
  const ip = clientIp(c);
  const issueLimit = ledger.network === 'fixture' ? 50 : 4;
  // Per-session AND global throttle; XFF is never trusted without a configured proxy.
  if (!rateLimit(`issue:${ip}:${sessionId}`, issueLimit, 5 * 60_000) ||
      !rateLimit('issue:global', ledger.network === 'fixture' ? 200 : 40, 5 * 60_000)) {
    return fail(c, 429, 'RATE_LIMIT_EXCEEDED', 'Mandate creation limit reached (friendbot protection)', requestId);
  }
  const parsed = await readJson(c, MandateBodySchema);
  if (!parsed.ok) return parsed.response;
  const { label, amountsStroops, payees, expiresAt, parentMandateId, createFunding } = parsed.data;

  let parentBundle: MandateBundle | undefined;
  if (parentMandateId) {
    parentBundle = getBundle(parentMandateId);
    if (!parentBundle || parentBundle.sessionId !== sessionId) {
      return fail(c, 404, 'MANDATE_NOT_FOUND', 'Parent mandate not found in this session', requestId);
    }
  }

  // Generate distinct ephemeral channel per mandate. Child mandates reuse the
  // parent's payer so delegation stays within one funding source and the
  // parent's payer signature domain (validateDelegation requires same payer).
  const { Keypair } = await import('@stellar/stellar-sdk');
  const channelKp = Keypair.random();
  const payerKp = parentBundle ? Keypair.fromSecret(parentBundle.payerSecret!) : Keypair.random();
  let funding: { status: string; error?: string } = { status: 'skipped' };

  if (createFunding && ledger.network === 'stellar-testnet') {
    await ensureProviderFunded();
    try {
      const fundOps: Promise<unknown>[] = [fundTestnetAccount(channelKp.publicKey())];
      if (!parentBundle) fundOps.push(fundTestnetAccount(payerKp.publicKey()));
      await Promise.all(fundOps);
      funding = { status: 'friendbot-funded' };
    } catch (e) {
      return fail(c, 502, 'NETWORK_ERROR', `Testnet account funding failed: ${e instanceof Error ? e.message : String(e)}`, requestId);
    }
  }

  const channelSecret = channelKp.secret();
  const payerSecret = parentBundle ? parentBundle.payerSecret! : payerKp.secret();
  const defaultPayees = parentBundle ? parentBundle.mandate.payees : [payerKp.publicKey()];
  const bundle = await issueMandate(
    {
      label,
      payer: payerKp.publicKey(),
      payees: payees?.length ? payees : defaultPayees,
      asset: 'XLM',
      amountsStroops,
      expiresAt,
      parentMandateId,
    },
    { channelSecret, payerSecret, ownerSecret: OWNER_SECRET },
    ledger,
    { now: Date.now(), policySigner: { publicKey: OWNER_PUB, secretKey: OWNER_SECRET } },
  );
  bundle.sessionId = sessionId;

  if (parentBundle) {
    if (allocationLocks.has(parentBundle.mandate.mandateId)) {
      return fail(c, 409, 'NETWORK_ERROR', 'Another allocation is in progress for this parent mandate; retry after it completes', requestId);
    }
    let releaseFileLock: (() => Promise<void>) | undefined;
    try {
      releaseFileLock = await acquireAllocationFileLock(parentBundle.mandate.mandateId);
    } catch (e) {
      return fail(c, 409, 'NETWORK_ERROR', e instanceof Error ? e.message : 'Allocation lock unavailable', requestId);
    }
    allocationLocks.add(parentBundle.mandate.mandateId);
    try {
    // Recover any interrupted allocation (bump succeeded but child not saved).
    const pendingAlloc = listAllocations(parentBundle.mandate.mandateId).find((a) => a.status === 'pending');
    if (pendingAlloc) {
      const recovered = await recoverPendingAllocation(pendingAlloc, requestId);
      if (!recovered.ok) return fail(c, recovered.status, recovered.code as any, recovered.message, requestId);
    }

    const byId = new Map(listBundles().map((b) => [b.mandate.mandateId, b.mandate]));
    const chain = ancestorChain(bundle.mandate, byId);
    if (!chain.ok) return fail(c, 400, chain.code ?? 'DELEGATION_WIDENING', chain.message ?? 'Invalid parent chain', requestId);
    const del = await validateDelegation(bundle.mandate, chain.ancestors, listBundles(), ledger);
    if (!del.ok) return fail(c, 400, del.code ?? 'DELEGATION_WIDENING', del.message ?? 'Delegation constraint violated', requestId);

    // CONSERVATION: fence the parent's next N unused slots on-chain before
    // activating this child. This makes the corresponding parent envelopes
    // unspendable at the ledger (BumpSequence), so aggregate authority is
    // conserved even if old parent envelopes are submitted directly.
    // Decision+submit happen under the parent channel lock to prevent
    // concurrent child issuances from allocating the same slots.
    const allocation = await withChannelLock(parentBundle.mandate.channel, async () => {
      const parentRecon = await reconcileMandate(parentBundle.mandate, ledger);
      const pending = parentRecon.entries
        .filter((e: any) => e.state === 'PENDING')
        .sort((a: any, b: any) => Number(BigInt(a.seq) - BigInt(b.seq)));
      const needed = bundle.mandate.windowSize;
      if (pending.length < needed) {
        return { ok: false as const, status: 400, code: 'BUDGET_EXCEEDED', message: `Parent has only ${pending.length} pending slot(s) available for allocation; requested ${needed}` };
      }
      const toFence = pending.slice(0, needed);
      // Enforce contiguous-prefix allocation from the next pending slot.
      const firstPendingIdx = parentBundle.mandate.commitments.findIndex((c: any) => c.seq === pending[0].seq);
      const expected = parentBundle.mandate.commitments.slice(firstPendingIdx, firstPendingIdx + needed);
      const contiguous = expected.length === needed && toFence.every((e: any, i: number) => e.seq === expected[i].seq);
      if (!contiguous) {
        return { ok: false as const, status: 400, code: 'DELEGATION_WIDENING', message: "Child allocation must cover a contiguous prefix of the parent's next pending slots" };
      }
      // Amount/destination conservation by slot: child slots must exactly match
      // the parent slots they replace, so fenced parent authority == delegated
      // child authority (no silent widening or silent loss).
      for (let i = 0; i < needed; i++) {
        if (bundle.mandate.commitments[i].amountStroops !== expected[i].amountStroops) {
          return { ok: false as const, status: 400, code: 'DELEGATION_WIDENING', message: `Child slot ${i + 1} amount must exactly match parent slot amount ${expected[i].amountStroops} (got ${bundle.mandate.commitments[i].amountStroops})` };
        }
        if (bundle.mandate.commitments[i].destination !== expected[i].destination) {
          return { ok: false as const, status: 400, code: 'DELEGATION_WIDENING', message: `Child slot ${i + 1} destination must match parent slot destination it replaces` };
        }
      }
      const bumpTo = toFence[toFence.length - 1].seq; // fence allocated prefix
      const allocRecord: AllocationRecord = {
        allocationId: randomUUID(),
        parentMandateId: parentBundle.mandate.mandateId,
        childMandateId: bundle.mandate.mandateId,
        sessionId,
        bumpTo,
        fencedSeqs: toFence.map((e: any) => String(e.seq)),
        status: 'pending',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        childBundle: bundle,
      };
      await saveAllocation(allocRecord);
      try {
        const rev = await revokeMandate(parentBundle.mandate.channel, parentBundle.channelSecret!, bumpTo, ledger);
        allocRecord.txHash = rev.hash;
        allocRecord.ledger = rev.ledger;
        allocRecord.updatedAt = new Date().toISOString();
        await saveAllocation(allocRecord);
        return { ok: true as const, allocRecord };
      } catch (e) {
        // If bump failed, mark failed so slot can be retried (no on-chain fence).
        allocRecord.status = 'failed';
        allocRecord.error = e instanceof Error ? e.message : String(e);
        allocRecord.updatedAt = new Date().toISOString();
        await saveAllocation(allocRecord);
        throw e;
      }
    });
    if (!allocation.ok) return fail(c, allocation.status, allocation.code as any, allocation.message, requestId);
    // Persist child, then mark allocation completed.
    await saveBundle(bundle);
    allocation.allocRecord.status = 'completed';
    allocation.allocRecord.updatedAt = new Date().toISOString();
    await saveAllocation(allocation.allocRecord);
    await touchSession(sessionId, bundle.mandate.mandateId);
    return c.json({ ok: true, ...publicBundleView(bundle), channelPublic: bundle.mandate.channel, payerPublic: bundle.mandate.payer, funding, requestId, allocation: { parentMandateId: parentBundle.mandate.mandateId, fencedSeqs: allocation.allocRecord.fencedSeqs, bumpTxHash: allocation.allocRecord.txHash } });
    } finally {
      allocationLocks.delete(parentBundle.mandate.mandateId);
      if (releaseFileLock) await releaseFileLock();
    }
  }

  await saveBundle(bundle);
  await touchSession(sessionId, bundle.mandate.mandateId);
  return c.json({ ok: true, ...publicBundleView(bundle), channelPublic: bundle.mandate.channel, payerPublic: bundle.mandate.payer, funding, requestId });
});

app.get('/api/mandates/:id', async (c) => {
  const requestId = c.get('requestId') as string;
  const { id: sessionId } = getSession(c);
  const bundle = getBundle(c.req.param('id'));
  if (!bundle || bundle.sessionId !== sessionId) {
    return fail(c, 404, 'MANDATE_NOT_FOUND', 'Mandate not found in this session', requestId);
  }
  let recon: any;
  try { recon = await reconcileMandate(bundle.mandate, ledger); } catch (e) { recon = { error: String(e) }; }
  return c.json({
    ok: true, ...publicBundleView(bundle),
    channelPublic: bundle.mandate.channel, payerPublic: bundle.mandate.payer,
    reconciliation: recon,
    receipts: listReceipts(bundle.mandate.mandateId),
    revocations: getRevocations(bundle.mandate.mandateId),
    traces: listTracesForSession(sessionId, bundle.mandate.mandateId, 5),
  });
});

app.post('/api/mandates/:id/execute', async (c) => {
  const requestId = c.get('requestId') as string;
  const { id: sessionId } = getSession(c);
  const bundle = getBundle(c.req.param('id'));
  if (!bundle || bundle.sessionId !== sessionId) return fail(c, 404, 'MANDATE_NOT_FOUND', 'Mandate not found in this session', requestId);
  const parsed = await readJson(c, ExecuteBodySchema);
  if (!parsed.ok) return parsed.response;
  const out = await executeSlot(bundle, { ...parsed.data, idemKey: c.req.header('idempotency-key') }, sessionId, requestId);
  return c.json(out.body, out.status as any);
});

const AgentRunSchema = z.object({
  mandateId: z.string().regex(/^[0-9a-f]{64}$/),
  goal: z.string().min(3).max(400),
  execute: z.boolean().default(false),
  idempotencyKey: z.string().min(8).max(128).optional(),
});

app.post('/api/agent/run', async (c) => {
  const requestId = c.get('requestId') as string;
  const { id: sessionId } = getSession(c);
  const parsed = await readJson(c, AgentRunSchema);
  if (!parsed.ok) return parsed.response;
  const { mandateId, goal, execute, idempotencyKey } = parsed.data;
  const bundle = getBundle(mandateId);
  if (!bundle || bundle.sessionId !== sessionId) return fail(c, 404, 'MANDATE_NOT_FOUND', 'Mandate not found in this session', requestId);
  if (!rateLimit(`agent:${sessionId}`, 12, 60_000)) {
    return fail(c, 429, 'RATE_LIMIT_EXCEEDED', 'Agent request rate limit', requestId);
  }
  const idemKey = c.req.header('idempotency-key') ?? idempotencyKey;
  if (idemKey) {
    const cached = getIdempotency(`agent:${mandateId}`, idemKey);
    if (cached) return c.json(cached);
  }

  const channelSeq = await ledger.loadAccountSequence(bundle.mandate.channel);
  const usedSlots = listReceipts(mandateId).map((r) => r.slot);
  const revocations = getRevocations(mandateId) as any[];
  const anc = await verifyAncestorsAtExecution(bundle.mandate, listBundles(), ledger, revocations);
  const result = await runAgentWorkflow({
    capability: toAgentCapability(bundle),
    goal,
    offers: catalog.listOffers(),
    usedSlots,
    channelSequence: channelSeq,
    ledger,
    traceId: randomUUID(),
    requestId,
    policyContextExtra: anc.ok ? {} : { parentRevoked: true },
  });
  await saveTrace({ ...result.trace, sessionId, mandateId });

  if (result.trace.status !== 'AGENT_PROPOSAL' || !result.decision?.ok || !result.offer) {
    const body = { ok: false, status: result.trace.status, trace: result.trace, rejection: result.decision?.ok === false ? result.decision : undefined, ai_generated: result.trace.aiGenerated, requestId };
    return c.json(body, result.trace.status === 'AGENT_PROVIDER_UNAVAILABLE' || result.trace.status === 'AGENT_TIMEOUT' ? 503 : 400);
  }

  if (!execute) {
    const body = { ok: true, status: 'AGENT_PROPOSAL', trace: result.trace, offer: result.offer, decision: result.decision, requestId };
    if (idemKey) await saveIdempotency(`agent:${mandateId}`, idemKey, body);
    return c.json(body);
  }

  // Explicit auto-execute path: host-submitted exact envelope, deterministic policy already approved.
  const exec = await executeSlot(bundle, {
    slot: result.decision.slot,
    requestedAmountStroops: result.decision.amountStroops,
    requestedDestination: result.decision.destination,
    offerId: result.offer.offerId,
  }, sessionId, requestId);
  const execJson = exec.body;
  const body = {
    ...execJson,
    ai_generated: true,
    executionMode: 'ai_tool_call',
    status: execJson.ok ? 'DELIVERED_AND_VERIFIED' : 'EXECUTION_FAILED',
    trace: result.trace,
  };
  if (idemKey && execJson.ok) await saveIdempotency(`agent:${mandateId}`, idemKey, body);
  return c.json(body, exec.status as any);
});

app.post('/api/mandates/:id/revoke', async (c) => {
  const requestId = c.get('requestId') as string;
  const { id: sessionId } = getSession(c);
  const parsed = await readJson(c, z.object({ cascade: z.boolean().default(true), idempotencyKey: z.string().min(8).max(128).optional() }));
  if (!parsed.ok) return parsed.response;
  const bundle = getBundle(c.req.param('id'));
  if (!bundle || bundle.sessionId !== sessionId) return fail(c, 404, 'MANDATE_NOT_FOUND', 'Mandate not found in this session', requestId);
  const idemKey = c.req.header('idempotency-key') ?? parsed.data.idempotencyKey;
  if (idemKey) {
    const cached = getIdempotency(`revoke:${bundle.mandate.mandateId}`, idemKey);
    if (cached) return c.json(cached);
  }

  const owned = listBundlesForSession(sessionId);
  const plan = parsed.data.cascade
    ? planCascadeRevocations(bundle.mandate.mandateId, owned, MAX_ATOMIC_REVOKE_OPS)
    : planCascadeRevocations(bundle.mandate.mandateId, [bundle], MAX_ATOMIC_REVOKE_OPS);

  if (plan.cycleDetected) return fail(c, 400, 'DELEGATION_WIDENING', 'Delegation cycle detected; no revocation submitted', requestId);
  if (plan.tooLarge) {
    return fail(c, 400, 'TREE_TOO_LARGE', `Full cascade exceeds atomic Stellar limit (${MAX_ATOMIC_REVOKE_OPS} ops); nothing submitted`, requestId);
  }

  return withChannelLock(bundle.mandate.channel, async () => {
    let rev: { hash: string; ledger: number };
    try {
      rev = plan.entries.length === 1
        ? await revokeMandate(plan.entries[0].channel, plan.entries[0].channelSecret, plan.entries[0].bumpTo, ledger)
        : await revokeTree(plan.entries.map((e) => ({ channel: e.channel, channelSecret: e.channelSecret, bumpTo: e.bumpTo })), ledger);
    } catch (e) {
      return fail(c, 502, 'NETWORK_ERROR', e instanceof Error ? e.message : String(e), requestId);
    }
    for (const e of plan.entries) {
      await saveRevocation({
        mandateId: e.mandateId, txHash: rev.hash, ledger: rev.ledger,
        createdAt: new Date().toISOString(), bumpTo: e.bumpTo, channel: e.channel,
      });
    }
    let recon: any;
    try { recon = await reconcileMandate(bundle.mandate, ledger); } catch { recon = undefined; }
    const body = {
      ok: true,
      revocations: plan.entries.map((e) => ({ mandateId: e.mandateId, channel: e.channel, bumpTo: e.bumpTo, txHash: rev.hash, ledger: rev.ledger })),
      atomic: plan.entries.length > 1, reconciliation: recon, requestId,
    };
    if (idemKey) await saveIdempotency(`revoke:${bundle.mandate.mandateId}`, idemKey, body);
    return c.json(body);
  });
});

app.post('/api/mandates/:id/attack', async (c) => {
  const requestId = c.get('requestId') as string;
  const { id: sessionId } = getSession(c);
  const bundle = getBundle(c.req.param('id'));
  if (!bundle || bundle.sessionId !== sessionId) return fail(c, 404, 'MANDATE_NOT_FOUND', 'Mandate not found in this session', requestId);
  if (!rateLimit(`attack:${sessionId}`, 10, 60_000)) {
    return fail(c, 429, 'RATE_LIMIT_EXCEEDED', 'Attack suite rate limit reached', requestId);
  }
  const proof = await loadProofSummary();
  const replay = proof?.replay as any;
  const report = await runAttackSuite({
    capability: toAgentCapability(bundle), bundle, ledger,
    receipts: listReceipts(bundle.mandate.mandateId), now: Math.floor(Date.now() / 1000),
    allowTestnetReplay: false,
    liveReplayEvidence: replay ? {
      status: replay.horizonCode === 'tx_bad_seq' ? 'EXECUTED_AND_BLOCKED' : 'SKIPPED',
      txHash: replay.hash,
      horizonCode: replay.horizonCode,
      note: `Separate live testnet proof: ${replay.horizonCode ?? 'unavailable'} (evidence/testnet/proof.json)`,
    } : undefined,
  });
  return c.json({ ...report, requestId });
});

app.post('/api/verify', async (c) => {
  const requestId = c.get('requestId') as string;
  const { id: sessionId } = getSession(c);
  if (!rateLimit(`verify:${sessionId}`, 20, 60_000)) {
    return fail(c, 429, 'RATE_LIMIT_EXCEEDED', 'Verification rate limit reached', requestId);
  }
  const parsed = await readJson(c, z.object({
    receipt: z.record(z.string(), z.unknown()),
    mandateId: z.string().regex(/^[0-9a-f]{64}$/),
  }));
  if (!parsed.ok) return parsed.response;
  const b = getBundle(parsed.data.mandateId);
  if (!b || b.sessionId !== sessionId) return fail(c, 404, 'MANDATE_NOT_FOUND', 'Mandate not found in this session', requestId);
  const mandate = b.mandate;
  const result = await verifyReceipt(parsed.data.receipt, mandate, ledger, {
    expectedAuditorPublicKey: AUDITOR_PUB, expectedOwnerPublicKey: OWNER_PUB,
  });
  return c.json({ ...result, requestId });
});

app.get('/api/receipts', (c) => {
  const { id: sessionId } = getSession(c);
  const ids = new Set(listBundlesForSession(sessionId).map((b) => b.mandate.mandateId));
  return c.json(listReceipts().filter((r) => ids.has(r.mandateId)));
});

app.get('/api/provider/offers', (c) => c.json({
  offers: catalog.listOffers(),
  providerAddress: primaryProvider.providerAddress,
  providers: catalog.providers.map((p) => ({ providerId: p.providerId, providerPublicKey: p.providerPublicKey, providerAddress: p.providerAddress, offerId: p.offer.offerId })),
}));
app.get('/api/traces', (c) => {
  const { id: sessionId } = getSession(c);
  void sessionId;
  return c.json(listTracesForSession(sessionId, undefined, 10));
});
app.get('/api/evidence', async (c) => c.json({ proof: await loadProofSummary() }));

/* ---------- AUTONOMOUS PURCHASING MISSION (future control plane) ---------- */

const MissionGoalSchema = z.object({ goal: z.string().min(3).max(400) });

function missionView(mission: MissionRecord, sessionId: string) {
  const bundle = mission.mandateId ? getBundle(mission.mandateId) : undefined;
  return {
    ok: true,
    mission,
    traces: listTracesForSession(sessionId, undefined, 50).filter((t) => mission.traceIds.includes(t.traceId)),
    bundle: bundle ? publicBundleView(bundle) : undefined,
    requestId: undefined,
  };
}

app.get('/api/missions', (c) => {
  const { id: sessionId } = getSession(c);
  return c.json({ missions: listMissionsForSession(sessionId) });
});

app.get('/api/mission/:id', (c) => {
  const requestId = c.get('requestId') as string;
  const { id: sessionId } = getSession(c);
  const mission = getMission(c.req.param('id'));
  if (!mission || mission.sessionId !== sessionId) {
    return fail(c, 404, 'MANDATE_NOT_FOUND', 'Mission not found in this session', requestId);
  }
  return c.json({ ...missionView(mission, sessionId), requestId });
});

app.post('/api/mission/run', async (c) => {
  const requestId = c.get('requestId') as string;
  const { id: sessionId } = getSession(c);
  if (!rateLimit(`mission:${sessionId}`, 6, 10 * 60_000) ||
      !rateLimit('mission:global', ledger.network === 'fixture' ? 100 : 24, 10 * 60_000)) {
    return fail(c, 429, 'RATE_LIMIT_EXCEEDED', 'Mission creation limit reached (testnet funding protection)', requestId);
  }
  const parsed = await readJson(c, MissionGoalSchema);
  if (!parsed.ok) return parsed.response;
  const result = await missionRunner.runFull(parsed.data.goal, sessionId, requestId);
  const status = result.ok ? 200 : result.error?.status ?? 500;
  return c.json({ ...missionView(result.mission, sessionId), steps: result.steps, error: result.error, requestId }, status as any);
});

app.post('/api/mission/start', async (c) => {
  const requestId = c.get('requestId') as string;
  const { id: sessionId } = getSession(c);
  const parsed = await readJson(c, MissionGoalSchema);
  if (!parsed.ok) return parsed.response;
  const result = await missionRunner.discover(parsed.data.goal, sessionId, requestId);
  return c.json({ ...missionView(result.mission, sessionId), requestId }, (result.ok ? 200 : result.status) as any);
});

app.post('/api/mission/:id/authorize', async (c) => {
  const requestId = c.get('requestId') as string;
  const { id: sessionId } = getSession(c);
  const mission = getMission(c.req.param('id'));
  if (!mission || mission.sessionId !== sessionId) return fail(c, 404, 'MANDATE_NOT_FOUND', 'Mission not found in this session', requestId);
  const result = await missionRunner.authorize(mission, sessionId, requestId);
  return c.json({ ...missionView(result.mission, sessionId), requestId }, (result.ok ? 200 : result.status) as any);
});

app.post('/api/mission/:id/purchase', async (c) => {
  const requestId = c.get('requestId') as string;
  const { id: sessionId } = getSession(c);
  const mission = getMission(c.req.param('id'));
  if (!mission || mission.sessionId !== sessionId) return fail(c, 404, 'MANDATE_NOT_FOUND', 'Mission not found in this session', requestId);
  const result = await missionRunner.purchase(mission, sessionId, requestId);
  return c.json({ ...missionView(result.mission, sessionId), execution: result.execution, audit: result.audit, requestId }, (result.ok ? 200 : result.status) as any);
});

app.post('/api/mission/:id/overrun', async (c) => {
  const requestId = c.get('requestId') as string;
  const { id: sessionId } = getSession(c);
  const mission = getMission(c.req.param('id'));
  if (!mission || mission.sessionId !== sessionId) return fail(c, 404, 'MANDATE_NOT_FOUND', 'Mission not found in this session', requestId);
  const result = await missionRunner.attemptOverrun(mission, sessionId, requestId);
  return c.json({ ...missionView(result.mission, sessionId), blocked: result.blocked, code: result.code, message: result.message, requestId }, result.ok ? 200 : 409);
});

app.post('/api/mission/:id/revoke', async (c) => {
  const requestId = c.get('requestId') as string;
  const { id: sessionId } = getSession(c);
  const mission = getMission(c.req.param('id'));
  if (!mission || mission.sessionId !== sessionId) return fail(c, 404, 'MANDATE_NOT_FOUND', 'Mission not found in this session', requestId);
  const result = await missionRunner.revoke(mission, sessionId, requestId);
  return c.json({ ...missionView(result.mission, sessionId), requestId }, result.ok ? 200 : 409);
});

const WEB_DIR = join(process.cwd(), 'src', 'web');

async function resolveWebFile(p: string): Promise<string | null> {
  const candidate = join(WEB_DIR, p === '/' ? 'index.html' : p.slice(1));
  if (!candidate.startsWith(WEB_DIR)) return null;
  try {
    await stat(candidate);
    return candidate;
  } catch {
    // If no extension, try appending .html (e.g. /limits → limits.html).
    if (!extname(candidate)) {
      const withHtml = candidate + '.html';
      if (withHtml.startsWith(WEB_DIR)) {
        try {
          await stat(withHtml);
          return withHtml;
        } catch {
          return null;
        }
      }
    }
    return null;
  }
}

app.get('*', async (c) => {
  const p = c.req.path;
  if (p.startsWith('/api/')) return fail(c, 404, 'NOT_FOUND', 'Not found', c.get('requestId') as string);
  const filePath = await resolveWebFile(p);
  if (!filePath) return fail(c, 404, 'NOT_FOUND', 'Not found', c.get('requestId') as string);
  try {
    const content = await readFile(filePath);
    const mime: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png' };
    return new Response(content, { headers: { 'Content-Type': mime[extname(filePath).toLowerCase()] ?? 'application/octet-stream' } });
  } catch {
    return fail(c, 404, 'NOT_FOUND', 'Not found', c.get('requestId') as string);
  }
});

function toNodeRequest(req: any): Request {
  const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(req.headers ?? {})) {
    if (v !== undefined) headers[k] = Array.isArray(v) ? v.join(', ') : String(v);
  }
  return new Request(url.toString(), {
    method: req.method ?? 'GET', headers, duplex: 'half' as any,
    body: (req.method === 'GET' || req.method === 'HEAD') ? null : (req as any),
  } as RequestInit);
}

async function respond(res: any, response: Response) {
  const headers: Record<string, string> = {};
  response.headers.forEach((v, k) => { headers[k] = v; });
  res.writeHead(response.status, headers);
  res.end(Buffer.from(await response.arrayBuffer()));
}

const server = createServer(async (req, res) => {
  try {
    await respond(res, await app.fetch(toNodeRequest(req)));
  } catch (err: any) {
    if (res.writableEnded) return;
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: false, code: 'NETWORK_ERROR', message: String(err).slice(0, 300) }));
  }
});

process.on('SIGTERM', async () => { await flush(); server.close(); process.exit(0); });
process.on('SIGINT', async () => { await flush(); server.close(); process.exit(0); });

export async function start() {
  const store = await initStore();
  console.log(`[cordon] identities distinct: owner=${OWNER_PUB} auditor=${AUDITOR_PUB} provider=${PROVIDER_PUB}`);
  console.log(`[cordon] store ready (restored=${store.restored})`);
  if (ledger.network === 'stellar-testnet') {
    const funded = await ensureProviderFunded();
    console.log(`[cordon] catalog providers funded=${funded}: ${catalog.providers.map((p) => `${p.offer.offerId}=${p.providerAddress}`).join(', ')}`);
  }
  await new Promise<void>((resolve) => server.listen(PORT, () => {
    console.log(`Cordon API listening on http://127.0.0.1:${PORT} (mode=${ledger.network})`);
    resolve();
  }));
  return server;
}

// Start when executed directly (not when imported by tests).
const isDirect = process.argv[1] && /server\.ts$/.test(process.argv[1]);
if (isDirect) start().catch((e) => { console.error('[cordon] startup failed', e); process.exit(1); });

export { app };
