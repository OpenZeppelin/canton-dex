import { decimalToUnits, isGrantable, isQuantized, unitsToDecimal } from '@canton-dex/shared';
import { describe, expect, it } from 'vitest';

describe('decimal amounts', () => {
  it.each([
    ['0', 0n, '0'],
    ['1', 10_000_000_000n, '1'],
    ['0.0000000001', 1n, '0.0000000001'],
    ['250.5000000000', 2_505_000_000_000n, '250.5'],
    ['1000.0000000000', 10_000_000_000_000n, '1000'],
    ['100', 1_000_000_000_000n, '100'],
    // More digits than a JavaScript number holds exactly.
    [
      '9999999999999999999999999999.9999999999',
      99999999999999999999999999999999999999n,
      '9999999999999999999999999999.9999999999',
    ],
  ])('reads %s as %d units and writes it back without trailing zeros', (text, units, written) => {
    expect(decimalToUnits(text)).toBe(units);
    expect(unitsToDecimal(units)).toBe(written);
  });

  it('adds what a number would round', () => {
    expect(unitsToDecimal(decimalToUnits('0.1') + decimalToUnits('0.2'))).toBe('0.3');
  });
});

describe('token precision', () => {
  it.each([
    ['1.5', 6],
    ['0.000001', 6],
    ['5', 0],
    ['0.0000000001', 10],
  ])('carries %s exactly with %d decimals', (amount, decimals) => {
    expect(isQuantized(amount, decimals)).toBe(true);
  });

  it.each([
    ['0.0000001', 6],
    ['5.5', 0],
    ['1e-3', 6],
  ])('cannot carry %s with %d decimals', (amount, decimals) => {
    expect(isQuantized(amount, decimals)).toBe(false);
  });
});

describe('what the faucet grants', () => {
  const instrument = { instrumentId: 'BASE', decimals: 6, defaultAmount: '1000', maxAmount: '100000' };

  it.each(['0.000001', '1', '1.000000', '99999.999999', '100000', '100000.0000000000'])('grants %s', (amount) => {
    expect(isGrantable(instrument, amount)).toBe(true);
  });

  it.each([
    ['zero', '0'],
    ['zero with decimals', '0.000000'],
    ['more than the maximum', '100000.000001'],
    ['more decimal places than the instrument has', '0.0000001'],
    ['a negative amount', '-1'],
    ['an exponent', '1e3'],
    ['a leading zero', '01'],
    ['a trailing point', '1.'],
    ['a bare fraction', '.5'],
    ['a thousands separator', '1,000'],
    ['surrounding space', ' 1 '],
    ['eleven decimal places', '1.00000000000'],
    ['twenty-nine integer digits', '1'.repeat(29)],
    ['text', 'ten'],
    ['nothing', ''],
  ])('refuses %s', (_case, amount) => {
    expect(isGrantable(instrument, amount)).toBe(false);
  });

  it('grants whole amounts only for an instrument without decimals, and any precision up to ten', () => {
    expect(isGrantable({ ...instrument, decimals: 0 }, '5')).toBe(true);
    expect(isGrantable({ ...instrument, decimals: 0 }, '5.5')).toBe(false);
    expect(isGrantable({ ...instrument, decimals: 10 }, '0.0000000001')).toBe(true);
  });
});
