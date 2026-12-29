import { hashCanonical } from './hash.ts';
import { signObject, verifyObject, publicKeyFromSeed } from './keys.ts';
import type { SettlementReceipt, Mandate } from './protocol.ts';
import { SettlementReceiptSchema } from './protocol.ts';

export function receiptCore(r: SettlementReceipt): Omit<
  SettlementReceipt,
  'receiptId' | 'auditorPublicKey' | 'auditorSignature'
> {
  const { receiptId, auditorPublicKey, auditorSignature, ...core } = r;
  return core as Omit<SettlementReceipt, 'receiptId' | 'auditorPublicKey' | 'auditorSignature'>;
}

export function computeReceiptId(r: SettlementReceipt): string {
  return hashCanonical(receiptCore(r));
}

export function buildReceipt(input: {
  mandate: Mandate;
  slot: number;
  txHash: string;
  ledger: number;
  resource: SettlementReceipt['resource'];
  auditorSecret?: string;
  expectedAuditorPublicKey?: string;
  settlementMode?: 'stellar-testnet' | 'fixture';
  now?: string;
}): SettlementReceipt {
  const { mandate, slot, txHash, ledger, resource, auditorSecret, expectedAuditorPublicKey, now } = input;
  const settlementMode = input.settlementMode ?? 'stellar-testnet';
  const commitment = mandate.commitments.find((c) => c.slot === slot);
  if (!commitment) throw new Error(`No commitment for slot ${slot}`);
  if (!/^[0-9a-f]{64}$/.test(txHash)) throw new Error('Invalid txHash');

  const createdAt = now ?? new Date().toISOString();
  const core: Omit<SettlementReceipt, 'receiptId' | 'auditorPublicKey' | 'auditorSignature'> = {
    version: 1,
    mandateId: mandate.mandateId,
    policyHash: mandate.policyHash,
    slot,
    seq: commitment.seq,
    channel: mandate.channel,
    payer: mandate.payer,
    destination: commitment.destination,
    amountStroops: commitment.amountStroops,
    maxTime: mandate.maxTime,
    commitmentHash: commitment.commitmentHash,
    txHash,
    ledger,
    settlementMode,
    createdAt,
    resource,
  };
  const receiptId = hashCanonical(core);
  const receipt: SettlementReceipt = { receiptId, ...core };

  if (auditorSecret) {
    const auditorPublicKey = publicKeyFromSeed(auditorSecret);
    if (expectedAuditorPublicKey && expectedAuditorPublicKey !== auditorPublicKey) {
      throw new Error('Auditor signing key does not match expected auditor identity');
    }
    receipt.auditorPublicKey = auditorPublicKey;
    receipt.auditorSignature = signObject(receiptCore(receipt), auditorSecret);
  }
  return receipt;
}

/** Fails closed: a missing or unknown-key signature is never valid. */
export function verifyReceiptSignature(
  r: SettlementReceipt,
  expectedAuditorPublicKey?: string,
): boolean {
  if (!r.auditorSignature || !r.auditorPublicKey) return false;
  if (!SettlementReceiptSchema.safeParse(r).success) return false;
  if (expectedAuditorPublicKey && r.auditorPublicKey !== expectedAuditorPublicKey) return false;
  return verifyObject(receiptCore(r), r.auditorSignature, r.auditorPublicKey);
}

export function deriveAuditorPublicKey(auditorSecretHex: string): string {
  return publicKeyFromSeed(auditorSecretHex);
}
