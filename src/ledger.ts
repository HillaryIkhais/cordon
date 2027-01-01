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
import type { LedgerAdapter, LedgerTxFact, SubmitResult } from './protocol.ts';
import { HORIZON_URL, NETWORK_PASSPHRASE } from './config.ts';

const SLEEP = (ms: number) => new Promise((r) => setTimeout(r, ms));

function expectedHashFromXdr(xdr: string): string {
  return Buffer.from(TransactionBuilder.fromXDR(xdr, NETWORK_PASSPHRASE).hash()).toString('hex');
}

function extractHorizonCode(data: any): string | undefined {
  if (!data) return undefined;
  let obj = data;
  if (typeof obj === 'string') {
    try { obj = JSON.parse(obj); } catch { return undefined; }
  }
  return (
    obj?.extras?.result_codes?.transaction ??
    obj?.result_codes?.transaction ??
    obj?.extras?.result_codes?.operation ??
    (typeof obj?.code === 'string' && obj.code.startsWith('tx_') ? obj.code : undefined) ??
    (typeof obj?.title === 'string' && obj.title.startsWith('tx_') ? obj.title : undefined)
  );
}

function parseHorizonSubmitError(err: any): { code?: string; status?: number; message: string } {
  const status = err?.response?.status ?? err?.status;
  let code = extractHorizonCode(err?.response?.data);
  const message = err instanceof Error ? err.message : String(err);
  if (!code) {
    const match = message.match(/tx_[a-z_]+/);
    if (match) code = match[0];
  }
  return { code, status, message };
}

type AnyRecord = any;

const MEMO_HASH = 'hash';

