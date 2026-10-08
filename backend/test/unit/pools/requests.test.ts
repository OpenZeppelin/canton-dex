import { describe, expect, it } from 'vitest';
import { problemFor } from '../../../src/platform/problems.js';
import { poolDecision } from '../../../src/pools/requests.js';

describe('pool decision requests', () => {
  it('explains a zero initial ratio while retaining exact positive ratios', () => {
    let failure: unknown;
    try {
      poolDecision({ action: 'accept', initialRatio: '0' });
    } catch (error) {
      failure = error;
    }
    expect(problemFor(failure)).toEqual({
      status: 400,
      code: 'INVALID_INITIAL_RATIO',
      detail: 'Amount must be positive',
    });
    expect(poolDecision({ action: 'accept', initialRatio: '0.0000000001' })).toEqual({
      action: 'accept',
      initialRatio: '0.0000000001',
    });
  });
});
