import { describe, expect, it } from 'vitest';
import { Keypair } from '@stellar/stellar-sdk';
import { fixtureRuntime, makeOllamaFetch } from './helpers/fleet-fixtures.ts';
import { createProviderCatalog } from '../src/catalog.ts';
import { runScoutAgent, runBuyerAgent, runAuditor, ScoutFailure, BuyerFailure } from '../src/fleet.ts';
import { issueMandate, toAgentCapability } from '../src/mandate.ts';
import { buildReceipt } from '../src/receipts.ts';
import { publicKeyFromSeed } from '../src/keys.ts';

function makeFetch(payloadByUrl: Record<string, unknown>): typeof fetch {
  return (async (input: any) => {
    const url = String(input);
    const key = Object.keys(payloadByUrl).find((k) => url.startsWith(k));
    if (!key) throw new Error(`Unexpected upstream URL: ${url}`);
    return { ok: true, status: 200, json: async () => payloadByUrl[key] } as Response;
  }) as typeof fetch;
}

describe('multi-provider catalog', () => {
  it('exposes distinct signing identities and receiving addresses', () => {
    const cat = createProviderCatalog(fixtureRuntime());
    expect(cat.providers.length).toBeGreaterThanOrEqual(3);
    expect(new Set(cat.providers.map((p) => p.providerPublicKey)).size).toBe(cat.providers.length);
    expect(new Set(cat.providers.map((p) => p.providerAddress)).size).toBe(cat.providers.length);
    expect(cat.listOffers().every((o) => o.providerAddress.startsWith('G'))).toBe(true);
  });

  it('fetches a real upstream payload, signs delivery and detects payload tampering', async () => {
    const cat = createProviderCatalog(fixtureRuntime({
      fetchImpl: makeFetch({
        'https://api.coingecko.com': { stellar: { usd: 0.42, usd_24h_change: 1.5 } },
        'https://horizon-testnet.stellar.org/ledgers': { _embedded: { records: [{ sequence: 99001, closed_at: '2026-01-01T00:00:00Z', successful_transaction_count: 7, failed_transaction_count: 0, transaction_count: 7 }] } },
        'https://horizon-testnet.stellar.org/fee_stats': { max_fee: { mode: 100, p90: 100, p95: 100, p99: 100 }, ledger_capacity_usage: 0.12 },
      }),
    }));
    const provider = cat.getProvider('stellar-ledger-pulse')!;
    const payload = await provider.fetchPayload();
    expect((payload as any).sequence).toBe(99001);
    const receipt: any = {
      txHash: 'a'.repeat(64), mandateId: 'b'.repeat(64), channel: Keypair.random().publicKey(), seq: '2',
    };
    const delivered = await provider.deliverResource({ offer: provider.offer, receipt, payload });
    expect(provider.verifyDeliveryReceipt(delivered.receipt, delivered.payload)).toEqual({ ok: true });
    expect(provider.verifyDeliveryReceipt(delivered.receipt, { ...(delivered.payload as any), sequence: 1 }).ok).toBe(false);
    expect(delivered.receipt.providerPublicKey).toBe(provider.providerPublicKey);
  });
});

describe('SCOUT agent', () => {
  it('discovers the catalog and selects an exact offer via real tool calls', async () => {
    const rt = fixtureRuntime();
    const cat = createProviderCatalog(rt);
    const fetchImpl = makeOllamaFetch([
      [{ name: 'list_catalog_offers', arguments: {} }],
      [{ name: 'select_offer', arguments: { offerId: 'stellar-fee-stats', reasoning: 'Goal asks for fee stats' } }],
    ]);
    const scout = await runScoutAgent({
      goal: 'I need current Stellar testnet fee statistics', catalog: cat,
      traceId: 'trace-scout', requestId: 'req-scout', runtime: { fetchImpl },
    });
    expect(scout.offerId).toBe('stellar-fee-stats');
    expect(scout.trace.aiGenerated).toBe(true);
    expect(scout.trace.status).toBe('AGENT_PROPOSAL');
    expect(scout.trace.toolCalls.map((t) => t.tool)).toEqual(['list_catalog_offers', 'select_offer']);
  });

  it('fails closed when the local runtime is unavailable', async () => {
    const cat = createProviderCatalog(fixtureRuntime());
    const fetchImpl = (async () => { throw new Error('ECONNREFUSED'); }) as typeof fetch;
    await expect(runScoutAgent({
      goal: 'need data', catalog: cat, traceId: 'trace-down', requestId: 'req-down', runtime: { fetchImpl },
    })).rejects.toMatchObject({ name: 'ScoutFailure', trace: { status: 'AGENT_PROVIDER_UNAVAILABLE', aiGenerated: false } });
  });

  it('rejects an invented offerId', async () => {
    const cat = createProviderCatalog(fixtureRuntime());
    const fetchImpl = makeOllamaFetch([
      [{ name: 'list_catalog_offers', arguments: {} }],
      [{ name: 'select_offer', arguments: { offerId: 'made-up-offer', reasoning: 'guess' } }],
    ]);
    await expect(runScoutAgent({
      goal: 'need data', catalog: cat, traceId: 'trace-bad', requestId: 'req-bad', runtime: { fetchImpl },
    })).rejects.toBeInstanceOf(ScoutFailure);
  });
});

