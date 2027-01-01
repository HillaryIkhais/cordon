import { mkdir, readFile, writeFile, rename } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import path from 'node:path';
import type {
  MandateBundle,
  SettlementReceipt,
  AgentTrace,
  AgentStopStatus,
} from './protocol.ts';

/** Shared execution state across the Scout / Buyer / Auditor roles of one purchasing mission. */
export interface MissionRecord {
  missionId: string;
  sessionId: string;
  goal: string;
  createdAt: string;
  updatedAt: string;
  status: 'DISCOVERING' | 'AUTHORIZED' | 'DELIVERED' | 'DENIED' | 'REVOKED' | 'FAILED';
  selectedOfferId?: string;
  selectedOfferTitle?: string;
  scoutTraceStatus?: AgentStopStatus;
  buyerTraceStatus?: AgentStopStatus;
  mandateId?: string;
  settlement?: { txHash: string; ledger: number; slot: number; receiptId: string };
  delivery?: { resourceId: string; digest: string; sourceAttribution: string; payload: unknown };
  audit?: { ok: boolean; checks: Array<{ name: string; ok: boolean; detail?: string }>; errors: string[]; verifiedAt: string };
  overrunAttempt?: { ok: false; code: string; message: string; status: number };
  revocation?: { txHash: string; ledger: number; bumpTo: string; replayCode?: string; replayTxHash?: string };
  errors: string[];
  traceIds: string[];
}
import { MandateBundleSchema, SettlementReceiptSchema } from './protocol.ts';

// Secrets at rest are AES-256-GCM sealed. With CORDON_DATA_KEY set, sealed state
// survives restarts; otherwise an ephemeral in-process key is used and old
// mandates cannot be revoked after a restart (documented in README).
const DATA_KEY = process.env.CORDON_DATA_KEY
  ? createHash('sha256').update(process.env.CORDON_DATA_KEY).digest()
  : randomBytes(32);
export const DATA_KEY_EPHEMERAL = !process.env.CORDON_DATA_KEY;

function seal(plaintext: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', DATA_KEY, iv);
  const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), ct]).toString('base64');
}

