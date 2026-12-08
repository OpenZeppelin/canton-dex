import {
  calculateLiquidityRatio,
  calculateMinimumPayouts,
  calculateRedemption,
  getWithdrawalTermsKey,
} from '@canton-dex/shared';
import { describe, expect, it } from 'vitest';

// The vectors are the amounts `LiquidityTests.daml` asserts for the same reserves, supplies and precisions.
describe('liquidity ratio', () => {
  it.each([
    ['the shares a quote budget affords, at LP precision', 10, 'down', '13', '173.2050807568', '300', '7.5055534994'],
    ['the shares a base budget affords, at LP precision', 10, 'down', '7', '173.2050807568', '100', '12.1243556529'],
    ['the base a deposit costs, rounded up', 6, 'up', '7.5055534994', '100', '173.2050807568', '4.333334'],
    ['the quote a deposit costs, when exact', 6, 'up', '7.5055534994', '300', '173.2050807568', '13'],
    ['a base payout, rounded down', 6, 'down', '7.5055534994', '104.333334', '180.7106342562', '4.333333'],
    ['a quote payout, rounded down', 6, 'down', '7.5055534994', '313', '180.7106342562', '12.999999'],
    ['a payout of a token without decimals', 0, 'down', '4.7906158267', '13', '20.7593352493', '2'],
    [
      'a payout of a token with ten decimals',
      10,
      'down',
      '4.7906158267',
      '33.1499999999',
      '20.7593352493',
      '7.6499999998',
    ],
    ['an exact payout', 6, 'down', '50', '250', '250', '50'],
    ['an exact ratio rounded up', 6, 'up', '10', '100', '100', '10'],
    ['a dust payout', 6, 'down', '0.0000000001', '200', '200', '0'],
    ['nothing', 6, 'up', '0', '1', '3', '0'],
    [
      'more digits than a number holds',
      10,
      'down',
      '9999999999999999999999999999.9999999999',
      '1',
      '1',
      '9999999999999999999999999999.9999999999',
    ],
  ] as const)('computes %s', (_case, decimals, rounding, amount, numerator, denominator, expected) => {
    expect(calculateLiquidityRatio(decimals, rounding, amount, numerator, denominator)).toBe(expected);
  });

  it.each([
    ['a zero denominator', 6, '1', '1', '0'],
    ['a negative amount', 6, '-1', '1', '1'],
    ['a negative numerator against a negative denominator', 6, '1', '-1', '-1'],
    ['an exponent', 6, '1e3', '1', '1'],
    ['text', 6, 'ten', '1', '1'],
    ['a bare fraction', 6, '.5', '1', '1'],
    ['an amount with eleven decimal places', 6, '1.00000000001', '1', '1'],
    ['eleven decimals', 11, '1', '1', '1'],
    ['a fractional precision', 1.5, '1', '1', '1'],
  ])('refuses %s', (_case, decimals, amount, numerator, denominator) => {
    expect(() => calculateLiquidityRatio(decimals, 'down', amount, numerator, denominator)).toThrow(RangeError);
  });
});

describe('redemption', () => {
  it.each([
    [
      'the odd deposit',
      {
        baseReserve: '104.333334',
        quoteReserve: '313',
        lpTokenSupply: '180.7106342562',
        lockedSupply: '173.2050807568',
      },
      '7.5055534994',
      { baseDecimals: 6, quoteDecimals: 6 },
      { baseAmount: '4.333333', quoteAmount: '12.999999' },
    ],
    [
      'a token without decimals against one with ten',
      {
        baseReserve: '13',
        quoteReserve: '33.1499999999',
        lpTokenSupply: '20.7593352493',
        lockedSupply: '15.9687194226',
      },
      '4.7906158267',
      { baseDecimals: 0, quoteDecimals: 10 },
      { baseAmount: '2', quoteAmount: '7.6499999998' },
    ],
    [
      'a proportional position',
      { baseReserve: '250', quoteReserve: '250', lpTokenSupply: '250', lockedSupply: '100' },
      '50',
      { baseDecimals: 6, quoteDecimals: 6 },
      { baseAmount: '50', quoteAmount: '50' },
    ],
  ])('quotes %s as the pool pays it', (_case, reserves, lpAmount, tokens, expected) => {
    expect(calculateRedemption(reserves, lpAmount, tokens)).toEqual(expected);
  });
});

describe('minimum payouts', () => {
  const tokens = { baseDecimals: 6, quoteDecimals: 0 };

  it.each([
    ['no tolerance', 0, { baseAmount: '4.333333', quoteAmount: '13' }],
    ['half a percent, rounded down to each token', 50, { baseAmount: '4.311666', quoteAmount: '12' }],
    ['the maximum tolerance', 5000, { baseAmount: '2.166666', quoteAmount: '6' }],
  ])('keeps the quote within %s', (_case, toleranceBps, expected) => {
    expect(calculateMinimumPayouts({ baseAmount: '4.333333', quoteAmount: '13' }, toleranceBps, tokens)).toEqual(
      expected,
    );
  });

  it.each([
    ['a negative tolerance', -1],
    ['a whole of basis points', 10_000],
    ['a fractional tolerance', 0.5],
  ])('refuses %s', (_case, toleranceBps) => {
    expect(() => calculateMinimumPayouts({ baseAmount: '1', quoteAmount: '1' }, toleranceBps, tokens)).toThrow(
      RangeError,
    );
  });
});

describe('withdrawal terms key', () => {
  const terms = { poolId: 'pool', lpAmount: '7.5', toleranceBps: 50 };

  it('matches amounts that differ only in trailing zeros', () => {
    expect(getWithdrawalTermsKey({ ...terms, lpAmount: '7.5000000000' })).toBe(getWithdrawalTermsKey(terms));
  });

  it.each([
    ['the pool', { poolId: 'other' }],
    ['the LP amount', { lpAmount: '7.4' }],
    ['the tolerance', { toleranceBps: 51 }],
  ])('tells terms apart by %s', (_case, changes) => {
    expect(getWithdrawalTermsKey({ ...terms, ...changes })).not.toBe(getWithdrawalTermsKey(terms));
  });
});
