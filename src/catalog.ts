import { Keypair } from '@stellar/stellar-sdk';
import { COINGECKO_URL, HORIZON_URL, PROVIDER_SIGNING_SECRET } from './config.ts';
import { canonicalJson, sha256Hex } from './hash.ts';
import { publicKeyFromSeed, signObject, verifyObject } from './keys.ts';
import { verifyReceipt } from './verifier.ts';
import { DeliveryReceiptSchema } from './protocol.ts';
import type {
  DeliveryReceipt,
  DeliveredResource,
  LedgerAdapter,
  Mandate,
  PolicyDecisionSuccess,
  ProviderOffer,
  SettlementReceipt,
} from './protocol.ts';

/**
 * Multi-provider purchasing catalog. Each provider has its own Ed25519 signing
 * identity and its own Stellar receiving account, derived by domain separation
 * from the operator's provider seed (no hardcoded keys in source control).
 *
 * Delivery is real: every offer fetches live public data from a named upstream
 * endpoint and signs a canonical digest of the payload. No resource is delivered
 * until payment is verified against the ledger.
 */
export interface CatalogProvider {
  readonly providerId: string;
  readonly providerPublicKey: string; // hex ed25519
  readonly providerAddress: string; // Stellar G...
  readonly offer: ProviderOffer;
  fetchPayload(): Promise<unknown>;
  verifyPayment(input: {
    offer: ProviderOffer;
    mandate: Mandate;
    decision: PolicyDecisionSuccess;
    receipt: SettlementReceipt;
  }): Promise<{ ok: boolean; checks: Array<{ name: string; ok: boolean; detail?: string }> }>;
  deliverResource(input: {
    offer: ProviderOffer;
    receipt: SettlementReceipt;
    payload?: unknown;
  }): Promise<DeliveredResource>;
  verifyDeliveryReceipt(delivery: DeliveryReceipt, payload: unknown): { ok: boolean; reason?: string };
}

export interface ProviderCatalog {
  readonly providers: CatalogProvider[];
  listOffers(): ProviderOffer[];
  getOffer(offerId: string): ProviderOffer | undefined;
  getProvider(offerId: string): CatalogProvider | undefined;
  getProviderById(providerId: string): CatalogProvider | undefined;
  addressForOffer(offerId: string): string | undefined;
}

interface CatalogDefinition {
  providerId: string;
  offerId: string;
  title: string;
  description: string;
  resourceKind: string;
  endpoint: string;
  amountStroops: string;
  sourceAttribution: string;
  fetchPayload: (fetchImpl: typeof fetch) => Promise<unknown>;
}

const QUOTE_STROOPS = '20000'; // 0.002 XLM — testnet only, no monetary value

async function fetchJson(fetchImpl: typeof fetch, url: string, timeoutMs = 8000): Promise<any> {
  const res = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`Upstream HTTP ${res.status} for ${url}`);
  return res.json();
}

