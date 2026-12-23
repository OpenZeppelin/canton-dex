import { calculateDepositQuote, verifyDepositLimits } from '@canton-dex/shared';
import { assert, expect, it } from 'vitest';

function createReserves(baseReserve: string, quoteReserve: string, lpTokenSupply: string) {
  return { baseReserve, quoteReserve, lpTokenSupply };
}
function createShareAmounts(expectedLpAmount: string, minLpOut = expectedLpAmount) {
  return { expectedLpAmount, minLpOut };
}
function createPriceRange(minRatio: string, maxRatio = minRatio) {
  return { minRatio, maxRatio };
}
const pool = { ...createReserves('100', '300', '173.2050807568'), baseDecimals: 6, quoteDecimals: 6 };
const input = { poolId: 'pool', side: 'quote' as const, amount: '13', slippageBps: 50 };
const roundedAmounts = {
  baseAmount: '4.333334',
  quoteAmount: '13',
  baseDecimals: 6,
  quoteDecimals: 6,
  ...createShareAmounts('7.5055534994', '7.468025732'),
  ...createPriceRange('2.985', '3.015'),
};

const quantum = '0.0000000001';
const tinyBudget = '0.0000000019';
const large = '100000000000000000000';
const nearLargest = '9999999999999999999999999990';
const subQuantumPrice = createReserves('1000000000000000', '1', '1');
const oversizedPrice = { ...createReserves(quantum, large, '1'), baseDecimals: 10 };
it.each([
  ['the Daml rounding example', {}, {}, roundedAmounts],
  [
    'a whole base token paired with a ten-decimal quote token',
    { side: 'base', amount: '3', slippageBps: 0 },
    { ...createReserves('10', '25.5', '15.9687194226'), baseDecimals: 0, quoteDecimals: 10 },
    {
      baseAmount: '3',
      quoteAmount: '7.6499999999',
      ...createShareAmounts('4.7906158267'),
      ...createPriceRange('2.55'),
    },
  ],
  [
    'a repeating reserve ratio',
    { amount: '1', slippageBps: 0 },
    createReserves('3', '1', '3'),
    createPriceRange('0.3333333333', '0.3333333334'),
  ],
  [
    'a budget that buys one LP quantum',
    { side: 'base', amount: tinyBudget },
    { quoteReserve: '10', lpTokenSupply: '10', baseDecimals: 10, quoteDecimals: 10 },
    { baseAmount: tinyBudget, quoteAmount: quantum, ...createShareAmounts(quantum) },
  ],
  ['one step per token', { amount: '0.000001' }, createReserves('1', '1', '1'), { expectedLpAmount: '0.000001' }],
  [
    'a product beyond the Daml decimal range',
    { amount: large },
    createReserves(large, large, large),
    { baseAmount: large, quoteAmount: large, expectedLpAmount: large },
  ],
] as const)('quotes %s within the signed limits', (_label, changes, state, amounts) => {
  const request = { ...input, ...changes };
  const quote = calculateDepositQuote(request, { ...pool, ...state });
  assert(quote.outcome === 'quoted');
  expect(quote.amounts).toMatchObject(amounts);
  verifyDepositLimits({ input: request, ...quote.amounts });
});

it.each([
  ['a nonpositive budget', { amount: '0' }, {}, 'invalid-amount'],
  ['an amount below the token precision', { amount: '0.0000001' }, {}, 'invalid-amount'],
  ['a budget below one LP quantum', { amount: '0.000001' }, { lpTokenSupply: quantum }, 'invalid-amount'],
  ['shares that redeem for zero base', { amount: '0.000002' }, {}, 'invalid-amount'],
  ['shares that redeem for zero quote', { side: 'base', amount: '0.000002' }, { quoteDecimals: 5 }, 'invalid-amount'],
  ['a budget whose LP shares overflow', { amount: large }, createReserves('1', '1', large), 'invalid-amount'],
  [
    'a deposit that takes a reserve above the largest Decimal',
    { slippageBps: 0 },
    createReserves(nearLargest, nearLargest, nearLargest),
    'invalid-amount',
  ],
  ['an empty pool', {}, { quoteReserve: '0' }, 'invalid-pool'],
  ['a price below the minimum tick', {}, subQuantumPrice, 'invalid-pool'],
  ['a price above the maximum ratio', { side: 'base', amount: quantum }, oversizedPrice, 'invalid-pool'],
  ['an invalid token precision', {}, { baseDecimals: 11 }, 'invalid-pool'],
  ['an excessive tolerance', { slippageBps: 5001 }, {}, 'invalid-tolerance'],
  ['a partial basis point', { slippageBps: 0.1 }, {}, 'invalid-tolerance'],
] as const)('reports the cause for %s', (_label, changes, state, outcome) => {
  expect(calculateDepositQuote({ ...input, ...changes }, { ...pool, ...state })).toEqual({ outcome });
});

it.each([
  ['changes the entered side', { quoteAmount: '14' }],
  ['sets a lower LP minimum', { minLpOut: '7' }],
  ['widens the ratio band', { maxRatio: '3.016' }],
  ['centres the ratio band away from the budgets', createPriceRange('9.95', '10.05')],
  ['pairs a budget more than one token step outside the band', { baseAmount: '4.4' }],
  ['declares a token precision coarser than its budget', { baseDecimals: 2 }],
])('rejects a quote that %s', (_label, changes) => {
  expect(() => {
    verifyDepositLimits({ input, ...roundedAmounts, ...changes });
  }).toThrow('does not preserve your amount and tolerance');
});
