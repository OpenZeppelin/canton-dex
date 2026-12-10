import { calculateSwapQuote } from '@canton-dex/shared';
import { expect, it } from 'vitest';

const input = { direction: 'BaseToQuote', amountIn: '10', toleranceBps: 50 } as const;
const pool = { baseReserve: '100', quoteReserve: '300', baseDecimals: 6, quoteDecimals: 6, feeBps: 30 };

it.each([
  ['the Daml reference vector', {}, {}, '27.198326', '27.062335', '0.03'],
  ['the opposite direction', { direction: 'QuoteToBase' }, {}, '3.21644', '3.200358', '0.03'],
  ['an updated fee and zero tolerance', { toleranceBps: 0 }, { feeBps: 0 }, '27.272727', '27.272727', '0'],
  ['an updated input reserve', {}, { baseReserve: '125' }, '22.16048', '22.049678', '0.03'],
  ['a whole-token input grid that rounds the fee up', {}, { baseDecimals: 0 }, '24.770642', '24.646789', '1'],
  [
    'a whole-token output grid that rounds the minimum up',
    { direction: 'QuoteToBase', toleranceBps: 5000 },
    { baseDecimals: 0 },
    '3',
    '2',
    '0.03',
  ],
  [
    'reserves beyond the exact integer range of a JavaScript number',
    { amountIn: '1', toleranceBps: 0 },
    { baseReserve: '9007199254740993', quoteReserve: '7800000000000000000', quoteDecimals: 10, feeBps: 0 },
    '865.9739592076',
    '865.9739592076',
    '0',
  ],
] as const)('prices %s', (_label, terms, state, amountOut, minOut, feeAmount) => {
  expect(calculateSwapQuote({ ...input, ...terms }, { ...pool, ...state })).toEqual({
    outcome: 'quoted',
    amounts: { amountOut, minOut, feeAmount },
  });
});

it.each([
  ['a zero input', { amountIn: '0' }, {}, 'invalid-amount'],
  ['input below token precision', { amountIn: '0.0000001' }, {}, 'invalid-amount'],
  ['one whole input token consumed by fee rounding', { amountIn: '1' }, { baseDecimals: 0 }, 'invalid-amount'],
  ['output below one token unit', { direction: 'QuoteToBase', amountIn: '1' }, { baseDecimals: 0 }, 'invalid-amount'],
  [
    'a final reserve beyond the Daml Decimal range',
    {},
    { baseReserve: '9999999999999999999999999990' },
    'invalid-amount',
  ],
  ['zero reserves', {}, { quoteReserve: '0' }, 'invalid-pool'],
  ['a reserve below token precision', {}, { quoteReserve: '0.0000001' }, 'invalid-pool'],
  ['invalid token decimals', {}, { quoteDecimals: -1 }, 'invalid-pool'],
  ['a 100% fee', {}, { feeBps: 10000 }, 'invalid-pool'],
  ['a fractional fee in basis points', {}, { feeBps: 0.5 }, 'invalid-pool'],
  ['a tolerance above half the estimate', { toleranceBps: 5001 }, {}, 'invalid-tolerance'],
  ['a fractional tolerance in basis points', { toleranceBps: 0.5 }, {}, 'invalid-tolerance'],
] as const)('rejects %s', (_label, terms, state, outcome) => {
  expect(calculateSwapQuote({ ...input, ...terms }, { ...pool, ...state })).toEqual({ outcome });
});
