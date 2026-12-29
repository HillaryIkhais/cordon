import { Keypair } from '@stellar/stellar-sdk';
import { COINGECKO_URL } from './config.ts';
import { canonicalJson, sha256Hex } from './hash.ts';
import { publicKeyFromSeed, signObject, verifyObject } from './keys.ts';
import { verifyReceipt } from './verifier.ts';
import type {
  ProviderOffer,
  DeliveredResource,
  DeliveryReceipt,
  SettlementReceipt,
  Mandate,
  LedgerAdapter,
  PolicyDecisionSuccess,
} from './protocol.ts';
import { DeliveryReceiptSchema } from './protocol.ts';

const OFFER_ID = 'xlm-usd-market-snapshot';
const QUOTE_STROOPS = '20000'; // 0.002 XLM — testnet only, no monetary value

export interface ProviderService {
  readonly providerPublicKey: string;
  readonly providerAddress: string;
  listOffers(): ProviderOffer[];
  getOffer(offerId: string): ProviderOffer | undefined;
  requestResource(goal: string): { offer: ProviderOffer; quote: { amountStroops: string; asset: 'XLM'; destination: string; expiresAt: string } };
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
  fetchMarketSnapshot(): Promise<unknown>;
}

export function createProviderService(opts: {
  providerSecret: string;
  ledger: LedgerAdapter;
  expectedAuditorPublicKey: string;
  expectedOwnerPublicKey: string;
  fetchImpl?: typeof fetch;
}): ProviderService {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const providerPublicKey = publicKeyFromSeed(opts.providerSecret);
  const kp = Keypair.fromRawEd25519Seed(Buffer.from(opts.providerSecret, 'hex'));
  const providerAddress = kp.publicKey();
  // The Ed25519 signing identity (hex) and the Stellar receiving account
  // (StrKey G...) come from the same distinct provider seed; both are published
  // in /api/meta.
  const stellarRawPublicHex = Buffer.from(kp.rawPublicKey()).toString('hex');
  if (providerPublicKey !== stellarRawPublicHex) {
    throw new Error('Provider signing identity does not match provider Stellar address');
  }

  const makeOffer = (): ProviderOffer => ({
    offerId: OFFER_ID,
    title: 'Live XLM/USD market snapshot',
    description: 'A live, no-key public market-data snapshot served only after confirmed testnet settlement.',
    resourceKind: 'market-data',
    endpoint: COINGECKO_URL,
    providerAddress,
    asset: 'XLM',
    amountStroops: QUOTE_STROOPS,
    expiresAt: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
    sourceAttribution: 'Data from CoinGecko public API (no API key)',
  });

  const fetchMarketSnapshot = async (): Promise<unknown> => {
    const res = await fetchImpl(COINGECKO_URL, { signal: AbortSignal.timeout(8000) });
    if (!res.ok) throw new Error(`Market data HTTP ${res.status}`);
    const json = await res.json();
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
  };

  return {
    providerPublicKey,
    providerAddress,
    listOffers: () => [makeOffer()],
    getOffer: (offerId) => (offerId === OFFER_ID ? makeOffer() : undefined),
    requestResource: (goal) => {
      const offer = makeOffer();
      return {
        offer,
        quote: {
          amountStroops: offer.amountStroops,
          asset: offer.asset,
          destination: offer.providerAddress,
          expiresAt: offer.expiresAt,
        },
      };
    },
    verifyPayment: async ({ offer, mandate, decision, receipt }) => {
      const checks: Array<{ name: string; ok: boolean; detail?: string }> = [];
      const offerOk =
        decision.destination === offer.providerAddress &&
        decision.amountStroops === offer.amountStroops &&
        decision.commitmentHash === receipt.commitmentHash;
      checks.push({ name: 'offerQuoteMatch', ok: offerOk, detail: offerOk ? undefined : 'Policy decision does not match provider quote' });

      const verified = await verifyReceipt(receipt, mandate, opts.ledger, {
        expectedAuditorPublicKey: opts.expectedAuditorPublicKey,
        expectedOwnerPublicKey: opts.expectedOwnerPublicKey,
        retries: 2,
      });
      checks.push(...verified.checks);
      return { ok: offerOk && verified.ok, checks };
    },
    deliverResource: async ({ offer, receipt, payload }) => {
      const data = payload ?? await fetchMarketSnapshot();
      const canonicalBytes = canonicalJson(data);
      const digest = sha256Hex(Buffer.from(canonicalBytes, 'utf8'));
      const deliveredAt = new Date().toISOString();
      const core = {
        version: 1 as const,
        offerId: offer.offerId,
        resourceId: `${offer.offerId}:${receipt.txHash}`,
        txHash: receipt.txHash,
        mandateId: receipt.mandateId,
        channel: receipt.channel,
        seq: receipt.seq,
        digest,
        contentType: 'application/json',
        deliveredAt,
        providerPublicKey,
      };
      const deliveryId = sha256Hex(canonicalJson(core));
      const delivery: DeliveryReceipt = {
        ...core,
        deliveryId,
        providerSignature: signObject(core, opts.providerSecret),
      };
      return {
        offerId: offer.offerId,
        resourceId: core.resourceId,
        contentType: 'application/json',
        payload: data,
        canonicalBytesHash: digest,
        receipt: delivery,
        sourceAttribution: offer.sourceAttribution,
      };
    },
    verifyDeliveryReceipt: (delivery, payload) => {
      const parsed = DeliveryReceiptSchema.safeParse(delivery);
      if (!parsed.success) return { ok: false, reason: 'delivery schema invalid' };
      const d = parsed.data;
      if (d.providerPublicKey !== providerPublicKey) return { ok: false, reason: 'unknown provider signing identity' };
      const { providerSignature, deliveryId, ...core } = d;
      if (!verifyObject(core, providerSignature, providerPublicKey)) return { ok: false, reason: 'provider signature invalid' };
      const expectedId = sha256Hex(canonicalJson(core));
      if (expectedId !== deliveryId) return { ok: false, reason: 'deliveryId mismatch' };
      const digest = sha256Hex(Buffer.from(canonicalJson(payload), 'utf8'));
      if (digest !== d.digest) return { ok: false, reason: 'payload digest mismatch' };
      return { ok: true };
    },
    fetchMarketSnapshot,
  };
}
