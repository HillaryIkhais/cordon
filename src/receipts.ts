import { hashCanonical, canonicalJson } from './hash.ts';
import { signObject, verifyObject, generateKeyPair } from './keys.ts';
import type { SettlementReceipt, Mandate } from './protocol.ts';
import { SettlementReceiptSchema } from './protocol.ts';

export function receiptCore(r: SettlementReceipt): Omit<
  SettlementReceipt,
  'receiptId' | 'auditorPublicKey' | 'auditorSignature'
> {
  const {
    receiptId,
    auditorPublicKey,
    auditorSignature,
    ...core
  } = r;
  return core as Omit<SettlementReceipt, 'receiptId' | 'auditorPublicKey' | 'auditorSignature'>;
}

export function computeReceiptId(r: SettlementReceipt): string {
  return hashCanonical(receiptCore(r));
}

export async function buildReceipt(input: {
  mandate: Mandate;
  slot: number;
  txHash: string;
  ledger: number;
  resource: SettlementReceipt['resource'];
  auditorSecret?: string;
  now?: string;
}): Promise<SettlementReceipt> {
  const { mandate, slot, txHash, ledger, resource, auditorSecret, now } = input;
  const commitment = mandate.commitments.find((c) => c.slot === slot);
  if (!commitment) throw new Error(`No commitment for slot ${slot}`);
  if (!/^[0-9a-f]{64}$/.test(txHash)) throw new Error('Invalid txHash');

  const createdAt = now ?? new Date().toISOString();
  const receiptIdInput = {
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
    settlementMode: 'stellar-testnet',
    createdAt,
    resource,
  };
  const receiptId = hashCanonical(receiptIdInput);

  const receipt: SettlementReceipt = {
    version: 1,
    receiptId,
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
    settlementMode: 'stellar-testnet',
    createdAt,
    resource,
  };

  if (auditorSecret) {
    const noble = await import('@noble/ed25519');
    const { sha512 } = await import('@noble/hashes/sha512');
    const { getPublicKey } = noble as { getPublicKey: (seed: Uint8Array) => Uint8Array };
    noble.etc.sha512Sync = (...messages: Uint8Array[]) => sha512(noble.etc.concatBytes(...messages));
    const seedBytes = new Uint8Array(Buffer.from(auditorSecret, 'hex'));
    receipt.auditorPublicKey = Buffer.from(getPublicKey(seedBytes)).toString('hex');
    receipt.auditorSignature = signObject(receiptCore(receipt), auditorSecret);
  }
  return receipt;
}

export function verifyReceiptSignature(r: SettlementReceipt): boolean {
  if (!r.auditorSignature || !r.auditorPublicKey) return true; // unsigned receipt
  return verifyObject(receiptCore(r), r.auditorSignature, r.auditorPublicKey);
}

export async function deriveAuditorPublicKey(auditorSecretHex: string): Promise<string> {
  const noble = await import('@noble/ed25519');
  const { sha512 } = await import('@noble/hashes/sha512');
  const { getPublicKey } = noble as { getPublicKey: (seed: Uint8Array) => Uint8Array };
  noble.etc.sha512Sync = (...messages: Uint8Array[]) => sha512(noble.etc.concatBytes(...messages));
  const seedBytes = new Uint8Array(Buffer.from(auditorSecretHex, 'hex'));
  return Buffer.from(getPublicKey(seedBytes)).toString('hex');
}
