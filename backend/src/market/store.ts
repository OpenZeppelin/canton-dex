/** Materializes pool aggregates once per confirmed venue settlement. */
import { sql, type Selectable } from 'kysely';
import { Type } from 'typebox';
import { Value } from 'typebox/value';
import { SwapTerms } from '../operations/wallet-model.js';
import type { Db, SettlementBatchesTable } from '../platform/database.js';
import { InvalidRequest } from '../platform/errors.js';
import { jsonText } from '../platform/json.js';
import { pathUuid, requirePageSize } from '../platform/request.js';
import { stored, storedEnum, storedInt, storedNullableText, storedObject, storedText } from '../platform/stored.js';
import { epochNanos, isoInstant } from '../platform/time.js';
import type { PoolDetail } from '../pools/model.js';
import { Fill, Reserves } from '../settlements/model.js';
import { Instrument, sameInstrument } from '../tokens/model.js';
import { aggregateSwaps, type ConfirmedTrade } from './math.js';
import {
  SPARKLINE_WINDOW_MS,
  type CachedMarketSummary,
  type MarketCoverage,
  type MarketEvent,
  type MarketHistory,
  type MarketRepository,
  type MarketSparkline,
  type MarketSummary,
  type UsdPrice,
  type WindowTotals,
} from './model.js';

/** Each pass has bounded work; the next pass also finds confirmations that arrived late. */
const MATERIALIZATION_LIMIT = 500;
// Dividing two Numeric 10 reserves can produce up to 38 integer digits.
export const SPOT_PRICE = /^(?:0|[1-9]\d{0,37})(?:\.\d{1,10})?$/;
const USD_TOTAL = /^(?:0|[1-9]\d*)(?:\.\d+)?$/;

const SavedUsdPrice = storedObject({
  instrument: Instrument,
  usd: storedText,
  source: storedText,
  observedAt: storedText,
  expiresAt: storedText,
});
const SavedPriceView = storedObject({
  status: storedEnum(['FRESH', 'STALE', 'MISSING']),
  price: Type.Union([SavedUsdPrice, Type.Null()]),
});
const CachedSummary = storedObject({
  poolId: storedText,
  stateId: storedText,
  asOf: storedText,
  catalogueStateIdAtRead: Type.Optional(storedText),
  tvlUsd: storedNullableText,
  pricing: storedObject({ base: SavedPriceView, quote: SavedPriceView }),
});

const Event = storedObject({
  settlementId: storedText,
  updateId: storedText,
  at: storedText,
  spotPrice: storedNullableText,
  baseReserve: storedText,
  quoteReserve: storedText,
  lpTokenSupply: storedNullableText,
  feeBps: storedNullableText,
  swapCount: storedInt,
  knownFeeSwapCount: storedInt,
  baseVolume: storedText,
  quoteVolume: storedText,
  baseFees: storedNullableText,
  quoteFees: storedNullableText,
});

function count(value: string): number {
  const result = Number(value);
  if (!Number.isSafeInteger(result) || result < 0) throw new Error('Market count exceeds the supported range');
  return result;
}

/** The API deliberately omits identities used internally to deduplicate batches. */
function pointOf(event: MarketEvent) {
  const { settlementId: _settlementId, updateId: _updateId, knownFeeSwapCount: _knownFeeSwapCount, ...point } = event;
  return point;
}

export class MarketStore implements MarketRepository {
  constructor(
    private readonly db: Db,
    private readonly readCatalogPool: (poolId: string) => Promise<PoolDetail>,
  ) {}

  pool(poolId: string): Promise<PoolDetail> {
    return this.readCatalogPool(poolId);
  }

  async poolIds(): Promise<readonly string[]> {
    const rows = await this.db.selectFrom('pools').select('pool_id').where('active', '=', true).execute();
    return rows.map((row) => row.pool_id);
  }

