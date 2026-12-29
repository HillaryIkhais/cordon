import { randomBytes } from 'node:crypto';

export const PORT = Number(process.env.PORT ?? process.env.CORDON_PORT ?? 8787);
export const HORIZON_URL =
  process.env.CORDON_HORIZON ?? 'https://horizon-testnet.stellar.org';
export const NETWORK_PASSPHRASE = 'Test SDF Network ; September 2015';

export const DEMO_MODE =
  process.env.CORDON_MODE === 'fixture' ? 'fixture' : 'stellar-testnet';

export const OLLAMA_URL = process.env.OLLAMA_URL ?? 'http://127.0.0.1:11434';
// llama3.2:latest is the installed local model that reliably emits native Ollama
// tool_calls (verified against /api/chat). Override via OLLAMA_MODEL.
export const OLLAMA_MODEL = process.env.OLLAMA_MODEL ?? 'llama3.2:latest';

export const COINGECKO_URL =
  process.env.CORDON_MARKET_URL ??
  'https://api.coingecko.com/api/v3/simple/price?ids=stellar&vs_currencies=usd&include_24hr_change=true';

// Stellar caps signatures per transaction at 20. revokeTree signs once per
// unique channel, so the atomic cascade limit must never exceed 20.
export const MAX_ATOMIC_REVOKE_OPS = 20;
export const MAX_BODY_BYTES = 64 * 1024;

/**
 * Runtime signing identities. Every key is either provided by the operator via
 * environment variables or generated ephemerally in memory at startup.
 * No deterministic or disclosed signing seed exists in source control.
 *
 * Owner: signs mandates. Auditor: signs settlement receipts (service-side
 * attestation). Provider: signs delivery receipts. All three MUST be distinct.
 */
export interface SigningIdentity {
  secretKey: string; // 32-byte hex ed25519 seed
  publicKey: string; // 32-byte hex ed25519 public key
}

function seedFromEnv(name: string, label: string): string {
  const value = process.env[name];
  if (!value) return randomBytes(32).toString('hex');
  if (/^[0-9a-f]{64}$/i.test(value)) return value.toLowerCase();
  throw new Error(`${name} (${label}) must be a 64-character hex Ed25519 seed`);
}

export const OWNER_SECRET = seedFromEnv('CORDON_OWNER_SECRET', 'owner');
export const AUDITOR_SECRET = seedFromEnv('CORDON_AUDITOR_SECRET', 'auditor');
export const PROVIDER_SIGNING_SECRET = seedFromEnv('CORDON_PROVIDER_SECRET', 'provider');
