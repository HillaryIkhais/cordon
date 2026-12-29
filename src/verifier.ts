import { hashCanonical } from './hash.ts';
import { verifyObject } from './keys.ts';
import { computeReceiptId, verifyReceiptSignature } from './receipts.ts';
import type {
  SettlementReceipt,
  Mandate,
  LedgerAdapter,
  VerificationResult,
  ErrorCode,
  CheckRecord,
} from './protocol.ts';
import { SettlementReceiptSchema, MandateSchema, xlmToStroops } from './protocol.ts';

function check(name: string, ok: boolean, detail?: string): CheckRecord {
  return { name, ok, ...(detail ? { detail } : undefined) };
}

const SLEEP = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Verifies a settlement receipt. Cheap cryptographic/schema checks run before
 * any Horizon query so malformed receipts fail fast and cannot crash the server.
 *
 * A receipt signed by Cordon's auditor key is a service-side attestation, NOT
 * an owner signature or an external neutral authority. The decisive proof of
 * payment is the matching ledger transaction checked below.
 */
export async function verifyReceipt(
  receipt: unknown,
  mandate: unknown,
  ledger: LedgerAdapter,
  opts?: {
    expectedAuditorPublicKey?: string;
    expectedOwnerPublicKey?: string;
    expectedChannelSequence?: string;
    retries?: number;
  },
): Promise<VerificationResult> {
  const errors: ErrorCode[] = [];
  const checks: CheckRecord[] = [];
  const fail = (code: ErrorCode) => { if (!errors.includes(code)) errors.push(code); };
  const rec = receipt as Partial<SettlementReceipt> | null;
  const receiptId = typeof rec?.receiptId === 'string' ? rec.receiptId : '';

  // 1 Schema validation — fail closed before any property access.
  const rParse = SettlementReceiptSchema.safeParse(receipt);
  const mParse = MandateSchema.safeParse(mandate);
  if (!rParse.success || !mParse.success) {
    fail('RECEIPT_TAMPERED');
    checks.push(check('schema', false, !rParse.success ? 'receipt failed Zod validation' : 'mandate failed Zod validation'));
    return { ok: false, receiptId, checks, errors };
  }
  checks.push(check('schema', true));
  const r = rParse.data;
  const m = mParse.data;

  // Every cheap cryptographic check short-circuits immediately: malformed or
  // tampered receipts must never trigger slow Horizon queries.
  const finishEarly = (): VerificationResult => ({ ok: false, receiptId: r.receiptId, checks, errors });

  // 2 Receipt ID canonical hash
  const expectedId = computeReceiptId(r);
  const idOk = expectedId === r.receiptId;
  checks.push(check('receiptId', idOk, idOk ? undefined : `expected ${expectedId}`));
  if (!idOk) { fail('RECEIPT_TAMPERED'); return finishEarly(); }

  // 3 Owner mandate signature
  const { ownerSignature, ...mandateBody } = m;
  const ownerOk =
    verifyObject(mandateBody, ownerSignature, m.ownerPublicKey) &&
    (!opts?.expectedOwnerPublicKey || m.ownerPublicKey === opts.expectedOwnerPublicKey);
  checks.push(check('ownerMandateSignature', ownerOk));
  if (!ownerOk) { fail('MANDATE_SIGNATURE_INVALID'); return finishEarly(); }

  // 4 Auditor signature (service-side attestation; missing signature fails closed)
  const auditorOk = verifyReceiptSignature(r, opts?.expectedAuditorPublicKey);
  checks.push(check('auditorSignature', auditorOk, auditorOk ? undefined : 'missing, invalid, or unexpected auditor identity'));
  if (!auditorOk) { fail('RECEIPT_TAMPERED'); return finishEarly(); }

  // 5 Mandate ID and policy hash linkage
  const linkOk = m.mandateId === r.mandateId && m.policyHash === r.policyHash;
  checks.push(check('mandatePolicyLink', linkOk));
  if (!linkOk) { fail('RECEIPT_TAMPERED'); return finishEarly(); }

  // 6 Commitment for slot and exact field equality
  const commitment = m.commitments.find((c) => c.slot === r.slot);
  const commitmentExists = Boolean(commitment);
  checks.push(check('commitmentExists', commitmentExists));
  if (!commitment) {
    fail('COMMITMENT_MISMATCH');
    return { ok: false, receiptId: r.receiptId, checks, errors };
  }
  const fieldOk =
    commitment.seq === r.seq &&
    commitment.destination === r.destination &&
    commitment.amountStroops === r.amountStroops &&
    commitment.commitmentHash === r.commitmentHash &&
    m.channel === r.channel &&
    m.payer === r.payer &&
    m.maxTime === r.maxTime;
  checks.push(check('commitmentFields', fieldOk));
  if (!fieldOk) { fail('COMMITMENT_MISMATCH'); return finishEarly(); }

  // 7 Recompute canonical commitment hash
  const recomputed = hashCanonical({
    mandateId: r.mandateId,
    policyHash: r.policyHash,
    slot: r.slot,
    seq: r.seq,
    payer: r.payer,
    destination: r.destination,
    amountStroops: r.amountStroops,
    maxTime: r.maxTime,
  });
  const hashOk = recomputed === r.commitmentHash;
  checks.push(check('commitmentHashRecompute', hashOk));
  if (!hashOk) { fail('COMMITMENT_MISMATCH'); return finishEarly(); }

  // 8 Settlement mode must match the active ledger network
  const modeOk = r.settlementMode === ledger.network;
  checks.push(check('networkMode', modeOk, modeOk ? undefined : `receipt ${r.settlementMode} vs ledger ${ledger.network}`));
  if (!modeOk) { fail('LEDGER_MISMATCH'); return finishEarly(); }

  // All cheap checks passed; query Horizon for the actual ledger transaction.
  const retries = opts?.retries ?? (ledger.network === 'stellar-testnet' ? 3 : 0);
  let fact: Awaited<ReturnType<LedgerAdapter['getTransaction']>> = null;
  let lastError: unknown = null;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      fact = await ledger.getTransaction(r.txHash);
      if (fact) break;
    } catch (e) {
      lastError = e;
    }
    if (attempt < retries) await SLEEP(600 * (attempt + 1));
  }
  checks.push(check('ledgerTxExists', Boolean(fact), fact ? undefined : lastError ? String(lastError) : `tx ${r.txHash} not found`));
  if (!fact) {
    fail('LEDGER_MISMATCH');
    return { ok: false, receiptId: r.receiptId, checks, errors };
  }

  const ledgerFact: Record<string, unknown> = {
    hash: fact.hash,
    ledger: fact.ledger,
    successful: fact.successful,
    sourceAccount: fact.sourceAccount,
    seqNum: fact.seqNum,
    memoType: fact.memoType,
    memoHex: fact.memoHex,
    minTime: fact.minTime,
    maxTime: fact.maxTime,
    feeCharged: fact.feeCharged,
    operations: fact.operations,
  };

  // 9 Exact ledger settlement facts
  const paymentOps = fact.operations.filter((o) => o.type === 'payment');
  let exactPayment = false;
  let amountError = '';
  for (const o of paymentOps) {
    try {
      if (
        (o.source ?? fact.sourceAccount) === r.payer &&
        o.destination === r.destination &&
        o.assetType === 'native' &&
        !o.assetCode &&
        xlmToStroops(String(o.amount)) === r.amountStroops
      ) {
        exactPayment = true;
        break;
      }
    } catch (e) {
      amountError = e instanceof Error ? e.message : String(e);
    }
  }
  const timeBoundsOk = fact.maxTime !== undefined && fact.maxTime === r.maxTime;
  const ledgerOk = fact.ledger === r.ledger;
  const opOk =
    fact.successful === true &&
    fact.sourceAccount === r.channel &&
    fact.seqNum === r.seq &&
    fact.memoType === 'hash' &&
    fact.memoHex === r.commitmentHash &&
    timeBoundsOk &&
    ledgerOk &&
    paymentOps.length === 1 &&
    exactPayment;
  checks.push(check('ledgerSuccessful', fact.successful === true));
  checks.push(check('channelAndSequence', fact.sourceAccount === r.channel && fact.seqNum === r.seq));
  checks.push(check('memoHashCommitment', fact.memoType === 'hash' && fact.memoHex === r.commitmentHash));
  checks.push(check('ledgerNumber', ledgerOk, `fact.ledger=${fact.ledger}, receipt.ledger=${r.ledger}`));
  checks.push(check('timeBounds', timeBoundsOk, `max_time=${fact.maxTime ?? 'none'}, mandate maxTime=${r.maxTime}`));
  checks.push(check('paymentOperationExact', exactPayment, amountError || undefined));
  if (!opOk) fail('LEDGER_MISMATCH');

  // 10 Revocation state — a settled payment stays SETTLED after later revocation.
  const fenced = opts?.expectedChannelSequence !== undefined &&
    BigInt(opts.expectedChannelSequence) > BigInt(r.seq) &&
    fact.successful === false;
  checks.push(check('revocationState', !fenced, fenced ? 'slot was fenced before settlement' : 'settled payment unaffected by later revocation'));
  if (fenced) fail('CHANNEL_FENCED');

  return {
    ok: errors.length === 0,
    receiptId: r.receiptId,
    checks,
    errors,
    ledgerFact,
  };
}