function unseal(blob: string): string {
  const buf = Buffer.from(blob, 'base64');
  const iv = buf.subarray(0, 12);
  const tag = buf.subarray(12, 28);
  const ct = buf.subarray(28);
  const decipher = createDecipheriv('aes-256-gcm', DATA_KEY, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
}

function sealBundle(b: MandateBundle): Record<string, unknown> {
  const { channelSecret, payerSecret, ownerSecret, ...rest } = b;
  const secrets = { channelSecret, payerSecret, ownerSecret };
  return { ...rest, sealedSecrets: seal(JSON.stringify(secrets)) };
}

function unsealBundle(raw: any): MandateBundle {
  if (!raw?.sealedSecrets) return raw as MandateBundle;
  try {
    const secrets = JSON.parse(unseal(raw.sealedSecrets));
    const { sealedSecrets, ...rest } = raw;
    void sealedSecrets;
    return { ...rest, ...secrets } as MandateBundle;
  } catch {
    return raw as MandateBundle; // unsealable under current key; without secrets
  }
}

const DATA_DIR = process.env.CORDON_DATA_DIR ?? path.join(process.cwd(), 'data');
const STORE_PATH = path.join(DATA_DIR, 'cordon.json');

interface RevocationEntry {
  mandateId: string;
  txHash: string;
  ledger: number;
  createdAt: string;
  bumpTo?: string;
  channel?: string;
}

export interface AllocationRecord {
  allocationId: string;
  parentMandateId: string;
  childMandateId: string;
  sessionId: string;
  bumpTo: string;
  fencedSeqs: string[];
  status: 'pending' | 'completed' | 'failed';
  txHash?: string;
  ledger?: number;
  createdAt: string;
  updatedAt: string;
  childBundle?: MandateBundle;
  error?: string;
}

interface StoreDoc {
  version: 1;
  bundles: Record<string, MandateBundle>;
  receipts: Record<string, SettlementReceipt>;
  revocations: Record<string, RevocationEntry[]>;
  idempotency: Record<string, { key: string; response: unknown; createdAt: string }>;
  traces: Record<string, AgentTrace>;
  sessions: Record<string, { createdAt: string; lastSeenAt: string; mandateIds: string[] }>;
  allocations: Record<string, AllocationRecord>;
  missions: Record<string, MissionRecord>;
}

export interface StoreState {
  ready: boolean;
  restored: boolean;
  corruptedBackup?: string;
}

function emptyDoc(): StoreDoc {
  return { version: 1, bundles: {}, receipts: {}, revocations: {}, idempotency: {}, traces: {}, sessions: {}, allocations: {}, missions: {} };
}

let doc: StoreDoc = emptyDoc();
let writeChain: Promise<void> = Promise.resolve();
let state: StoreState = { ready: false, restored: false };

export function storeState(): StoreState {
  return { ...state };
}

/** Must be awaited before accepting requests. */
export async function initStore(): Promise<StoreState> {
  await mkdir(DATA_DIR, { recursive: true });
  if (!existsSync(STORE_PATH)) {
    doc = emptyDoc();
    state = { ready: true, restored: false };
    await persist();
    return state;
  }
  try {
    const parsed = JSON.parse(await readFile(STORE_PATH, 'utf8'));
    if (!parsed || typeof parsed !== 'object') throw new Error('root is not an object');
    const base = emptyDoc();
    doc = {
      version: 1,
      bundles: parsed.bundles && typeof parsed.bundles === 'object'
        ? Object.fromEntries(Object.entries(parsed.bundles).map(([k, v]) => [k, unsealBundle(v)]))
        : {},
      receipts: parsed.receipts && typeof parsed.receipts === 'object' ? parsed.receipts : {},
      revocations: parsed.revocations && typeof parsed.revocations === 'object' ? parsed.revocations : {},
      idempotency: parsed.idempotency && typeof parsed.idempotency === 'object' ? parsed.idempotency : {},
      traces: parsed.traces && typeof parsed.traces === 'object' ? parsed.traces : {},
      sessions: parsed.sessions && typeof parsed.sessions === 'object' ? parsed.sessions : {},
      allocations: parsed.allocations && typeof parsed.allocations === 'object' ? parsed.allocations : {},
      missions: parsed.missions && typeof parsed.missions === 'object' ? parsed.missions : {},
    };
    // Drop invalid records rather than crashing startup.
    for (const [k, b] of Object.entries(doc.bundles)) {
      if (!MandateBundleSchema.safeParse(b).success) delete doc.bundles[k];
    }
    for (const [k, r] of Object.entries(doc.receipts)) {
      if (!SettlementReceiptSchema.safeParse(r).success) delete doc.receipts[k];
    }
    state = { ready: true, restored: true };
    return state;
  } catch (e) {
    const backup = `${STORE_PATH}.corrupt.${Date.now()}`;
    await rename(STORE_PATH, backup);
    doc = emptyDoc();
    state = { ready: true, restored: false, corruptedBackup: path.basename(backup) };
    console.error(`[store] corrupted state moved to ${backup}: ${e instanceof Error ? e.message : String(e)}`);
    await persist();
    return state;
  }
}

export function isReady(): boolean {
  return state.ready;
}

async function persist() {
  const tmp = `${STORE_PATH}.tmp.${process.pid}.${Date.now()}`;
  const snapshot = {
    ...doc,
    bundles: Object.fromEntries(Object.entries(doc.bundles).map(([k, b]) => [k, sealBundle(b)])),
  };
  await writeFile(tmp, JSON.stringify(snapshot, null, 2));
  await rename(tmp, STORE_PATH);
}

/** Serialised atomic persistence: callers await this to guarantee durability. */
export function commit(): Promise<void> {
  writeChain = writeChain.then(() => persist()).catch((e) => {
    console.error('[store] persist failed:', e instanceof Error ? e.message : String(e));
    throw e;
  });
  return writeChain;
}

export async function flush(): Promise<void> {
  await writeChain;
}

export async function saveBundle(bundle: MandateBundle): Promise<void> {
  doc.bundles[bundle.mandate.mandateId] = bundle;
  await commit();
}

export function getAllocation(allocationId: string): AllocationRecord | undefined {
  return doc.allocations[allocationId];
}

export function listAllocations(parentMandateId?: string): AllocationRecord[] {
  const all = Object.values(doc.allocations ?? {});
  return parentMandateId ? all.filter((a) => a.parentMandateId === parentMandateId) : all;
}

export async function saveAllocation(record: AllocationRecord): Promise<void> {
  doc.allocations = doc.allocations ?? {};
  doc.allocations[record.allocationId] = record;
  await commit();
}

export async function deleteAllocation(allocationId: string): Promise<void> {
  if (doc.allocations?.[allocationId]) {
    delete doc.allocations[allocationId];
    await commit();
  }
}

export function getBundle(mandateId: string): MandateBundle | undefined {
  return doc.bundles[mandateId];
}

export function listBundles(): MandateBundle[] {
  return Object.values(doc.bundles);
}

export function listBundlesForSession(sessionId: string): MandateBundle[] {
  return listBundles().filter((b) => b.sessionId === sessionId);
}

export function publicBundleView(bundle: MandateBundle) {
  const { channelSecret, payerSecret, ownerSecret, ...rest } = bundle;
  return {
    ...rest,
    mandateId: bundle.mandate.mandateId,
    label: bundle.mandate.label,
    channel: bundle.mandate.channel,
    payer: bundle.mandate.payer,
    windowSize: bundle.mandate.windowSize,
    maxTime: bundle.mandate.maxTime,
    createdAt: bundle.mandate.createdAt,
  };
}

export async function saveReceipt(receipt: SettlementReceipt): Promise<void> {
  // One authoritative receipt per (mandate, slot): a later digest-bound receipt
  // replaces the initial pending-delivery attestation for the same settlement.
  for (const [id, existing] of Object.entries(doc.receipts)) {
    if (existing.mandateId === receipt.mandateId && existing.slot === receipt.slot) {
      delete doc.receipts[id];
    }
  }
  doc.receipts[receipt.receiptId] = receipt;
  await commit();
}

export function getReceipt(receiptId: string): SettlementReceipt | undefined {
  return doc.receipts[receiptId];
}

export function listReceipts(mandateId?: string): SettlementReceipt[] {
  const all = Object.values(doc.receipts);
  return mandateId ? all.filter((r) => r.mandateId === mandateId) : all;
}

export async function saveRevocation(entry: RevocationEntry): Promise<void> {
  const arr = doc.revocations[entry.mandateId] ?? [];
  arr.push(entry);
  doc.revocations[entry.mandateId] = arr;
  await commit();
}

export function getRevocations(mandateId?: string): RevocationEntry[] | Record<string, RevocationEntry[]> {
  if (mandateId) return doc.revocations[mandateId] ?? [];
  return doc.revocations;
}

export async function saveIdempotency(scope: string, key: string, response: unknown): Promise<void> {
  doc.idempotency[`${scope}:${key}`] = { key, response, createdAt: new Date().toISOString() };
  await commit();
}

export function getIdempotency(scope: string, key: string): unknown | undefined {
  return doc.idempotency[`${scope}:${key}`]?.response;
}

export async function saveTrace(trace: AgentTrace): Promise<void> {
  doc.traces[trace.traceId] = trace;
  await commit();
}

export function listTraces(limit = 20): AgentTrace[] {
  return Object.values(doc.traces).sort((a, b) => b.startedAt.localeCompare(a.startedAt)).slice(0, limit);
}

export function listTracesForSession(sessionId: string, mandateId?: string, limit = 20): AgentTrace[] {
  return Object.values(doc.traces)
    .filter((t) => t.sessionId === sessionId && (!mandateId || t.mandateId === mandateId))
    .sort((a, b) => b.startedAt.localeCompare(a.startedAt))
    .slice(0, limit);
}

export async function touchSession(sessionId: string, mandateId?: string): Promise<void> {
  const now = new Date().toISOString();
  const existing = doc.sessions[sessionId] ?? { createdAt: now, lastSeenAt: now, mandateIds: [] };
  existing.lastSeenAt = now;
  if (mandateId && !existing.mandateIds.includes(mandateId)) existing.mandateIds.push(mandateId);
  doc.sessions[sessionId] = existing;
  await commit();
}

export function getSession(sessionId: string) {
  return doc.sessions[sessionId];
}

export function listSessionIds(): string[] {
  return Object.keys(doc.sessions);
}

export async function saveMission(mission: MissionRecord): Promise<void> {
  doc.missions = doc.missions ?? {};
  doc.missions[mission.missionId] = mission;
  await commit();
}

export function getMission(missionId: string): MissionRecord | undefined {
  return doc.missions?.[missionId];
}

export function listMissionsForSession(sessionId: string): MissionRecord[] {
  return Object.values(doc.missions ?? {})
    .filter((m) => m.sessionId === sessionId)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}
