import { describe, expect, it } from 'vitest';
import { depositRatio, maximumDepositAmounts, pairedDepositAmounts } from '../features/liquidity/depositAmounts';
import type { PoolDetail, TokenBalance } from '../lib/api/types';
import { BALANCES, EMPTY_POOL, POOL } from './venue-fixtures';

const PROPORTIONAL = {
  ...POOL.settings,
  baseReserve: '3',
  quoteReserve: '7',
  lpTokenSupply: '5',
};
const INITIAL = { ...EMPTY_POOL.settings, initialRatio: '2.3333333333' };

function balance(side: 'base' | 'quote', available: string): TokenBalance {
  return {
    ...BALANCES.balances[side === 'base' ? 0 : 1]!,
    available,
    total: '1000000',
    locked: '999999',
  };
}

describe('matched deposit amounts', () => {
  it.each([
    ['base', '1', { base: '1', quote: '2.333334' }],
    ['quote', '1', { base: '0.42857143', quote: '1' }],
  ] as const)('matches a %s input at the reserve ratio and token precision', (side, input, pair) => {
    expect(pairedDepositAmounts(PROPORTIONAL, side, input, 8, 6)).toEqual(pair);
    expect(pairedDepositAmounts(PROPORTIONAL, side, pair[side], 8, 6)).toEqual(pair);
  });

  it('removes LP precision dust from the input before review', () => {
    const settings = {
      ...PROPORTIONAL,
      baseReserve: '1000000',
      quoteReserve: '2',
      lpTokenSupply: '1',
    };
    const pair = { base: '0.0001', quote: '0.0000000002' };
    expect(pairedDepositAmounts(settings, 'base', '0.00010001', 8, 10)).toEqual(pair);
    // Both maxima fund exactly 0.0000000001 LP, so neither token needs a refund.
    expect(pairedDepositAmounts(settings, 'base', pair.base, 8, 10)).toEqual(pair);
    expect(pairedDepositAmounts(settings, 'quote', pair.quote, 8, 10)).toEqual(pair);
  });

  it('preserves amounts beyond JavaScript double precision', () => {
    const settings = {
      ...PROPORTIONAL,
      baseReserve: '1',
      quoteReserve: '2',
      lpTokenSupply: '1',
    };
    expect(pairedDepositAmounts(settings, 'base', '900719925.4740991', 10, 10)).toEqual({
      base: '900719925.4740991',
      quote: '1801439850.9481982',
    });
  });

  it.each([
    ['base', '1', { base: '1', quote: '2.333334' }],
    ['quote', '1', { base: '0.42857142', quote: '1' }],
  ] as const)('uses the configured initial ratio for a %s input in an empty pool', (side, input, pair) => {
    expect(pairedDepositAmounts(INITIAL, side, input, 8, 6)).toEqual(pair);
  });

  it('respects whole-token precision', () => {
    expect(pairedDepositAmounts(PROPORTIONAL, 'base', '2', 0, 0)).toEqual({
      base: '2',
      quote: '5',
    });
    expect(pairedDepositAmounts(PROPORTIONAL, 'base', '0.5', 0, 6)).toBeUndefined();
  });

  it.each(['', '0', '-1', '1e3', '1,000', '01', '0.', '0.123456789', '1.00000000001'])(
    'does not invent an amount for invalid input %j',
    (input) => expect(pairedDepositAmounts(PROPORTIONAL, 'base', input, 8, 6)).toBeUndefined(),
  );

  it.each([undefined, -1, 11, 1.5])('requires supported token precision %s', (decimals) => {
    expect(pairedDepositAmounts(PROPORTIONAL, 'base', '1', decimals, 6)).toBeUndefined();
    expect(pairedDepositAmounts(PROPORTIONAL, 'base', '1', 8, decimals)).toBeUndefined();
  });

  it('rejects inputs too small to mint an LP unit or the permanently locked minimum', () => {
    const settings = {
      ...PROPORTIONAL,
      baseReserve: '1000000',
      lpTokenSupply: '1',
    };
    expect(pairedDepositAmounts(settings, 'base', '0.00000001', 8, 6)).toBeUndefined();
    expect(pairedDepositAmounts({ ...INITIAL, initialRatio: '1' }, 'base', '0.00000001', 8, 8)).toBeUndefined();
  });

  it.each([
    undefined,
    { ...PROPORTIONAL, baseReserve: '0' },
    { ...PROPORTIONAL, quoteReserve: '0' },
    { ...PROPORTIONAL, lpTokenSupply: 'bad' },
    { ...PROPORTIONAL, initialRatio: '0' },
    { ...INITIAL, baseReserve: '1' },
  ])('refuses missing or inconsistent pool state', (settings) => {
    expect(pairedDepositAmounts(settings, 'base', '1', 8, 6)).toBeUndefined();
    expect(depositRatio(settings)).toBeUndefined();
  });

  it('rejects ledger arithmetic overflow without rounding or throwing', () => {
    const settings = {
      ...PROPORTIONAL,
      baseReserve: '1',
      quoteReserve: '1',
      lpTokenSupply: '1000000000',
    };
    expect(pairedDepositAmounts(settings, 'base', '1000000000', 10, 10)).toBeUndefined();
    expect(pairedDepositAmounts({ ...INITIAL, initialRatio: '1' }, 'base', '1000000000', 10, 10)).toBeUndefined();
    expect(pairedDepositAmounts(PROPORTIONAL, 'base', '10000000000000000000000000000', 10, 10)).toBeUndefined();
  });
});

