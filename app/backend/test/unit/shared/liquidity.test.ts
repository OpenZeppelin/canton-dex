import {
  DecimalRangeError,
  calculateDepositAmounts,
  calculateLiquidityRatio,
  calculateMinimumPayouts,
  calculateRedemption,
  calculateWithdrawalQuote,
  toWithdrawalSettlementId,
  verifyWithdrawalLimits,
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

  // `MathTests.daml` expects the ledger to fail on the first vector.
  it.each([
    ['a product', 10, 'down', '1000000000000', '1000000000000', '0.0000000001'],
    ['a result that rounding up takes', 0, 'up', '9999999999999999999999999999.9999999999', '1', '1'],
  ] as const)(
    'refuses %s above the largest Decimal, where the ledger aborts',
    (_case, decimals, rounding, amount, numerator, denominator) => {
      expect(() => calculateLiquidityRatio(decimals, rounding, amount, numerator, denominator)).toThrow(
        DecimalRangeError,
      );
    },
  );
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

describe('deposit amounts', () => {
  it('charges the shares the smaller budget affords, rounded up, as the pool settles the odd deposit', () => {
    const reserves = { baseReserve: '100', quoteReserve: '300', lpTokenSupply: '173.2050807568' };
    const budgets = { maxBaseAmount: '7', maxQuoteAmount: '13' };
    expect(calculateDepositAmounts(reserves, budgets, { baseDecimals: 6, quoteDecimals: 6 })).toEqual({
      baseAmount: '4.333334',
      quoteAmount: '13',
      lpAmount: '7.5055534994',
    });
  });
});

describe('minimum payouts', () => {
  const tokens = { baseDecimals: 6, quoteDecimals: 0 };

  it.each([
    ['no tolerance', 0, { baseAmount: '4.333333', quoteAmount: '13' }],
    ['one basis point, rounded up so a coarse payout keeps it', 1, { baseAmount: '4.3329', quoteAmount: '13' }],
    ['half a percent, rounded up to each token', 50, { baseAmount: '4.311667', quoteAmount: '13' }],
    ['the maximum tolerance', 5000, { baseAmount: '2.166667', quoteAmount: '7' }],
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

describe('withdrawal quote', () => {
  const state = { baseReserve: '100', quoteReserve: '300', lpTokenSupply: '150', baseDecimals: 6, quoteDecimals: 0 };
  const input = { poolId: 'pool', lpAmount: '15', toleranceBps: 50 };
  const amounts = {
    baseAmount: '10',
    quoteAmount: '30',
    minBaseOut: '9.95',
    minQuoteOut: '30',
    baseDecimals: 6,
    quoteDecimals: 0,
  };

  it('quotes the payouts and the minima the tolerance leaves, each at its token precision', () => {
    expect(calculateWithdrawalQuote(input, state)).toEqual({ outcome: 'quoted', amounts });
    verifyWithdrawalLimits({ input, ...amounts });
  });

  it.each([
    ['an LP amount above the supply', { lpAmount: '150.0000000001' }, {}, 'invalid-amount'],
    ['an LP amount that redeems to nothing', { lpAmount: '0.0000000001' }, {}, 'invalid-amount'],
    ['an LP amount that pays nothing of the coarser token', { lpAmount: '0.1' }, {}, 'invalid-amount'],
    ['a pool without LP supply', {}, { lpTokenSupply: '0' }, 'invalid-pool'],
    ['a tolerance above the maximum', { toleranceBps: 5001 }, {}, 'invalid-tolerance'],
  ] as const)('reports the cause for %s', (_label, changes, poolChanges, outcome) => {
    expect(calculateWithdrawalQuote({ ...input, ...changes }, { ...state, ...poolChanges })).toEqual({ outcome });
  });

  it.each([
    ['lowers a minimum', { minBaseOut: '9' }],
    ['rounds a coarse minimum down past the tolerance', { minQuoteOut: '29' }],
    ['raises a minimum above the tolerance', { minBaseOut: '9.96' }],
    ['pays nothing of one token', { baseAmount: '0', minBaseOut: '0' }],
    ['states a payout finer than its token', { quoteAmount: '30.5' }],
    ['changes the tolerance', { input: { ...input, toleranceBps: 100 } }],
  ])('rejects a quote that %s', (_label, changes) => {
    expect(() => {
      verifyWithdrawalLimits({ input, ...amounts, ...changes });
    }).toThrow('does not preserve your tolerance');
  });

  it('identifies the terms as Lib.Liquidity.withdrawalId does', () => {
    const terms = {
      requestId: 'request',
      lpAmount: '1.5',
      minBaseOut: '0',
      minQuoteOut: '0.25',
      settlementDeadline: '2026-12-04T11:30:00Z',
    };
    expect(toWithdrawalSettlementId(terms)).toBe('withdrawal:request:15000000000:0:2500000000:1796383800000000');
  });
});
