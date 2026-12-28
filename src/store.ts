import { mkdir, readFile, writeFile, rename } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import type { MandateBundle, SettlementReceipt } from './protocol.ts';

const DATA_DIR = process.env.CORDON_DATA_DIR ?? path.join(process.cwd(), 'data');
const STORE_PATH = path.join(DATA_DIR, 'cordon.json');

interface StoreDoc {
  bundles: Record<string, MandateBundle>;
  receipts: Record<string, SettlementReceipt>;
  revocations: Record<string, Array<{ mandateId: string; txHash: string; ledger: number; createdAt: string }>>;
}

function emptyDoc(): StoreDoc {
  return { bundles: {}, receipts: {}, revocations: {} };
}

let doc: StoreDoc | null = null;
let dirty = false;
let saveTimer: NodeJS.Timeout | null = null;

async function ensureLoaded() {
  if (doc) return doc;
  await mkdir(DATA_DIR, { recursive: true });
  if (existsSync(STORE_PATH)) {
    try {
      doc = JSON.parse(await readFile(STORE_PATH, 'utf8'));
    } catch {
      doc = emptyDoc();
    }
  } else {
    doc = emptyDoc();
  }
  return doc;
}

function scheduleSave() {
  if (saveTimer) return;
  dirty = true;
  saveTimer = setTimeout(async () => {
    saveTimer = null;
    if (!doc || !dirty) return;
    dirty = false;
    const tmp = STORE_PATH + `.tmp.${process.pid}`;
    await writeFile(tmp, JSON.stringify(doc, null, 2));
    await rename(tmp, STORE_PATH);
  }, 200);
}

export async function saveBundle(bundle: MandateBundle) {
  const d = await ensureLoaded();
  if (!d) throw new Error('store not loaded');
  d.bundles[bundle.mandate.mandateId] = bundle;
  scheduleSave();
}

export function getBundle(mandateId: string): MandateBundle | undefined {
  if (!doc) return undefined;
  return doc.bundles[mandateId];
}

export function listBundles() {
  if (!doc) return [];
  return Object.values(doc.bundles).map(publicBundleView);
}

export function publicBundleView(bundle: MandateBundle) {
  const { channelSecret, payerSecret, ownerSecret, ...rest } = bundle;
  return rest;
}

export function saveReceipt(receipt: SettlementReceipt) {
  if (!doc) throw new Error('store not loaded');
  doc!.receipts[receipt.receiptId] = receipt;
  scheduleSave();
}

export function getReceipt(receiptId: string): SettlementReceipt | undefined {
  if (!doc) return undefined;
  return doc!.receipts[receiptId];
}

export function listReceipts(mandateId?: string) {
  if (!doc) return [];
  const all = Object.values(doc!.receipts);
  return mandateId ? all.filter((r) => r.mandateId === mandateId) : all;
}

export function saveRevocation(entry: { mandateId: string; txHash: string; ledger: number; createdAt: string }) {
  if (!doc) throw new Error('store not loaded');
  const arr = doc!.revocations[entry.mandateId] ?? [];
  arr.push(entry);
  doc!.revocations[entry.mandateId] = arr;
  scheduleSave();
}

export function getRevocations(mandateId?: string) {
  if (!doc) return {};
  if (mandateId) return doc!.revocations[mandateId] ?? [];
  return doc!.revocations;
}

export async function flush() {
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  if (!doc || !dirty) return;
  dirty = false;
  const tmp = STORE_PATH + `.tmp.${process.pid}`;
  await writeFile(tmp, JSON.stringify(doc, null, 2));
  await rename(tmp, STORE_PATH);
}