const DEFINITIONS: CatalogDefinition[] = [
  {
    providerId: 'market-data-provider',
    offerId: 'xlm-usd-market-snapshot',
    title: 'Live XLM/USD market snapshot',
    description: 'A live public market-data snapshot served only after confirmed testnet settlement.',
    resourceKind: 'market-data',
    endpoint: COINGECKO_URL,
    amountStroops: QUOTE_STROOPS,
    sourceAttribution: 'Data from CoinGecko public API (no API key)',
    fetchPayload: async (f) => {
      const json = await fetchJson(f, COINGECKO_URL);
      const usd = json?.stellar?.usd;
      if (typeof usd !== 'number' || !Number.isFinite(usd)) {
        throw new Error('Market data response missing stellar.usd');
      }
      return {
        source: 'CoinGecko',
        asset: 'XLM',
        currency: 'USD',
        priceUsd: usd,
        change24hPct: json?.stellar?.usd_24h_change ?? null,
        observedAt: new Date().toISOString(),
      };
    },
  },
  {
    providerId: 'ledger-telemetry-provider',
    offerId: 'stellar-ledger-pulse',
    title: 'Stellar testnet ledger pulse',
    description: 'Latest closed testnet ledger sequence, close time and transaction count from Horizon.',
    resourceKind: 'ledger-telemetry',
    endpoint: `${HORIZON_URL}/ledgers?order=desc&limit=1`,
    amountStroops: QUOTE_STROOPS,
    sourceAttribution: 'Data from Stellar Horizon public testnet API (no API key)',
    fetchPayload: async (f) => {
      const json = await fetchJson(f, `${HORIZON_URL}/ledgers?order=desc&limit=1`);
      const ledger = json?._embedded?.records?.[0];
      if (!ledger || typeof ledger.sequence !== 'number') {
        throw new Error('Horizon ledgers response missing sequence');
      }
      return {
        source: 'Stellar Horizon',
        sequence: ledger.sequence,
        closedAt: ledger.closed_at,
        successfulTransactionCount: ledger.successful_transaction_count,
        failedTransactionCount: ledger.failed_transaction_count,
        transactionCount: ledger.transaction_count,
        observedAt: new Date().toISOString(),
      };
    },
  },
  {
    providerId: 'network-fees-provider',
    offerId: 'stellar-fee-stats',
    title: 'Stellar testnet fee statistics',
    description: 'Live network fee percentiles and ledger capacity window from Horizon.',
    resourceKind: 'network-fees',
    endpoint: `${HORIZON_URL}/fee_stats`,
    amountStroops: QUOTE_STROOPS,
    sourceAttribution: 'Data from Stellar Horizon public testnet API (no API key)',
    fetchPayload: async (f) => {
      const json = await fetchJson(f, `${HORIZON_URL}/fee_stats`);
      if (typeof json?.max_fee?.mode !== 'number') {
        throw new Error('Horizon fee_stats response missing max_fee.mode');
      }
      return {
        source: 'Stellar Horizon',
        maxFeeMode: json.max_fee.mode,
        maxFeeP90: json.max_fee.p90,
        maxFeeP95: json.max_fee.p95,
        maxFeeP99: json.max_fee.p99,
        ledgerCapacityUsage: json.ledger_capacity_usage,
        observedAt: new Date().toISOString(),
      };
    },
  },
];

export function deriveCatalogSecret(providerId: string, baseSecret: string): string {
  // The first provider keeps the operator's disclosed provider signing identity
  // so existing proofs and /api/meta stay consistent. Additional providers use
  // domain-separated secrets derived from the same operator seed.
  if (providerId === DEFINITIONS[0].providerId) return baseSecret;
  return sha256Hex(Buffer.from(`cordon:catalog-provider:v1:${baseSecret}:${providerId}`, 'utf8'));
}