function memoToHex(memo: unknown, memoType?: string): string | undefined {
  if (memoType && memoType !== MEMO_HASH) return undefined;
  // Horizon returns memo as a base64 string alongside memo_type: 'hash'.
  if (typeof memo === 'string' && memo.length > 0) {
    try {
      const bytes = Buffer.from(memo, 'base64');
      return bytes.length === 32 ? bytes.toString('hex') : undefined;
    } catch {
      return undefined;
    }
  }
  if (!memo || typeof memo !== 'object') return undefined;
  // Stellar SDK Transaction.memo is { type: 'hash', value: Buffer }.
  const m = memo as { type?: string; value?: string | Uint8Array };
  if ((!m.type || m.type === MEMO_HASH) && m.value) {
    try {
      const bytes = typeof m.value === 'string'
        ? Buffer.from(m.value, 'base64')
        : Buffer.from(m.value);
      return bytes.length === 32 ? bytes.toString('hex') : undefined;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function mapOp(op: AnyRecord): AnyRecord {
  // Horizon uses snake_case op types; normalize to SDK-style camelCase.
  const type = op.type === 'bump_sequence' ? 'bumpSequence' : String(op.type ?? '');
  const out: AnyRecord = { type };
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
    let last: unknown;
    for (let i = 0; i < 3; i++) {
      try {
        const res = await fetch(`${this.horizonUrl}${path}`, { signal: AbortSignal.timeout(8_000) });
        if (!res.ok) {
          const err: any = new Error(`HTTP ${res.status} for ${path}`);
          err.status = res.status;
          throw err;
        }
        return await res.json();
      } catch (e) {
        last = e;
        // Do not retry deterministic client errors (especially 404 for missing txs).
        const status = (e as any)?.status;
        if (status && status >= 400 && status < 500 && status !== 429) throw e;
        await new Promise((r) => setTimeout(r, 400 * (i + 1)));
      }
    }
    throw last;
  }

  async loadAccountSequence(account: string): Promise<string> {
    let lastError: any;
    for (let i = 0; i < 3; i++) {
      try {
        const acc: AnyRecord = await this.fetchJson(`/accounts/${account}`);
        return String(acc.sequence);
      } catch (e) {
        lastError = e;
        await new Promise((r) => setTimeout(r, 500 * (i + 1)));
      }
    }
    throw lastError;
  }

  async submitEnvelope(xdr: string): Promise<{ hash: string; ledger: number }> {
    const raw = await this.submitEnvelopeRaw(xdr);
    if (!raw.ok || !raw.hash || raw.ledger === undefined) {
      throw new Error(raw.code ?? raw.message ?? 'submission failed');
    }
    return { hash: raw.hash, ledger: raw.ledger };
  }

  /** Returns exact Horizon result code (e.g. tx_bad_seq) without throwing. */
  async submitEnvelopeRaw(xdr: string): Promise<SubmitResult> {
    const hash = expectedHashFromXdr(xdr);
    const tx = TransactionBuilder.fromXDR(xdr, NETWORK_PASSPHRASE);
    try {
      const res: AnyRecord = await this.server.submitTransaction(tx as any);
      return { ok: true, hash: String(res.hash ?? hash), ledger: Number(res.ledger) };
    } catch (err) {
      const parsed = parseHorizonSubmitError(err);
      // Ambiguous failure: the tx may have settled even though the HTTP response failed.
      let recovered: LedgerTxFact | null = null;
      for (let i = 0; i < 3; i++) {
        try {
          recovered = await this.getTransaction(hash);
          if (recovered) break;
        } catch {}
        await SLEEP(750 * (i + 1));
      }
      if (recovered) {
        // A tx included in a ledger can still fail at the operation level.
        // Never report a failed settlement as successful just because Horizon
        // returned a timeout/5xx on submission.
        if (!recovered.successful) {
          return {
            ok: false,
            code: parsed.code ?? 'tx_failed',
            status: parsed.status,
            message: `Ledger transaction ${recovered.hash} failed (tx_failed)`,
            hash: recovered.hash,
          };
        }
        return { ok: true, hash: recovered.hash, ledger: recovered.ledger, reconciled: true };
      }
      return { ok: false, code: parsed.code, status: parsed.status, message: parsed.message, hash };
    }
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

  async getTransactionsForAccount(
    account: string,
    limit = 100,
    seqRange?: { min: string; max: string },
  ): Promise<LedgerTxFact[]> {
    let records: AnyRecord[];
    try {
      // /accounts/{account}/transactions includes transactions where the account
      // is the tx source or an operation source (e.g. BumpSequence), unlike the
      // broad /transactions?account= index.
      const res: AnyRecord = await this.fetchJson(
        `/accounts/${account}/transactions?limit=${limit}&order=desc`,
      );
      records = res._embedded?.records ?? res.records ?? [];
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      throw new Error(`getTransactionsForAccount(${account}) failed: ${msg}`);
    }

    // Only fetch operation details for source-account transactions inside the
    // mandate's sequence window; every other tx costs a Horizon round-trip.
    if (seqRange) {
      const min = BigInt(seqRange.min);
      const max = BigInt(seqRange.max);
      records = records.filter((rec) => {
        if (rec.source_account !== account) return false;
        const seq = BigInt(String(rec.source_account_sequence ?? '0'));
        return seq >= min && seq <= max;
      });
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
  const memoHex = memoToHex(rec.memo, String(rec.memo_type ?? ''));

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
    const res = await this.submitEnvelopeRaw(xdr);
    if (!res.ok || !res.hash || res.ledger === undefined) {
      throw new Error(res.code ?? res.message ?? 'submission rejected');
    }
    return { hash: res.hash, ledger: res.ledger };
  }

  async submitEnvelopeRaw(xdr: string): Promise<SubmitResult> {
    let tx: any;
    try {
      tx = TransactionBuilder.fromXDR(xdr, NETWORK_PASSPHRASE);
    } catch (e) {
      return { ok: false, code: 'tx_malformed', message: String(e) };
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
        // Horizon reports payment amounts in decimal XLM; keep LedgerTxFact uniform.
        const amount = String(typeof op.amount === 'function' ? op.amount().toString() : op.amount);
        paymentOps.push({ type: 'payment', source: opSource, destination: dest, assetType: 'native', assetCode: undefined, amount, bumpTo: undefined });
      }
      if (type === 'bumpSequence') {
        const bumpTo = typeof op.bumpTo === 'function' ? op.bumpTo().toString() : String(op.bumpTo);
        bumpOps.push({ type: 'bumpSequence', source: (typeof op.source === 'function' ? op.source() : op.source) ?? source, bumpTo, destination: undefined, assetType: undefined, assetCode: undefined, amount: undefined });
      }
    }

    // Enforce Stellar sequence-fencing semantics in the offline fixture ledger.
    const currentSeq = BigInt(this.sequences.get(source) ?? '1');
    if (BigInt(seq) !== currentSeq + 1n) {
      return { ok: false, code: 'tx_bad_seq', message: `fixture bad_seq: expected ${(currentSeq + 1n).toString()}, got ${seq}` };
    }
    for (const b of bumpOps) {
      const target = String(b.source ?? source);
      const bumpTo = BigInt(String(b.bumpTo));
      const existing = BigInt(this.sequences.get(target) ?? '1');
      if (bumpTo > existing) this.sequences.set(target, bumpTo.toString());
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
    // Stellar sets the source account's sequence to the submitted tx's seqNum
    // (or a higher bumpTo), not seqNum + 1.
    const after = BigInt(this.sequences.get(source) ?? '1');
    const next = BigInt(seq) > after ? BigInt(seq) : after;
    this.sequences.set(source, next.toString());
    return { ok: true, hash, ledger };
  }

  async getTransaction(hash: string): Promise<LedgerTxFact | null> {
    return this.txs.get(hash) ?? null;
  }

  async getTransactionsForAccount(
    account: string,
    limit = 100,
    seqRange?: { min: string; max: string },
  ): Promise<LedgerTxFact[]> {
    const hashes = (this.byAccount.get(account) ?? []).slice(0, limit);
    return hashes
      .map((h) => this.txs.get(h)!)
      .filter(Boolean)
      .filter((tx) => !seqRange || (
        tx.sourceAccount === account &&
        BigInt(tx.seqNum) >= BigInt(seqRange.min) &&
        BigInt(tx.seqNum) <= BigInt(seqRange.max)
      ));
  }

  injectFailure(hash: string) {
    this.txs.delete(hash);
  }
}