describe('maximum matched deposit', () => {
  it.each(['base', 'quote'] as const)('limits %s Max by both available balances', (side) => {
    expect(maximumDepositAmounts(PROPORTIONAL, side, balance('base', '1'), balance('quote', '1'))).toEqual({
      base: '0.42857143',
      quote: '1',
      side: 'quote',
    });
    expect(maximumDepositAmounts(PROPORTIONAL, side, balance('base', '1'), balance('quote', '100'))).toEqual({
      base: '1',
      quote: '2.333334',
      side: 'base',
    });
    const settings = {
      ...PROPORTIONAL,
      baseReserve: '1',
      quoteReserve: '1',
      lpTokenSupply: '1',
    };
    const base = { ...balance('base', '1000000000000000000'), decimals: 10 };
    const quote = {
      ...balance('quote', '1000000000000000000'),
      decimals: 10,
    };
    const maximum = maximumDepositAmounts(settings, side, base, quote);
    const pair = {
      base: '999999999999999999.9999999999',
      quote: '999999999999999999.9999999999',
    };
    expect(maximum).toEqual({ ...pair, side });
    expect(pairedDepositAmounts(settings, maximum!.side, maximum![maximum!.side], 10, 10)).toEqual(pair);
    expect(pairedDepositAmounts(settings, side, base.available, 10, 10)).toBeUndefined();
  });

  it('limits initial pool deposits at the configured ratio', () => {
    expect(maximumDepositAmounts(INITIAL, 'base', balance('base', '1'), balance('quote', '1'))).toEqual({
      base: '0.42857142',
      quote: '1',
      side: 'quote',
    });
    const settings = { ...INITIAL, initialRatio: '1' };
    const base = { ...balance('base', '1000000000000000000'), decimals: 10 };
    const quote = { ...balance('quote', '1000000000000000000'), decimals: 10 };
    const pair = {
      base: '999999999.9999999999',
      quote: '999999999.9999999999',
    };
    for (const side of ['base', 'quote'] as const) {
      const maximum = maximumDepositAmounts(settings, side, base, quote);
      expect(maximum).toEqual({ ...pair, side: 'base' });
      expect(pairedDepositAmounts(settings, maximum!.side, maximum![maximum!.side], 10, 10)).toEqual(pair);
    }
    expect(pairedDepositAmounts(settings, 'base', '1000000000', 10, 10)).toBeUndefined();
  });

  it.each(['base', 'quote'] as const)('preserves the limiting anchor when replaying a %s Max', (side) => {
    const settings = {
      ...PROPORTIONAL,
      baseReserve: '2',
      quoteReserve: '7',
      lpTokenSupply: '3',
    };
    const base = { ...balance('base', '1'), decimals: 0 };
    const quote = { ...balance('quote', '4'), decimals: 0 };
    const maximum = maximumDepositAmounts(settings, side, base, quote);
    expect(maximum).toEqual({ base: '1', quote: '4', side: 'base' });
    expect(pairedDepositAmounts(settings, maximum!.side, maximum![maximum!.side], 0, 0)).toEqual({
      base: base.available,
      quote: quote.available,
    });
  });

  it('requires available holdings of the exact instruments', () => {
    const base = balance('base', '1');
    const quote = balance('quote', '100');
    expect(maximumDepositAmounts(PROPORTIONAL, 'base', undefined, quote)).toBeUndefined();
    expect(maximumDepositAmounts(PROPORTIONAL, 'base', base, balance('quote', '0'))).toBeUndefined();
    expect(maximumDepositAmounts(PROPORTIONAL, 'base', quote, base)).toBeUndefined();
    expect(
      maximumDepositAmounts(
        PROPORTIONAL,
        'base',
        { ...base, instrument: { ...base.instrument, admin: 'other' } },
        quote,
      ),
    ).toBeUndefined();
  });
});

describe('deposit ratio display', () => {
  it('uses reserves for funded pools and configured ratio for empty pools', () => {
    expect(depositRatio(PROPORTIONAL)).toBe('2.3333333333');
    expect(depositRatio(INITIAL)).toBe('2.3333333333');
    expect(depositRatio({ ...PROPORTIONAL, baseReserve: '6' })).toBe('1.1666666667');
  });

  it('does not report a false zero or a ratio outside the ledger decimal range', () => {
    expect(
      depositRatio({
        ...PROPORTIONAL,
        baseReserve: '100',
        quoteReserve: '0.0000000001',
      }),
    ).toBeUndefined();
    const settings: PoolDetail['settings'] = {
      ...PROPORTIONAL,
      baseReserve: '0.0000000001',
      quoteReserve: '1000000000000000000000000000',
    };
    expect(depositRatio(settings)).toBeUndefined();
  });
});
