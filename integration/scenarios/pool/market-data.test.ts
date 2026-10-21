import type { PoolMarketHistoryPoint, PoolMarketSummary, Settlement, SettlementFill, Swap } from '@canton-dex/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPool } from '../../tools/actions/pools.js';
import { provideLiquidity, requestSwap } from '../../tools/actions/requests.js';
import { settlementFixture } from '../../tools/actions/settlement-fixtures.js';
import { setSettlementPolicy, settleRequests } from '../../tools/actions/settlements.js';
import { expectSwapBatch } from '../../tools/assertions/settlements.js';
import { fundedTrader } from '../../tools/actions/traders.js';
import { createContext, type User } from '../../tools/support/context.js';
import { eventually } from '../../tools/support/eventually.js';
import { createdEvents } from '../../tools/support/ledger.js';

const MONEY_SCALE = 14;
const FEE_BPS = '30';
const SUMMARY_FIELDS = [
  'poolId',
  'name',
  'baseInstrument',
  'quoteInstrument',
  'baseReserve',
  'quoteReserve',
  'lpTokenSupply',
  'feeBps',
  'spotPrice',
  'stateId',
  'asOf',
  'pricing',
  'tvlUsd',
  'window24h',
  'aprEstimated',
  'coverage',
].sort();
const HISTORY_FIELDS = [
  'at',
  'spotPrice',
  'baseReserve',
  'quoteReserve',
  'lpTokenSupply',
  'feeBps',
  'swapCount',
  'baseVolume',
  'quoteVolume',
  'baseFees',
  'quoteFees',
].sort();

// Fees may use all fourteen fractional digits of amountIn × whole bps / 10000.
function moneyUnits(value: string | null | undefined): bigint {
  if (typeof value !== 'string' || !/^\d+(?:\.\d{1,14})?$/.test(value))
    throw new Error(`Expected an exact market amount, received ${String(value)}`);
  const [integer, fraction = ''] = value.split('.');
  return BigInt(`${integer}${fraction.padEnd(MONEY_SCALE, '0')}`);
}

function decimal(units: bigint, scale = MONEY_SCALE): string {
  const digits = units.toString().padStart(scale + 1, '0');
  const integer = digits.slice(0, -scale);
  const fraction = digits.slice(-scale).replace(/0+$/, '');
  return fraction.length === 0 ? integer : `${integer}.${fraction}`;
}

function expectedFee(request: Swap): bigint {
  return (moneyUnits(request.amountIn) * BigInt(FEE_BPS)) / 10_000n;
}

function expectMoney(actual: string | null | undefined, expected: bigint): void {
  expect(moneyUnits(actual)).toBe(expected);
}

describe('Saved catalogue liquidity', () => {
  it('updates an empty pool through the periodic market worker without a pool detail read', async () => {
    const ctx = await createContext();
    try {
      const pool = await createPool(ctx, {
        quoteSymbol: 'USDC',
        initialRatio: '60000',
      });
      const visitor = await ctx.user('catalogue-visitor');
      const entry = () =>
        visitor.client.pools.list().then((pools) => pools.find((item) => item.poolId === pool.poolId));
      expect(await entry()).toMatchObject({
        poolId: pool.poolId,
        hasLiquidity: false,
      });
      const provider = await fundedTrader(ctx, {
        name: 'catalogue-provider',
        poolIds: [pool.poolId],
      });
      await provideLiquidity(ctx, provider, pool.poolId, {
        maxBaseAmount: '0.001',
        maxQuoteAmount: '60',
      });

      // Only SQL reads occur here: the market worker must discover and persist the confirmed LP supply.
      const snapshot = await eventually(
        () =>
          ctx.database.rows<{ payload: PoolMarketSummary }>(
            'SELECT payload FROM market_pool_summaries WHERE pool_id=$1',
            [pool.poolId],
          ),
        (rows) => rows.length === 1 && moneyUnits(rows[0]!.payload.lpTokenSupply) > 0n,
        {
          timeoutMs: 90_000,
          pollMs: 500,
          label: 'catalogue liquidity refreshed by market worker',
        },
      );
      expect(moneyUnits(snapshot[0]!.payload.lpTokenSupply)).toBeGreaterThan(0n);
      const saved = await ctx.database.one<{
        lp_supply: string;
        market_is_newer: boolean;
      }>(
        `SELECT p.settings->>'lpTokenSupply' AS lp_supply,m.updated_at>p.updated_at AS market_is_newer
         FROM pools p JOIN market_pool_summaries m ON m.pool_id=p.pool_id WHERE p.pool_id=$1`,
        [pool.poolId],
      );
      expectMoney(saved.lp_supply, 0n);
      expect(saved.market_is_newer).toBe(true);
      expect(await entry()).toMatchObject({
        poolId: pool.poolId,
        hasLiquidity: true,
      });
    } finally {
      await ctx.close();
    }
  });
});