function createCatalogProvider(
  def: CatalogDefinition,
  secret: string,
  opts: { ledger: LedgerAdapter; expectedAuditorPublicKey: string; expectedOwnerPublicKey: string; fetchImpl: typeof fetch },
): CatalogProvider {
  const providerPublicKey = publicKeyFromSeed(secret);
  const kp = Keypair.fromRawEd25519Seed(Buffer.from(secret, 'hex'));
  const providerAddress = kp.publicKey();
  if (providerPublicKey !== Buffer.from(kp.rawPublicKey()).toString('hex')) {
    throw new Error(`Provider ${def.providerId} signing identity does not match its Stellar address`);
  }

  const offer: ProviderOffer = {
    providerId: def.providerId,
    offerId: def.offerId,
    title: def.title,
    description: def.description,
    resourceKind: def.resourceKind,
    endpoint: def.endpoint,
    providerAddress,
    asset: 'XLM',
    amountStroops: def.amountStroops,
    expiresAt: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
    sourceAttribution: def.sourceAttribution,
  };

  return {
    providerId: def.providerId,
    providerPublicKey,
    providerAddress,
    offer,
    fetchPayload: () => def.fetchPayload(opts.fetchImpl),
    verifyPayment: async ({ offer: o, mandate, decision, receipt }) => {
      const offerOk =
        decision.destination === o.providerAddress &&
        decision.amountStroops === o.amountStroops &&
        decision.commitmentHash === receipt.commitmentHash;
      const checks: Array<{ name: string; ok: boolean; detail?: string }> = [
        { name: 'offerQuoteMatch', ok: offerOk, detail: offerOk ? undefined : 'Policy decision does not match provider quote' },
      ];
      const verified = await verifyReceipt(receipt, mandate, opts.ledger, {
        expectedAuditorPublicKey: opts.expectedAuditorPublicKey,
        expectedOwnerPublicKey: opts.expectedOwnerPublicKey,
        retries: 2,
      });
      checks.push(...verified.checks);
      return { ok: offerOk && verified.ok, checks };
    },
    deliverResource: async ({ offer: o, receipt, payload }) => {
      const data = payload ?? await def.fetchPayload(opts.fetchImpl);
      const digest = sha256Hex(Buffer.from(canonicalJson(data), 'utf8'));
      const deliveredAt = new Date().toISOString();
      const core = {
        version: 1 as const,
        offerId: o.offerId,
        resourceId: `${o.offerId}:${receipt.txHash}`,
        txHash: receipt.txHash,
        mandateId: receipt.mandateId,
        channel: receipt.channel,
        seq: receipt.seq,
        digest,
        contentType: 'application/json',
        deliveredAt,
        providerPublicKey,
      };
      const delivery: DeliveryReceipt = {
        ...core,
        deliveryId: sha256Hex(canonicalJson(core)),
        providerSignature: signObject(core, secret),
      };
      return {
        offerId: o.offerId,
        resourceId: core.resourceId,
        contentType: 'application/json',
        payload: data,
        canonicalBytesHash: digest,
        receipt: delivery,
        sourceAttribution: o.sourceAttribution,
      };
    },
    verifyDeliveryReceipt: (delivery, payload) => {
      const parsed = DeliveryReceiptSchema.safeParse(delivery);
      if (!parsed.success) return { ok: false, reason: 'delivery schema invalid' };
      const d = parsed.data;
      if (d.providerPublicKey !== providerPublicKey) return { ok: false, reason: 'unknown provider signing identity' };
      const { providerSignature, deliveryId, ...core } = d;
      if (!verifyObject(core, providerSignature, providerPublicKey)) return { ok: false, reason: 'provider signature invalid' };
      if (sha256Hex(canonicalJson(core)) !== deliveryId) return { ok: false, reason: 'deliveryId mismatch' };
      const digest = sha256Hex(Buffer.from(canonicalJson(payload), 'utf8'));
      if (digest !== d.digest) return { ok: false, reason: 'payload digest mismatch' };
      return { ok: true };
    },
  };
}

export function createProviderCatalog(opts: {
  baseSecret?: string;
  ledger: LedgerAdapter;
  expectedAuditorPublicKey: string;
  expectedOwnerPublicKey: string;
  fetchImpl?: typeof fetch;
}): ProviderCatalog {
  const baseSecret = opts.baseSecret ?? PROVIDER_SIGNING_SECRET;
  const shared = {
    ledger: opts.ledger,
    expectedAuditorPublicKey: opts.expectedAuditorPublicKey,
    expectedOwnerPublicKey: opts.expectedOwnerPublicKey,
    fetchImpl: opts.fetchImpl ?? fetch,
  };
  const providers = DEFINITIONS.map((def) =>
    createCatalogProvider(def, deriveCatalogSecret(def.providerId, baseSecret), shared),
  );
  const identities = providers.map((p) => p.providerPublicKey);
  if (new Set(identities).size !== identities.length) {
    throw new Error('Catalog provider signing identities must be distinct');
  }
  const addresses = providers.map((p) => p.providerAddress);
  if (new Set(addresses).size !== addresses.length) {
    throw new Error('Catalog provider Stellar addresses must be distinct');
  }
  const byOffer = new Map(providers.map((p) => [p.offer.offerId, p]));
  const byId = new Map(providers.map((p) => [p.providerId, p]));
  return {
    providers,
    listOffers: () => providers.map((p) => p.offer),
    getOffer: (offerId) => byOffer.get(offerId)?.offer,
    getProvider: (offerId) => byOffer.get(offerId),
    getProviderById: (providerId) => byId.get(providerId),
    addressForOffer: (offerId) => byOffer.get(offerId)?.providerAddress,
  };
}
