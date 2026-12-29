import * as ed from '@noble/ed25519';
import { sha512 } from '@noble/hashes/sha512';
import { canonicalJson, sha256Hex } from './hash.js';

ed.etc.sha512Sync = (...messages: Uint8Array[]) => sha512(ed.etc.concatBytes(...messages));

export interface KeyPair {
  publicKey: string; // hex ed25519
  secretKey: string; // hex 32-byte seed
}

export function publicKeyFromSeed(secretKeyHex: string): string {
  if (!/^[0-9a-f]{64}$/i.test(secretKeyHex)) {
    throw new Error('Invalid Ed25519 seed: expected 64 hex chars');
  }
  return Buffer.from(ed.getPublicKey(Buffer.from(secretKeyHex, 'hex'))).toString('hex');
}

export function generateKeyPair(): KeyPair {
  const priv = ed.utils.randomPrivateKey();
  return {
    publicKey: Buffer.from(ed.getPublicKey(priv)).toString('hex'),
    secretKey: Buffer.from(priv).toString('hex'),
  };
}

export function assertDistinctIdentities(
  identities: Record<string, string>,
): void {
  const seen = new Map<string, string>();
  for (const [name, pub] of Object.entries(identities)) {
    const existing = seen.get(pub);
    if (existing) {
      throw new Error(`Signing identity collision: ${name} shares key with ${existing}`);
    }
    seen.set(pub, name);
  }
}

export function signHex(messageHex: string, secretKeyHex: string): string {
  return Buffer.from(
    ed.sign(Buffer.from(messageHex, 'hex'), Buffer.from(secretKeyHex, 'hex')),
  ).toString('hex');
}

export function verifyHex(messageHex: string, signatureHex: string, publicKeyHex: string): boolean {
  try {
    return ed.verify(
      Buffer.from(signatureHex, 'hex'),
      Buffer.from(messageHex, 'hex'),
      Buffer.from(publicKeyHex, 'hex'),
    );
  } catch {
    return false;
  }
}

export function signObject(value: unknown, secretKeyHex: string): string {
  return signHex(sha256Hex(canonicalJson(value)), secretKeyHex);
}

export function verifyObject(value: unknown, signatureHex: string, publicKeyHex: string): boolean {
  return verifyHex(sha256Hex(canonicalJson(value)), signatureHex, publicKeyHex);
}