  async materialize(pool: PoolDetail): Promise<{ inserted: number; pending: boolean }> {
    return this.db.transaction().execute(async (trx) => {
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`market:${pool.poolId}`},0))`.execute(trx);
      const { rows } = await sql<Selectable<SettlementBatchesTable>>`
        SELECT b.* FROM settlement_batches b
        WHERE b.pool_id=${pool.poolId} AND b.status='CONFIRMED'
          AND NOT EXISTS (SELECT 1 FROM market_pool_events e WHERE e.settlement_id=b.id)
        ORDER BY b.updated_at,b.id LIMIT ${MATERIALIZATION_LIMIT + 1}`.execute(trx);
      let inserted = 0;
      for (const batch of rows.slice(0, MATERIALIZATION_LIMIT)) {
        if (batch.reserves_after === null || batch.update_id === null)
          throw new Error('Confirmed batch lacks ledger evidence');
        const after = stored('settlement reserves after', batch.reserves_after, (value) =>
          Value.Decode(Reserves, value),
        );
        const fills = stored('settlement fills', batch.fills, (value) => {
          if (!Array.isArray(value)) return null;
          return value.map((fill: unknown) => Value.Decode(Fill, fill));
        });
        const swaps = fills.filter((fill) => fill.type === 'swap');
        const requestRows =
          swaps.length === 0
            ? []
            : await trx
                .selectFrom('requests')
                .select(['id', 'family', 'terms'])
                .where(
                  'id',
                  'in',
                  swaps.map((fill) => fill.requestId),
                )
                .execute();
        const requests = new Map(requestRows.map((row) => [row.id, row]));
        const trades = swaps.map((fill): ConfirmedTrade => {
          const row = requests.get(fill.requestId);
          if (!row || row.family !== 'swap') throw new Error('Confirmed swap has no source request');
          const terms = stored('swap terms', row.terms, (value) => Value.Decode(SwapTerms, value));
          if (terms.poolId !== pool.poolId) throw new Error('Swap belongs to another pool');
          const base = sameInstrument(terms.inputInstrument, pool.settings.baseInstrumentId);
          const quote = sameInstrument(terms.inputInstrument, pool.settings.quoteInstrumentId);
          if (!base && !quote) throw new Error('Swap input differs from the pool pair');
          return {
            amountIn: terms.amountIn,
            side: base ? 'BASE' : 'QUOTE',
            feeBps: fill.feeBps ?? null,
            actualFeeAmount: fill.actualFeeAmount ?? null,
          };
        });
        const totals = aggregateSwaps(trades);
        const event: MarketEvent = {
          settlementId: batch.id,
          updateId: batch.update_id,
          at: isoInstant(batch.updated_at),
          spotPrice: after.spotPrice,
          baseReserve: after.baseReserve,
          quoteReserve: after.quoteReserve,
          lpTokenSupply: after.lpTokenSupply ?? null,
          ...totals,
        };
        const result = await trx
          .insertInto('market_pool_events')
          .values({
            settlement_id: event.settlementId,
            pool_id: pool.poolId,
            update_id: event.updateId,
            confirmed_at: event.at,
            payload: jsonText(event),
          })
          .onConflict((conflict) => conflict.column('settlement_id').doNothing())
          .executeTakeFirst();
        inserted += Number(result.numInsertedOrUpdatedRows ?? 0n);
      }
      return { inserted, pending: rows.length > MATERIALIZATION_LIMIT };
    });
  }

  async window(poolId: string, from: string, to: string): Promise<WindowTotals> {
    const { rows } = await sql<{
      swaps: string;
      known: string;
      base_volume: string;
      quote_volume: string;
      base_fees: string | null;
      quote_fees: string | null;
    }>`SELECT
      COALESCE(SUM((payload->>'swapCount')::numeric),0)::text AS swaps,
      COALESCE(SUM((payload->>'knownFeeSwapCount')::numeric),0)::text AS known,
      COALESCE(SUM((payload->>'baseVolume')::numeric),0)::text AS base_volume,
      COALESCE(SUM((payload->>'quoteVolume')::numeric),0)::text AS quote_volume,
      CASE WHEN COALESCE(SUM((payload->>'swapCount')::numeric),0)=COALESCE(SUM((payload->>'knownFeeSwapCount')::numeric),0)
        THEN COALESCE(SUM((payload->>'baseFees')::numeric),0)::text ELSE NULL END AS base_fees,
      CASE WHEN COALESCE(SUM((payload->>'swapCount')::numeric),0)=COALESCE(SUM((payload->>'knownFeeSwapCount')::numeric),0)
        THEN COALESCE(SUM((payload->>'quoteFees')::numeric),0)::text ELSE NULL END AS quote_fees
      FROM market_pool_events WHERE pool_id=${poolId} AND confirmed_at>=${from}::timestamptz AND confirmed_at<=${to}::timestamptz`.execute(
      this.db,
    );
    const row = rows[0];
    if (!row) throw new Error('Market aggregate returned no row');
    return {
      swapCount: count(row.swaps),
      knownFeeSwapCount: count(row.known),
      baseVolume: row.base_volume,
      quoteVolume: row.quote_volume,
      baseFees: row.base_fees,
      quoteFees: row.quote_fees,
    };
  }

  async coverage(poolId: string): Promise<Omit<MarketCoverage, 'source' | 'backfillPending'>> {
    const { rows } = await sql<{ first_at: string | null; last_at: string | null; batches: string }>`
      SELECT MIN(confirmed_at) AS first_at,MAX(confirmed_at) AS last_at,COUNT(*)::text AS batches
      FROM market_pool_events WHERE pool_id=${poolId}`.execute(this.db);
    const row = rows[0];
    if (!row) throw new Error('Market coverage returned no row');
    return {
      historySince: row.first_at === null ? null : isoInstant(row.first_at),
      lastConfirmedAt: row.last_at === null ? null : isoInstant(row.last_at),
      settlementCount: count(row.batches),
    };
  }

  async savePrice(price: UsdPrice): Promise<void> {
    await this.db
      .insertInto('market_usd_prices')
      .values({
        admin: price.instrument.admin,
        instrument_id: price.instrument.id,
        source: price.source,
        usd: price.usd,
        observed_at: price.observedAt,
        expires_at: price.expiresAt,
      })
      .onConflict((conflict) =>
        conflict
          .columns(['admin', 'instrument_id', 'source', 'observed_at'])
          .doUpdateSet({ usd: price.usd, expires_at: price.expiresAt }),
      )
      .execute();
  }

  async lastPrice(instrument: Instrument, at: string, source: string): Promise<UsdPrice | null> {
    const row = await this.db
      .selectFrom('market_usd_prices')
      .selectAll()
      .where('admin', '=', instrument.admin)
      .where('instrument_id', '=', instrument.id)
      .where('source', '=', source)
      .where('observed_at', '<=', at)
      .orderBy('observed_at', 'desc')
      .limit(1)
      .executeTakeFirst();
    return row
      ? {
          instrument,
          usd: row.usd,
          source: row.source,
          observedAt: isoInstant(row.observed_at),
          expiresAt: isoInstant(row.expires_at),
        }
      : null;
  }

  async saveSummary(summary: MarketSummary, catalogueStateIdAtRead: string): Promise<void> {
    const payload = jsonText({ ...summary, catalogueStateIdAtRead });
    await this.db
      .insertInto('market_pool_summaries')
      .values({ pool_id: summary.poolId, payload, updated_at: summary.asOf })
      .onConflict((conflict) =>
        conflict
          .column('pool_id')
          .doUpdateSet({ payload, updated_at: summary.asOf })
          .where('market_pool_summaries.updated_at', '<=', summary.asOf),
      )
      .execute();
  }

  async cachedSummary(poolId: string): Promise<CachedMarketSummary | null> {
    const row = await this.db
      .selectFrom('market_pool_summaries')
      .select('payload')
      .where('pool_id', '=', poolId)
      .executeTakeFirst();
    if (!row) return null;
    return stored('market summary', row.payload, (value) => {
      const summary = Value.Decode(CachedSummary, value);
      epochNanos(summary.asOf);
      if (summary.tvlUsd !== null && !USD_TOTAL.test(summary.tvlUsd)) throw new Error('Invalid cached TVL');
      return summary;
    });
  }

  async history(poolId: string, before: string | null, limit: number): Promise<MarketHistory> {
    requirePageSize(limit);
    let boundary: { at: string; id: string } | null = null;
    if (before !== null) {
      const id = pathUuid(before);
      const cursor = await this.db
        .selectFrom('market_pool_events')
        .select(['confirmed_at', 'settlement_id'])
        .where('pool_id', '=', poolId)
        .where('settlement_id', '=', id)
        .executeTakeFirst();
      if (!cursor) throw new InvalidRequest('Invalid market history cursor');
      boundary = { at: cursor.confirmed_at, id: cursor.settlement_id };
    }
    let query = this.db
      .selectFrom('market_pool_events')
      .select(['payload', 'settlement_id'])
      .where('pool_id', '=', poolId);
    if (boundary) {
      const { at, id } = boundary;
      query = query.where((eb) =>
        eb.or([eb('confirmed_at', '<', at), eb.and([eb('confirmed_at', '=', at), eb('settlement_id', '<', id)])]),
      );
    }
    const rows = await query
      .orderBy('confirmed_at', 'desc')
      .orderBy('settlement_id', 'desc')
      .limit(limit + 1)
      .execute();
    const page = rows.slice(0, limit);
    return {
      poolId,
      items: page.map((row) => pointOf(stored('market event', row.payload, (value) => Value.Decode(Event, value)))),
      nextCursor: rows.length > limit ? (page.at(-1)?.settlement_id ?? null) : null,
    };
  }

  async sparkline(poolId: string, from: string, to: string): Promise<MarketSparkline> {
    const duration = epochNanos(to) - epochNanos(from);
    if (duration < 0n || duration > BigInt(SPARKLINE_WINDOW_MS) * 1_000_000n) {
      throw new InvalidRequest('Invalid market sparkline window');
    }
    // At most 169 hourly index reads cover the week, including its partial boundary hours.
    const { rows } = await sql<{ confirmed_at: string; spot_price: string }>`
      SELECT point.confirmed_at,point.spot_price
      FROM generate_series(
        date_trunc('hour',${from}::timestamptz AT TIME ZONE 'UTC'),
        date_trunc('hour',${to}::timestamptz AT TIME ZONE 'UTC'),
        interval '1 hour'
      ) AS bucket(at)
      CROSS JOIN LATERAL (
        SELECT e.confirmed_at,e.payload->>'spotPrice' AS spot_price
        FROM market_pool_events e
        WHERE e.pool_id=${poolId}
          AND e.confirmed_at>=GREATEST(bucket.at AT TIME ZONE 'UTC',${from}::timestamptz)
          AND e.confirmed_at<(bucket.at+interval '1 hour') AT TIME ZONE 'UTC'
          AND e.confirmed_at<=${to}::timestamptz
          AND CASE
            WHEN jsonb_typeof(e.payload->'spotPrice')='string' AND e.payload->>'spotPrice' ~ ${SPOT_PRICE.source}
            THEN (e.payload->>'spotPrice')::numeric>0
            ELSE false
          END
        ORDER BY e.confirmed_at DESC,e.settlement_id DESC
        LIMIT 1
      ) point
      ORDER BY point.confirmed_at`.execute(this.db);
    return {
      poolId,
      from,
      to,
      items: rows.map((row) => ({ at: isoInstant(row.confirmed_at), spotPrice: row.spot_price })),
    };
  }
}