describe('Confirmed pool market data', () => {
  let fixture: Awaited<ReturnType<typeof settlementFixture>>;
  let visitor: User;
  let requests: Swap[];
  let batch: Settlement;
  let initialPoint: PoolMarketHistoryPoint;
  let summary: PoolMarketSummary;

  beforeAll(async () => {
    fixture = await settlementFixture({
      names: ['market-provider'],
      pool: { feeBps: FEE_BPS },
      liquidity: { maxBaseAmount: '0.05', maxQuoteAmount: '1' },
    });
    const {
      ctx,
      pool,
      traders: [trader],
    } = fixture;
    visitor = await ctx.user('market-visitor');
    await setSettlementPolicy(ctx, pool.poolId, 'swap', {
      automaticEnabled: false,
      batchSize: 2,
    });
    requests = [
      await requestSwap(trader, pool.poolId, { amountIn: '0.00001' }),
      await requestSwap(trader, pool.poolId, { amountIn: '0.00000001' }),
    ];
  });

  afterAll(async () => fixture?.ctx.close());

  it('excludes funded requests until their settlement is confirmed', async () => {
    const { pool } = fixture;
    expect(requests.map((request) => request.status)).toEqual(['READY', 'READY']);

    const market = await visitor.client.pools.market(pool.poolId);
    const history = await visitor.client.pools.marketHistory(pool.poolId);

    expect(market.coverage).toMatchObject({
      source: 'VENUE_CONFIRMED_SETTLEMENTS',
      settlementCount: 1,
      backfillPending: false,
    });
    expect(market.window24h.swapCount).toBe(0);
    expectMoney(market.window24h.baseVolume, 0n);
    expectMoney(market.window24h.quoteVolume, 0n);
    expect(market.window24h.feesUsd).toBeNull();
    expect(history.items).toHaveLength(1);
    expect(history.nextCursor).toBeNull();
    initialPoint = history.items[0]!;
    expect(initialPoint.swapCount).toBe(0);
    expect(initialPoint.lpTokenSupply).toBeTypeOf('string');
  });

  it('persists the execution fees and LP supply alongside the real Canton batch', async () => {
    const {
      ctx,
      pool,
      traders: [trader],
    } = fixture;
    batch = await settleRequests(ctx, pool.poolId, { type: 'swap' });

    await expectSwapBatch(ctx, pool.poolId, trader, batch, requests);

    const durable = await ctx.database.one<{
      status: string;
      update_id: string;
      fills: readonly SettlementFill[];
      reserves_after: Settlement['after'];
    }>('SELECT status,update_id,fills,reserves_after FROM settlement_batches WHERE id=$1', [batch.settlementId]);
    expect(durable).toEqual({
      status: 'CONFIRMED',
      update_id: batch.updateId,
      fills: batch.fills,
      reserves_after: batch.after,
    });
    expect(batch.fills).toHaveLength(2);
    for (const request of requests) {
      const fill = batch.fills.find((item) => item.requestId === request.swapId);
      if (fill?.type !== 'swap') throw new Error('Confirmed swap has no fill');
      expectMoney(fill.feeBps, moneyUnits(FEE_BPS));
      expectMoney(fill.actualFeeAmount, expectedFee(request));
    }
    const dust = batch.fills.find((item) => item.requestId === requests[1]!.swapId);
    if (dust?.type !== 'swap') throw new Error('Dust swap has no fill');
    expectMoney(dust.actualFeeAmount, moneyUnits('0.00000000003'));
    expect(batch.after!.lpTokenSupply).toBeTypeOf('string');
    expectMoney(batch.after!.lpTokenSupply, moneyUnits(batch.before!.lpTokenSupply));
  });

  it('reports real token metrics and leaves USD estimates unavailable without an external price source', async () => {
    const {
      ctx,
      pool,
      traders: [trader],
    } = fixture;
    summary = await visitor.client.pools.market(pool.poolId);
    const current = await eventually(
      () => ctx.operator.client.pools.get(pool.poolId),
      (detail) => detail.stateId === batch.after!.stateId,
      {
        timeoutMs: 30_000,
        pollMs: 250,
        label: 'catalogue reflects confirmed market state',
      },
    );
    const saved = await ctx.database.one<{ issuer_party_id: string }>(
      'SELECT issuer_party_id FROM test_token_configuration WHERE id=1',
    );

    expect(summary).toMatchObject({
      poolId: pool.poolId,
      stateId: batch.after!.stateId,
      baseInstrument: { admin: saved.issuer_party_id, id: 'BTC' },
      quoteInstrument: { admin: saved.issuer_party_id, id: 'ETH' },
      coverage: {
        source: 'VENUE_CONFIRMED_SETTLEMENTS',
        settlementCount: 2,
        backfillPending: false,
      },
    });
    expectMoney(summary.baseReserve, moneyUnits(batch.after!.baseReserve));
    expectMoney(summary.quoteReserve, moneyUnits(batch.after!.quoteReserve));
    expectMoney(summary.lpTokenSupply, moneyUnits(batch.after!.lpTokenSupply));
    expectMoney(summary.feeBps, moneyUnits(FEE_BPS));
    expect(current.stateId).toBe(batch.after!.stateId);
    expectMoney(summary.baseReserve, moneyUnits(current.settings.baseReserve));
    expectMoney(summary.quoteReserve, moneyUnits(current.settings.quoteReserve));
    expectMoney(summary.lpTokenSupply, moneyUnits(current.settings.lpTokenSupply));
    expectMoney(
      summary.spotPrice,
      ((moneyUnits(summary.quoteReserve) * 10n ** 10n + moneyUnits(summary.baseReserve) / 2n) /
        moneyUnits(summary.baseReserve)) *
        10n ** BigInt(MONEY_SCALE - 10),
    );
    expect(summary.pricing).toEqual({
      base: { status: 'MISSING', price: null },
      quote: { status: 'MISSING', price: null },
    });
    for (const instrument of [summary.baseInstrument, summary.quoteInstrument]) {
      const observations = await ctx.database.rows<{ usd: string }>(
        'SELECT usd::text FROM market_usd_prices WHERE admin=$1 AND instrument_id=$2',
        [instrument.admin, instrument.id],
      );
      expect(observations).toHaveLength(0);
    }

    const volume = requests.reduce((total, request) => total + moneyUnits(request.amountIn), 0n);
    const fees = requests.reduce((total, request) => total + expectedFee(request), 0n);
    expect(summary.window24h).toMatchObject({
      swapCount: 2,
      knownFeeSwapCount: 2,
      valuationBasis: 'CURRENT_PRICES',
      to: summary.asOf,
    });
    expect(Date.parse(summary.window24h.to) - Date.parse(summary.window24h.from)).toBe(86_400_000);
    expectMoney(summary.window24h.baseVolume, volume);
    expectMoney(summary.window24h.quoteVolume, 0n);
    expectMoney(summary.window24h.baseFees, fees);
    expectMoney(summary.window24h.quoteFees, 0n);
    expect(summary.tvlUsd).toBeNull();
    expect(summary.window24h.volumeUsd).toBeNull();
    expect(summary.window24h.feesUsd).toBeNull();
    expect(summary.aprEstimated).toBeNull();

    const history = await visitor.client.pools.marketHistory(pool.poolId);
    expect(Object.keys(summary).sort()).toEqual(SUMMARY_FIELDS);
    for (const point of history.items) expect(Object.keys(point).sort()).toEqual(HISTORY_FIELDS);
    const response = JSON.stringify({ summary, history });
    for (const privateValue of [
      trader.partyId,
      trader.name,
      trader.onboarding.id,
      ...requests.flatMap((request) => [request.swapId, request.quoteId, ...request.allocationCids]),
    ])
      expect(response).not.toContain(privateValue);
    expect(response).not.toMatch(
      /"(?:trader|account|requests|fills|requestId|swapId|quoteId|allocationCids|preparedTransaction|signature)"\s*:/,
    );
  });

  it('keeps one chart point per confirmed batch through paging and periodic refresh', async () => {
    const { ctx, pool } = fixture;
    const history = await visitor.client.pools.marketHistory(pool.poolId, {
      limit: 100,
    });
    expect(history.items).toHaveLength(2);
    expect(history.nextCursor).toBeNull();
    expect(history.items[1]).toEqual(initialPoint);
    const point = history.items[0]!;
    expect(point.swapCount).toBe(2);
    expectMoney(point.spotPrice, moneyUnits(batch.after!.spotPrice));
    expectMoney(point.baseReserve, moneyUnits(batch.after!.baseReserve));
    expectMoney(point.quoteReserve, moneyUnits(batch.after!.quoteReserve));
    expectMoney(point.lpTokenSupply, moneyUnits(batch.after!.lpTokenSupply));
    expectMoney(point.feeBps, moneyUnits(FEE_BPS));
    expectMoney(point.baseVolume, moneyUnits(summary.window24h.baseVolume));
    expectMoney(point.baseFees, moneyUnits(summary.window24h.baseFees));
    expectMoney(point.quoteVolume, 0n);
    expectMoney(point.quoteFees, 0n);
    expect(Date.parse(point.at)).toBeGreaterThanOrEqual(Date.parse(initialPoint.at));
    expect(summary.coverage.historySince).toBe(initialPoint.at);
    expect(summary.coverage.lastConfirmedAt).toBe(point.at);

    // A delayed confirmation must retain its execution time, not move into the latest market window.
    const transaction = await ctx.ledger.transaction(batch.updateId!, [ctx.dvv.partyId]);
    const state = createdEvents(transaction).find((event) => event.contractId === batch.after!.stateId);
    expect(state).toBeDefined();
    expect(Date.parse(point.at)).toBe(Date.parse(state!.createdAt));

    const firstPage = await visitor.client.pools.marketHistory(pool.poolId, {
      limit: 1,
    });
    expect(firstPage.items).toEqual([point]);
    expect(firstPage.nextCursor).not.toBeNull();
    const secondPage = await visitor.client.pools.marketHistory(pool.poolId, {
      limit: 1,
      before: firstPage.nextCursor!,
    });
    expect(secondPage.items).toEqual([initialPoint]);
    expect(secondPage.nextCursor).toBeNull();

    const repeated = await Promise.all([
      visitor.client.pools.market(pool.poolId),
      visitor.client.pools.market(pool.poolId),
    ]);
    for (const result of repeated) expect(result.coverage.settlementCount).toBe(2);
    const snapshot = () =>
      ctx.database.one<{ payload: PoolMarketSummary }>('SELECT payload FROM market_pool_summaries WHERE pool_id=$1', [
        pool.poolId,
      ]);
    const before = await snapshot();
    // Only SQL reads occur during this wait, so the new timestamp proves the worker ran.
    const refreshed = await eventually(
      snapshot,
      (row) => Date.parse(row.payload.asOf) > Date.parse(before.payload.asOf),
      {
        timeoutMs: 90_000,
        pollMs: 500,
        label: 'periodic market summary refresh',
      },
    );
    expect(refreshed.payload).toMatchObject({
      stateId: summary.stateId,
      coverage: { settlementCount: 2, backfillPending: false },
    });
    expectMoney(refreshed.payload.baseReserve, moneyUnits(summary.baseReserve));
    expectMoney(refreshed.payload.quoteReserve, moneyUnits(summary.quoteReserve));
    expectMoney(refreshed.payload.lpTokenSupply, moneyUnits(summary.lpTokenSupply));
    expect(refreshed.payload.tvlUsd).toBeNull();
    expect(refreshed.payload.aprEstimated).toBeNull();
    expect(refreshed.payload.pricing).toEqual(summary.pricing);

    const events = await ctx.database.rows<{
      settlement_id: string;
      update_id: string;
      source_status: string;
      payload: PoolMarketHistoryPoint & {
        settlementId: string;
        updateId: string;
        knownFeeSwapCount: number;
      };
    }>(
      'SELECT e.settlement_id,e.update_id,b.status AS source_status,e.payload FROM market_pool_events e JOIN settlement_batches b ON b.id=e.settlement_id WHERE e.pool_id=$1 ORDER BY e.confirmed_at DESC,e.settlement_id DESC',
      [pool.poolId],
    );
    expect(events).toHaveLength(2);
    expect(new Set(events.map((event) => event.settlement_id)).size).toBe(2);
    expect(events[0]).toMatchObject({
      settlement_id: batch.settlementId,
      update_id: batch.updateId,
      source_status: 'CONFIRMED',
      payload: { ...point, knownFeeSwapCount: 2 },
    });
    for (const event of events) expect(event.source_status).toBe('CONFIRMED');
    const confirmed = await ctx.database.rows<{ id: string }>(
      "SELECT id FROM settlement_batches WHERE pool_id=$1 AND status='CONFIRMED'",
      [pool.poolId],
    );
    expect(events.map((event) => event.settlement_id).sort()).toEqual(confirmed.map((row) => row.id).sort());
    expect((await visitor.client.pools.marketHistory(pool.poolId)).items).toEqual(history.items);
  });
});
