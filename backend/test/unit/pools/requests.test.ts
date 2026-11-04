import { describe, expect, it } from 'vitest';
import { problemFor } from '../../../src/platform/problems.js';
import { poolDecision } from '../../../src/pools/requests.js';

const FACTORIES = { lpAllocationFactory: 'lp-allocation', lpSettlementFactory: 'lp-settlement' };

describe('pool decision requests', () => {
  it('explains a zero initial ratio while retaining exact positive ratios', () => {
    let failure: unknown;
    try {
      poolDecision({ action: 'accept', initialRatio: '0', ...FACTORIES });
    } catch (error) {
      failure = error;
    }
    expect(problemFor(failure)).toEqual({
      status: 400,
      code: 'INVALID_INITIAL_RATIO',
      detail: 'Amount must be positive',
    });
    expect(poolDecision({ action: 'accept', initialRatio: '0.0000000001', ...FACTORIES })).toEqual({
      action: 'accept',
      initialRatio: '0.0000000001',
      ...FACTORIES,
    });
  });

  it.each(['lpAllocationFactory', 'lpSettlementFactory'])('requires a bounded string for %s', (field) => {
    for (const value of [undefined, null, '', '   ', true, 1, 'a'.repeat(513)]) {
      expect(() => poolDecision({ action: 'accept', initialRatio: '1', ...FACTORIES, [field]: value })).toThrow();
    }
    expect(
      poolDecision({ action: 'accept', initialRatio: '1', ...FACTORIES, [field]: 'a'.repeat(512) }),
    ).toHaveProperty(field, 'a'.repeat(512));
  });

  it('rejects acceptance arguments on a rejection', () => {
    expect(poolDecision({ action: 'reject' })).toEqual({ action: 'reject' });
    for (const field of ['initialRatio', 'lpAllocationFactory', 'lpSettlementFactory']) {
      expect(() => poolDecision({ action: 'reject', [field]: 'value' })).toThrow();
    }
  });
});
