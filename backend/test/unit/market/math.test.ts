import { describe, expect, it } from 'vitest';
import {
  aggregateSwaps,
  annualizedApr,
  multiplyExact,
  ratioDecimal,
  sumExact,
  usdTotal,
} from '../../../src/market/math.js';

describe('exact market arithmetic', () => {
  it('retains sub-token fee digits when summing currencies', () => {
    const result = aggregateSwaps([
      { amountIn: '0.0000000001', side: 'BASE', feeBps: '1', actualFeeAmount: '0.00000000000001' },
      { amountIn: '0.0000000001', side: 'BASE', feeBps: '1.0000000000', actualFeeAmount: '0.00000000000001' },
      { amountIn: '100', side: 'QUOTE', feeBps: '1', actualFeeAmount: '0.01' },
    ]);
    expect(result).toEqual({
      swapCount: 3,
      knownFeeSwapCount: 3,
      baseVolume: '0.0000000002',
      quoteVolume: '100',
      baseFees: '0.00000000000002',
      quoteFees: '0.01',
      feeBps: '1',
    });
  });

  it('does not lose integer digits above JavaScript safe precision', () => {
    expect(sumExact(['9999999999999999999999999999.0000000001', '0.0000000001'])).toBe(
      '9999999999999999999999999999.0000000002',
    );
    expect(multiplyExact('9999999999999999999999999999.0000000001', '0.0000000001')).toBe(
      '999999999999999999.99999999990000000001',
    );
  });

  it('keeps gross volume but leaves missing legacy fees unavailable', () => {
    expect(
      aggregateSwaps([
        { amountIn: '1', side: 'BASE', feeBps: '30', actualFeeAmount: '0.003' },
        { amountIn: '50', side: 'QUOTE', feeBps: null, actualFeeAmount: null },
      ]),
    ).toEqual({
      swapCount: 2,
      knownFeeSwapCount: 1,
      baseVolume: '1',
      quoteVolume: '50',
      baseFees: null,
      quoteFees: null,
      feeBps: null,
    });
  });

  it('rejects nominal fees that do not match the recorded execution rate', () => {
    expect(() => aggregateSwaps([{ amountIn: '1', side: 'BASE', feeBps: '30', actualFeeAmount: '0.004' }])).toThrow();
    expect(() =>
      aggregateSwaps([{ amountIn: '1', side: 'BASE', feeBps: '0.5', actualFeeAmount: '0.00005' }]),
    ).toThrow();
  });

  it('keeps zero fee and an empty window distinct from missing fees', () => {
    expect(aggregateSwaps([{ amountIn: '1', side: 'BASE', feeBps: '0', actualFeeAmount: '0' }]).baseFees).toBe('0');
    expect(aggregateSwaps([])).toEqual({
      swapCount: 0,
      knownFeeSwapCount: 0,
      baseVolume: '0',
      quoteVolume: '0',
      baseFees: '0',
      quoteFees: '0',
      feeBps: null,
    });
  });

  it('values each currency once and requires both explicit USD prices', () => {
    expect(usdTotal('2', '100', '10', '1')).toBe('120');
    expect(usdTotal('2', '100', null, '1')).toBeNull();
    expect(usdTotal('0', '0', null, null)).toBeNull();
  });

  it('annualizes a known daily fee ratio without compounding or rounding intermediate amounts', () => {
    expect(annualizedApr('0.12', '120')).toBe('36.5');
    expect(annualizedApr('0.00000000000002', '1')).toBe('0.0000000007');
    expect(annualizedApr('0', '120')).toBe('0');
    expect(annualizedApr('1', '0')).toBeNull();
    expect(annualizedApr(null, '120')).toBeNull();
  });

  it('does not invent a reserve ratio for an empty pool', () => {
    expect(ratioDecimal('0', '0')).toBeNull();
    expect(ratioDecimal('1', '3')).toBe('0.3333333333');
  });

  it.each(['-1', 'NaN', '1e3', '0.00000000000000000000000000000000000000001'])(
    'rejects invalid decimal %s',
    (value) => {
      expect(() => sumExact([value])).toThrow();
    },
  );
});
