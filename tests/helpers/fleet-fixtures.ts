import { FixtureLedgerAdapter } from '../../src/ledger.ts';
import { publicKeyFromSeed } from '../../src/keys.ts';

export const TEST_OWNER_SECRET = '11'.repeat(32);
export const TEST_AUDITOR_SECRET = '22'.repeat(32);
export const TEST_PROVIDER_SECRET = '33'.repeat(32);

export function fixtureRuntime(overrides: { fetchImpl?: typeof fetch; ledger?: FixtureLedgerAdapter } = {}) {
  return {
    baseSecret: TEST_PROVIDER_SECRET,
    ledger: overrides.ledger ?? new FixtureLedgerAdapter(),
    expectedAuditorPublicKey: publicKeyFromSeed(TEST_AUDITOR_SECRET),
    expectedOwnerPublicKey: publicKeyFromSeed(TEST_OWNER_SECRET),
    fetchImpl: overrides.fetchImpl,
  };
}

/** Injects a deterministic local Ollama tool-call script (one array of calls per /api/chat). */
export function makeOllamaFetch(script: Array<Array<{ name: string; arguments: unknown }>>): typeof fetch {
  let step = 0;
  return (async (input: any, init?: any) => {
    const url = String(input);
    if (url.endsWith('/api/tags')) {
      return {
        ok: true, status: 200,
        json: async () => ({ models: [{ name: 'llama3.2:latest', digest: 'sha256:test-local-digest' }] }),
      } as Response;
    }
    if (url.endsWith('/api/chat')) {
      void init;
      const calls = script[step++] ?? [];
      return {
        ok: true, status: 200,
        json: async () => ({
          message: {
            content: '',
            tool_calls: calls.map((c) => ({ function: { name: c.name, arguments: JSON.stringify(c.arguments) } })),
          },
        }),
      } as Response;
    }
    throw new Error(`Unexpected Ollama URL: ${url}`);
  }) as typeof fetch;
}
