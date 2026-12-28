import { hashCanonical, canonicalJson } from './hash.ts';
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

export async function verifyReceipt(
  receipt: SettlementReceipt,
  mandate: Mandate,
  ledger: LedgerAdapter,
  opts?: { expectedChannelSequence?: string },
): Promise<VerificationResult> {
  const errors: ErrorCode[] = [];
  const checks: CheckRecord[] = [];

  // 1 Zod validity
  const rParse = SettlementReceiptSchema.safeParse(receipt);
  const mParse = MandateSchema.safeParse(mandate);
  if (!rParse.success || !mParse.success) {
    errors.push('RECEIPT_TAMPERED');
    checks.push(check('schema', false, 'receipt or mandate failed Zod validation'));
  } else {
    checks.push(check('schema', true));
  }

  // 2 receiptId recomputation
  const expectedId = computeReceiptId(receipt);
  const idOk = expectedId === receipt.receiptId;
  checks.push(check('receiptId', idOk, idOk ? undefined : `expected ${expectedId}`));
  if (!idOk) errors.push('RECEIPT_TAMPERED');

  // 3 mandate owner signature (local, no Agent A import)
  const { ownerSignature, ...rest } = mandate; // rest includes ownerPublicKey, matching what was signed
  const sigOk = verifyObject(rest, ownerSignature, mandate.ownerPublicKey);
  checks.push(check('mandateSignature', sigOk));
  if (!sigOk) errors.push('MANDATE_SIGNATURE_INVALID');

  // 4 mandateId / policyHash linkage
  const linkOk = mandate.mandateId === receipt.mandateId && mandate.policyHash === receipt.policyHash;
  checks.push(check('mandateReceiptLink', linkOk));
  if (!linkOk) errors.push('RECEIPT_TAMPERED');

  // 5 commitment exists for slot
  const commitment = mandate.commitments.find((c) => c.slot === receipt.slot);
  checks.push(check('commitmentExists', Boolean(commitment)));
  if (!commitment) {
    checks.push(check('commitmentFields', false));
    return { ok: false, receiptId: receipt.receiptId, checks, errors, ledgerFact: undefined };
  }

  const fieldOk =
    commitment.seq === receipt.seq &&
    commitment.destination === receipt.destination &&
    commitment.amountStroops === receipt.amountStroops &&
    commitment.commitmentHash === receipt.commitmentHash;
  checks.push(check('commitmentFields', fieldOk));
  if (!fieldOk) errors.push('COMMITMENT_MISMATCH');

  // 6 recompute commitment hash
  const recomputed = hashCanonical({
    mandateId: receipt.mandateId,
    policyHash: receipt.policyHash,
    slot: receipt.slot,
    seq: receipt.seq,
    payer: receipt.payer,
    destination: receipt.destination,
    amountStroops: receipt.amountStroops,
    maxTime: receipt.maxTime,
  });
  const hashOk = recomputed === receipt.commitmentHash;
  checks.push(check('commitmentHashRecompute', hashOk));
  if (!hashOk) errors.push('COMMITMENT_MISMATCH');

  // 7 auditor signature
  const auditorOk = verifyReceiptSignature(receipt);
  checks.push(check('auditorSignature', auditorOk, auditorOk ? undefined : 'missing or invalid auditor signature'));
  if (!auditorOk) errors.push('RECEIPT_TAMPERED');

  // 8 fetch ledger tx (with retry for Horizon indexing delay)
  let fact: any = null;
  let lastError: any = null;
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      fact = await ledger.getTransaction(receipt.txHash);
      if (fact) break;
    } catch (e) {
      lastError = e;
    }
    await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)));
  }
  if (!fact) {
    checks.push(check('ledgerTxExists', false, `tx ${receipt.txHash} not found after retries`));
    errors.push('LEDGER_MISMATCH');
    return { ok: false, receiptId: receipt.receiptId, checks, errors, ledgerFact: undefined };
  }
  checks.push(check('ledgerTxExists', true));

  // 9 ledger facts
  const ledgerFact: Record<string, unknown> = {
    hash: fact.hash,
    ledger: fact.ledger,
    successful: fact.successful,
    sourceAccount: fact.sourceAccount,
    seqNum: fact.seqNum,
    memoType: fact.memoType,
    memoHex: fact.memoHex,
    maxTime: fact.maxTime,
    feeCharged: fact.feeCharged,
    operations: fact.operations,
  };

  const opOk =
    fact.successful === true &&
    fact.sourceAccount === receipt.channel &&
    fact.seqNum === receipt.seq &&
    fact.memoType === 'hash' &&
    fact.memoHex === receipt.commitmentHash &&
    (fact.maxTime ?? -1) === receipt.maxTime &&
    fact.operations.filter((o: any) => o.type === 'payment').length === 1 &&
    fact.operations.some(
      (o: any) => {
        try {
          return (
            o.type === 'payment' &&
            (o.source as string) === receipt.payer &&
            o.destination === receipt.destination &&
            xlmToStroops(o.amount) === receipt.amountStroops &&
            o.assetType === 'native'
          );
        } catch {
          return false;
        }
      },
    );
  checks.push(check('ledgerFacts', ledgerFact ? opOk : false));
  if (!opOk) errors.push('LEDGER_MISMATCH');

  // 10 fence state if expectedChannelSequence provided
  if (opts?.expectedChannelSequence !== undefined) {
    const fenced = BigInt(opts.expectedChannelSequence) >= BigInt(receipt.seq);
    checks.push(check('channelFence', !fenced, fenced ? 'channel sequence advanced past slot' : undefined));
    if (fenced) errors.push('CHANNEL_FENCED');
  }

  return {
    ok: errors.length === 0,
    receiptId: receipt.receiptId,
    checks,
    errors,
    ledgerFact,
  };
}
