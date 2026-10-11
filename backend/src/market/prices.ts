/**
 * Reads real CoinGecko USD quotes for explicitly mapped Canton instruments, preserving provider timestamps.
 */
import type { MarketPricesConfig } from '../platform/config.js';
import { decimalLiteralPlainText, numericUnits, PLAIN_AMOUNT, trimmedText } from '../platform/decimal.js';
import type { Instrument } from '../tokens/model.js';
import type { PriceSource, UsdPrice } from './model.js';

const REFRESH_INTERVAL_MS = 60_000;
const REQUEST_TIMEOUT_MS = 10_000;
const MAX_COIN_IDS = 515;

function instrumentKey(instrument: Instrument): string {
  return JSON.stringify([instrument.admin, instrument.id]);
}

function within(price: Pick<UsdPrice, 'observedAt' | 'expiresAt'>, at: number): boolean {
  return Date.parse(price.observedAt) <= at && at <= Date.parse(price.expiresAt);
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function usdText(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 64 || !/^[+-]?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(value)) {
    return null;
  }
  const exponent = /[eE]([+-]?\d+)$/.exec(value)?.[1];
  if (exponent !== undefined && Math.abs(Number(exponent)) > 40) return null;
  try {
    const plain = decimalLiteralPlainText(value);
    if (!PLAIN_AMOUNT.test(plain) || numericUnits(plain) <= 0n) return null;
    return trimmedText(numericUnits(plain));
  } catch {
    return null;
  }
}

type ProviderPrice = Omit<UsdPrice, 'instrument'>;

function coinGeckoSource(plan: 'demo' | 'pro', coinId: string): string {
  return `coingecko:${plan}:${coinId}`;
}

/** Quotes for an instrument's exact admin and ID, without inferring a USD peg from its symbol. */
export class ConfiguredPriceSource implements PriceSource {
  private readonly mappings = new Map<string, string>();
  private readonly quotes = new Map<string, ProviderPrice>();
  private refreshing: Promise<void> | undefined;
  private refreshedAt = Number.NEGATIVE_INFINITY;

  constructor(
    private readonly config: MarketPricesConfig,
    private readonly request: typeof fetch = fetch,
  ) {
    for (const mapping of config.coinGecko?.mappings ?? []) {
      const key = instrumentKey(mapping.instrument);
      if (this.mappings.has(key)) throw new Error('Duplicate instrument price mapping');
      this.mappings.set(key, mapping.coinId);
    }
    if (new Set(this.mappings.values()).size > MAX_COIN_IDS) throw new Error('Too many CoinGecko price IDs');
  }

  sourceId(instrument: Instrument): string | null {
    const provider = this.config.coinGecko;
    const coinId = this.mappings.get(instrumentKey(instrument));
    return provider && coinId ? coinGeckoSource(provider.plan, coinId) : null;
  }

  /** Applies the current source policy to a persisted observation without extending its lifetime. */
  restore(price: UsdPrice): UsdPrice | null {
    const usd = usdText(price.usd);
    const observedAt = Date.parse(price.observedAt);
    let expiresAt = Date.parse(price.expiresAt);
    if (usd === null || !Number.isFinite(observedAt) || !Number.isFinite(expiresAt)) return null;
    if (price.source !== this.sourceId(price.instrument)) {
      return null;
    }
    expiresAt = Math.min(expiresAt, observedAt + this.config.maxAgeMs);
    if (observedAt >= expiresAt) return null;
    return {
      ...price,
      usd,
      observedAt: new Date(observedAt).toISOString(),
      expiresAt: new Date(expiresAt).toISOString(),
    };
  }

  async price(instrument: Instrument, at: string): Promise<UsdPrice | null> {
    const timestamp = Date.parse(at);
    if (!Number.isFinite(timestamp)) return null;
    const key = instrumentKey(instrument);
    const coinId = this.mappings.get(key);
    if (coinId === undefined) return null;
    const cached = this.quotes.get(coinId);
    if (cached && within(cached, timestamp) && Date.now() - this.refreshedAt < REFRESH_INTERVAL_MS) {
      return { instrument, ...cached };
    }
    await this.refresh();
    const quote = this.quotes.get(coinId);
    return quote && within(quote, timestamp) ? { instrument, ...quote } : null;
  }

  private async refresh(): Promise<void> {
    if (this.refreshing) return this.refreshing;
    if (Date.now() - this.refreshedAt < REFRESH_INTERVAL_MS) return;
    this.refreshedAt = Date.now();
    this.refreshing = this.fetchPrices().finally(() => {
      this.refreshing = undefined;
    });
    await this.refreshing;
  }

  private async fetchPrices(): Promise<void> {
    const provider = this.config.coinGecko;
    if (provider === undefined) return;
    const pro = provider.plan === 'pro';
    const url = new URL(`https://${pro ? 'pro-api' : 'api'}.coingecko.com/api/v3/simple/price`);
    url.searchParams.set('ids', [...new Set(this.mappings.values())].join(','));
    url.searchParams.set('vs_currencies', 'usd');
    url.searchParams.set('include_last_updated_at', 'true');
    url.searchParams.set('precision', '10');
    try {
      const response = await this.request(url, {
        headers: { [pro ? 'x-cg-pro-api-key' : 'x-cg-demo-api-key']: provider.apiKey },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        redirect: 'error',
      });
      if (!response.ok) return;
      // Node 24 exposes each JSON number's original text, avoiding a binary float conversion.
      const payload: unknown = JSON.parse(
        await response.text(),
        (_key: string, value: unknown, context?: { source?: string }): unknown =>
          typeof value === 'number' ? context?.source : value,
      );
      const values = record(payload);
      if (values === null) return;
      const fetchedAt = Date.now();
      for (const coinId of new Set(this.mappings.values())) {
        const fields = record(values[coinId]);
        const usd = usdText(fields?.usd);
        const seconds = typeof fields?.last_updated_at === 'string' ? Number(fields.last_updated_at) : NaN;
        const observedAt = seconds * 1_000;
        if (
          usd === null ||
          !Number.isSafeInteger(seconds) ||
          seconds <= 0 ||
          observedAt > fetchedAt ||
          fetchedAt - observedAt > this.config.maxAgeMs
        ) {
          continue;
        }
        this.quotes.set(coinId, {
          usd,
          source: coinGeckoSource(provider.plan, coinId),
          observedAt: new Date(observedAt).toISOString(),
          expiresAt: new Date(observedAt + this.config.maxAgeMs).toISOString(),
        });
      }
    } catch {
      // Pricing outages leave the workflow's USD aggregates unavailable; token reserves still work.
    }
  }
}
