import {
  Asset,
  BASE_FEE,
  Horizon,
  Keypair,
  Memo,
  Networks,
  Operation,
  TransactionBuilder,
} from '@stellar/stellar-sdk';
import type { LedgerAdapter, LedgerTxFact } from './protocol.ts';
import { HORIZON_URL, NETWORK_PASSPHRASE } from './config.ts';
import { xlmToStroops } from './protocol.ts';

type AnyRecord = any;

const MEMO_HASH = 'hash';

function memoToHex(memo: unknown): string | undefined {
  if (!memo || typeof memo !== 'object') return undefined;
  const m = memo as { type?: string; value?: string };
  if (m.type === MEMO_HASH && m.value) {
    try {
      return Buffer.from(m.value, 'base64').toString('hex');
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function mapOp(op: AnyRecord): AnyRecord {
  const out: AnyRecord = { type: op.type };
  if (op.source_account) out.source = op.source_account;
  if (op.from) out.from = op.from;
  if (op.to) out.destination = op.to;
  if (op.amount !== undefined) out.amount = op.amount;
  if (op.asset_type) out.assetType = op.asset_type;
  if (op.asset_code) out.assetCode = op.asset_code;
  if (op.bump_to) out.bumpTo = String(op.bump_to);
  return out;
}

export class StellarTestnetAdapter implements LedgerAdapter {
  readonly network: 'stellar-testnet' = 'stellar-testnet';
  private server: Horizon.Server;
  private horizonUrl: string;

  constructor(horizonUrl = HORIZON_URL) {
    this.server = new Horizon.Server(horizonUrl);
    this.horizonUrl = horizonUrl;
  }

  private async fetchJson(path: string): Promise<AnyRecord> {
    const res = await fetch(`${this.horizonUrl}${path}`);
    if (!res.ok) throw new Error(`HTTP ${res.status} for ${path}`);
    return res.json();
  }

  async loadAccountSequence(account: string): Promise<string> {
    let lastError: any;
    for (let i = 0; i < 5; i++) {
      try {
        const acc: AnyRecord = await this.fetchJson(`/accounts/${account}`);
        return String(acc.sequence);
      } catch (e) {
        lastError = e;
        await new Promise((r) => setTimeout(r, 1000 * (i + 1)));
      }
    }
    throw lastError;
  }

  async submitEnvelope(xdr: string): Promise<{ hash: string; ledger: number }> {
    const tx = TransactionBuilder.fromXDR(xdr, NETWORK_PASSPHRASE);
    const res: AnyRecord = await this.server.submitTransaction(tx as any);
    return { hash: String(res.hash), ledger: Number(res.ledger) };
  }

  async getTransaction(hash: string): Promise<LedgerTxFact | null> {
    let rec: AnyRecord;
    try {
      rec = await this.fetchJson(`/transactions/${hash}`);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (/404|not found/i.test(msg)) return null;
      throw new Error(`getTransaction(${hash}) failed: ${msg}`);
    }
    const ops: AnyRecord[] = await this.operationsFor(hash).catch(() => []);
    return mapTransactionRecord(rec, ops);
  }

  async getTransactionsForAccount(account: string, limit = 100): Promise<LedgerTxFact[]> {
    let records: AnyRecord[];
    try {
      const res: AnyRecord = await this.fetchJson(
        `/transactions?account=${account}&limit=${limit}&order=desc`,
      );
      records = res._embedded?.records ?? res.records ?? [];
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      throw new Error(`getTransactionsForAccount(${account}) failed: ${msg}`);
    }

    const facts: LedgerTxFact[] = [];
    const concurrency = 4;
    for (let i = 0; i < records.length; i += concurrency) {
      const batch = records.slice(i, i + concurrency);
      await Promise.all(
        batch.map(async (rec) => {
          const ops: AnyRecord[] = await this.operationsFor(String(rec.hash)).catch(() => []);
          facts.push(mapTransactionRecord(rec, ops));
        }),
      );
    }
    return facts;
  }

  private async operationsFor(hash: string): Promise<AnyRecord[]> {
    const res: AnyRecord = await this.fetchJson(`/transactions/${hash}/operations?limit=200`);
    return (res._embedded?.records ?? res.records ?? []).map(mapOp);
  }
}

function mapTransactionRecord(rec: AnyRecord, ops: AnyRecord[]): LedgerTxFact {
  const preconditions = (rec.preconditions ?? {}) as AnyRecord;
  const timebounds = (preconditions.timebounds ?? {}) as AnyRecord;
  const maxTime = timebounds.max_time ? Number(timebounds.max_time) : undefined;
  const minTime = timebounds.min_time ? Number(timebounds.min_time) : undefined;
  const memoHex = memoToHex(rec.memo);

  return {
    hash: String(rec.hash),
    ledger: Number(rec.ledger),
    successful: Boolean(rec.successful),
    createdAt: String(rec.created_at),
    sourceAccount: String(rec.source_account),
    seqNum: String(rec.source_account_sequence),
    feeCharged: String(rec.fee_charged ?? ''),
    memoType: String(rec.memo_type ?? 'none'),
    memoHex,
    maxTime,
    minTime,
    operations: ops.map((o) => ({
      type: String(o.type ?? ''),
      source: (o.source as string) ?? undefined,
      destination: (o.destination as string) ?? undefined,
      assetType: (o.assetType as string) ?? undefined,
      assetCode: (o.assetCode as string) ?? undefined,
      amount: (o.amount as string) ?? undefined,
      bumpTo: (o.bumpTo as string) ?? undefined,
    })),
  };
}

// ---------------------------------------------------------------------------
// Fixture (offline / deterministic) adapter
// ---------------------------------------------------------------------------

export class FixtureLedgerAdapter implements LedgerAdapter {
  readonly network: 'fixture' = 'fixture';
  private sequences = new Map<string, string>();
  private txs = new Map<string, LedgerTxFact>();
  private byAccount = new Map<string, string[]>();
  private ledgerCounter = 1;

  setSequence(account: string, seq: string | number) {
    this.sequences.set(account, String(seq));
  }

  addTx(fact: LedgerTxFact) {
    this.txs.set(fact.hash, fact);
    const arr = this.byAccount.get(fact.sourceAccount) ?? [];
    arr.unshift(fact.hash);
    this.byAccount.set(fact.sourceAccount, arr);
    this.ledgerCounter = Math.max(this.ledgerCounter, fact.ledger + 1);
  }

  private nextHash() {
    return Buffer.from(`${Date.now()}:${this.ledgerCounter++}:${Math.random()}`).toString('hex').slice(0, 64);
  }

  async loadAccountSequence(account: string): Promise<string> {
    return this.sequences.get(account) ?? '1';
  }

  async submitEnvelope(xdr: string): Promise<{ hash: string; ledger: number }> {
    let tx: any;
    try {
      tx = TransactionBuilder.fromXDR(xdr, NETWORK_PASSPHRASE);
    } catch (e) {
      throw new Error(`Cannot parse envelope XDR: ${e instanceof Error ? e.message : String(e)}`);
    }

    const source: string = tx.source ?? '';
    const seq: string = tx.sequence ? tx.sequence.toString() : '0';

    const memoHex = memoToHex(tx.memo);
    const paymentOps: AnyRecord[] = [];
    const bumpOps: AnyRecord[] = [];
    const ops = tx.operations ?? [];
    for (const op of ops) {
      const type = op.type ?? op.type?.();
      if (type === 'payment') {
        const opSource = op.source ?? source;
        const dest = typeof op.destination === 'function' ? op.destination() : op.destination;
        const amount = xlmToStroops(String(typeof op.amount === 'function' ? op.amount().toString() : op.amount));
        paymentOps.push({ type: 'payment', source: opSource, destination: dest, assetType: 'native', assetCode: undefined, amount, bumpTo: undefined });
      }
      if (type === 'bumpSequence') {
        const bumpTo = typeof op.bumpTo === 'function' ? op.bumpTo().toString() : String(op.bumpTo);
        bumpOps.push({ type: 'bumpSequence', source: (typeof op.source === 'function' ? op.source() : op.source) ?? source, bumpTo, destination: undefined, assetType: undefined, assetCode: undefined, amount: undefined });
      }
    }

    const maxTime = tx.timeBounds ? Number(tx.timeBounds.maxTime) : undefined;
    const hash = this.nextHash();
    const ledger = this.ledgerCounter++;
    const fact: LedgerTxFact = {
      hash,
      ledger,
      successful: true,
      createdAt: new Date().toISOString(),
      sourceAccount: source,
      seqNum: seq,
      feeCharged: BASE_FEE.toString(),
      memoType: 'hash',
      memoHex,
      maxTime,
      minTime: undefined,
      operations: [...paymentOps, ...bumpOps],
    };
    this.addTx(fact);
    this.sequences.set(source, (BigInt(seq) + 1n).toString());
    return { hash, ledger };
  }

  async getTransaction(hash: string): Promise<LedgerTxFact | null> {
    return this.txs.get(hash) ?? null;
  }

  async getTransactionsForAccount(account: string, limit = 100): Promise<LedgerTxFact[]> {
    const hashes = (this.byAccount.get(account) ?? []).slice(0, limit);
    return hashes.map((h) => this.txs.get(h)!).filter(Boolean);
  }

  injectFailure(hash: string) {
    this.txs.delete(hash);
  }
}
