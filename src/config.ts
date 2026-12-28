export const PORT = Number(process.env.CORDON_PORT ?? 8787);
export const HORIZON_URL =
  process.env.CORDON_HORIZON ?? 'https://horizon-testnet.stellar.org';
export const NETWORK_PASSPHRASE = 'Test SDF Network ; September 2015';

/**
 * Disclosed Stellar testnet-only demo keys. Testnet XLM has no monetary value.
 * Never pass these (or any secret) to an agent capability bundle.
 */
export const DEMO_OWNER_SECRET =
  process.env.CORDON_OWNER_SECRET ?? 'SDRQYJE2QRHDYCFN7XGVDD2U2DLUJGAMT2M4ACEPLZHYN23OFWFNEJBT';

export const DEMO_MODE =
  process.env.CORDON_MODE === 'fixture' ? 'fixture' : 'stellar-testnet';

export const OLLAMA_URL = process.env.OLLAMA_URL ?? 'http://127.0.0.1:11434';
export const OLLAMA_MODEL = process.env.OLLAMA_MODEL ?? 'qwen3:4b';

/** 32-byte hex seed for the deterministic receipt auditor key (disclosed testnet demo key). */
export const AUDITOR_SECRET =
  process.env.CORDON_AUDITOR_SECRET ??
  '0102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f20';
