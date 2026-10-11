import { describe, expect, it } from 'vitest';
import type { PoolMarketHistoryPoint } from '@canton-dex/client';
import { priceChart } from '../features/market/priceChart';

function point(at: string, spotPrice: string | null): PoolMarketHistoryPoint {
  return {
    at,
    spotPrice,
    baseReserve: '1',
    quoteReserve: spotPrice ?? '0',
    lpTokenSupply: '1',
    feeBps: '30',
    swapCount: 1,
    baseVolume: '1',
    quoteVolume: '0',
    baseFees: '0.003',
    quoteFees: '0',
  };
}

describe('confirmed pool price chart', () => {
  it('orders newest-first API history by confirmation time and uses elapsed time on the x-axis', () => {
    const chart = priceChart([
      point('2026-10-10T03:00:00Z', '30'),
      point('2026-10-10T00:00:00Z', '10'),
      point('2026-10-10T01:00:00Z', '20'),
    ])!;
    expect(chart.points.map((item) => item.spotPrice)).toEqual(['10', '20', '30']);
    expect(chart.line).toBe('12,188 217.33333333333331,100 628,12');
    const heights = chart.line.split(' ').map((coordinates) => Number(coordinates.split(',')[1]) / chart.height);
    expect(Math.min(...heights)).toBe(0.06);
    expect(Math.max(...heights)).toBe(0.94);
  });

  it('preserves differences smaller than float precision at large pool prices', () => {
    const chart = priceChart([
      point('2026-10-10T00:00:00Z', '1000000000000000000000000000.0000000001'),
      point('2026-10-10T01:00:00Z', '1000000000000000000000000000.0000000002'),
    ])!;
    expect(chart.line).toBe('12,188 628,12');
    expect(chart.low).toBe('1000000000000000000000000000.0000000001');
  });

  it('keeps sub-millisecond confirmations in chronological order and preserves their spacing', () => {
    const chart = priceChart([
      point('2026-10-10T00:00:00.000004Z', '30'),
      point('2026-10-10T00:00:00.000002Z', '20'),
      point('2026-10-10T00:00:00.000001Z', '10'),
    ])!;
    expect(chart.points.map((item) => item.spotPrice)).toEqual(['10', '20', '30']);
    expect(chart.line).toBe('12,188 217.33333333333331,100 628,12');
  });

  it('shows a flat series without dividing by zero', () => {
    const chart = priceChart([
      point('2026-10-10T00:00:00Z', '0.0000000001'),
      point('2026-10-10T01:00:00Z', '0.0000000001'),
    ])!;
    expect(chart.line).toBe('12,100 628,100');
  });

  it('keeps distinct same-time batches visible and centers a single observation', () => {
    expect(priceChart([point('2026-10-10T00:00:00Z', '2')])!.line).toBe('320,100');
    const chart = priceChart([point('2026-10-10T00:00:00Z', '2'), point('2026-10-10T00:00:00Z', '1')])!;
    expect(chart.line).toBe('12,188 628,12');
    expect([...chart.points].reverse().map((item) => item.spotPrice)).toEqual(['2', '1']);
  });

  it('does not invent prices for an empty pool or malformed observation', () => {
    expect(
      priceChart([
        point('2026-10-10T00:00:00Z', null),
        point('2026-10-10T00:00:00Z', '0'),
        point('2026-10-10T00:00:00Z', '-1'),
        point('invalid', '1'),
        point('2026-10-10T00:00:00Z', 'invalid'),
      ]),
    ).toBeNull();
    const chart = priceChart([
      point('2026-10-10T00:00:00Z', '0.0000000001'),
      point('2026-10-10T01:00:00Z', '0'),
      point('2026-10-10T02:00:00Z', '0.0000000002'),
    ])!;
    expect(chart.points).toHaveLength(2);
    expect(chart.low).toBe('0.0000000001');
    expect(chart.line).toBe('12,188 628,12');
  });
});