describe('BUYER agent and AUDITOR', () => {
  const setup = async () => {
    const rt = fixtureRuntime({
      fetchImpl: makeFetch({
        'https://api.coingecko.com': { stellar: { usd: 0.42 } },
        'https://horizon-testnet.stellar.org/ledgers': { _embedded: { records: [{ sequence: 1, closed_at: '2026-01-01T00:00:00Z', successful_transaction_count: 1, failed_transaction_count: 0, transaction_count: 1 }] } },
        'https://horizon-testnet.stellar.org/fee_stats': { max_fee: { mode: 100 }, ledger_capacity_usage: 0.1 },
      }),
    });
    const cat = createProviderCatalog(rt);
    const ownerSecret = '11'.repeat(32);
    const ownerPub = publicKeyFromSeed(ownerSecret);
    const bundle = await issueMandate(
      {
        label: 'buyer-test',
        payer: Keypair.random().publicKey(),
        payees: [cat.providers[0].providerAddress],
        asset: 'XLM',
        amountsStroops: [cat.providers[0].offer.amountStroops, cat.providers[0].offer.amountStroops],
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
      },
      { channelSecret: Keypair.random().secret(), payerSecret: Keypair.random().secret(), ownerSecret },
      rt.ledger,
      { now: Date.now(), policySigner: { publicKey: ownerPub, secretKey: ownerSecret } },
    );
    return { rt, cat, bundle, ownerPub };
  };

  it('binds the assigned offer to one exact slot and never alters payment fields', async () => {
    const { cat, bundle } = await setup();
    const offer = cat.providers[0].offer;
    const fetchImpl = makeOllamaFetch([
      [{ name: 'inspect_available_slots', arguments: {} }],
      [{ name: 'request_purchase', arguments: { offerId: offer.offerId, slot: 1, reasoning: 'Exact match' } }],
    ]);
    const buyer = await runBuyerAgent({
      goal: 'buy market snapshot', offer, capability: toAgentCapability(bundle),
      usedSlots: [], channelSequence: '1', traceId: 't-buyer', requestId: 'r-buyer', runtime: { fetchImpl },
    });
    expect(buyer.slot).toBe(1);
    expect(buyer.destination).toBe(offer.providerAddress);
    expect(buyer.amountStroops).toBe(offer.amountStroops);
    expect(buyer.trace.status).toBe('AGENT_PROPOSAL');
  });

  it('rejects a mismatched slot/offer proposal', async () => {
    const { cat, bundle } = await setup();
    const fetchImpl = makeOllamaFetch([
      [{ name: 'inspect_available_slots', arguments: {} }],
      [{ name: 'request_purchase', arguments: { offerId: 'stellar-fee-stats', slot: 1, reasoning: 'wrong offer' } }],
    ]);
    await expect(runBuyerAgent({
      goal: 'buy market snapshot', offer: cat.providers[0].offer, capability: toAgentCapability(bundle),
      usedSlots: [], channelSequence: '1', traceId: 't-mismatch', requestId: 'r-mismatch', runtime: { fetchImpl },
    })).rejects.toBeInstanceOf(BuyerFailure);
  });

  it('AUDITOR independently verifies settlement + delivery and catches tampered payloads', async () => {
    const { rt, cat, bundle, ownerPub } = await setup();
    const provider = cat.providers[0];
    const receipt = buildReceipt({
      mandate: bundle.mandate, slot: 1, txHash: 'c'.repeat(64), ledger: 7,
      resource: { kind: provider.offer.resourceKind, digest: 'pending-delivery' },
      auditorSecret: '22'.repeat(32), expectedAuditorPublicKey: publicKeyFromSeed('22'.repeat(32)),
      settlementMode: 'fixture',
    });
    rt.ledger.addTx({
      hash: receipt.txHash, ledger: 7, successful: true, createdAt: new Date().toISOString(),
      sourceAccount: bundle.mandate.channel, seqNum: bundle.mandate.commitments[0].seq,
      feeCharged: '100', memoType: 'hash', memoHex: receipt.commitmentHash, maxTime: bundle.mandate.maxTime,
      operations: [{
        type: 'payment', source: bundle.mandate.payer, destination: provider.providerAddress,
        assetType: 'native', amount: (Number(provider.offer.amountStroops) / 10_000_000).toFixed(7),
      }],
    });
    const delivered = await provider.deliverResource({
      offer: provider.offer, receipt, payload: { source: 'CoinGecko', priceUsd: 0.42 },
    });
    // Host re-signs the settlement receipt with the final delivered payload digest.
    const finalReceipt = buildReceipt({
      mandate: bundle.mandate, slot: 1, txHash: 'c'.repeat(64), ledger: 7,
      resource: { kind: provider.offer.resourceKind, digest: delivered.canonicalBytesHash },
      auditorSecret: '22'.repeat(32), expectedAuditorPublicKey: publicKeyFromSeed('22'.repeat(32)),
      settlementMode: 'fixture',
    });
    const ok = await runAuditor({
      offer: provider.offer, provider, mandate: bundle.mandate, receipt: finalReceipt, delivery: delivered,
      ledger: rt.ledger, expectedAuditorPublicKey: publicKeyFromSeed('22'.repeat(32)), expectedOwnerPublicKey: ownerPub,
    });
    expect(ok.ok, JSON.stringify(ok)).toBe(true);

    const tampered = { ...delivered, payload: { source: 'CoinGecko', priceUsd: 999 } };
    const bad = await runAuditor({
      offer: provider.offer, provider, mandate: bundle.mandate, receipt, delivery: tampered,
      ledger: rt.ledger, expectedAuditorPublicKey: publicKeyFromSeed('22'.repeat(32)), expectedOwnerPublicKey: ownerPub,
    });
    expect(bad.ok).toBe(false);
    expect(bad.errors).toContain('providerDeliverySignature');
  });
});
