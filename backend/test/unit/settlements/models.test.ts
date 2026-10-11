import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { Value } from 'typebox/value';
import { jsonText } from '../../../src/platform/json.js';
import { Reserves, type Fill } from '../../../src/settlements/model.js';
import { readFill } from '../../../src/settlements/store.js';

describe('settlement models', () => {
  it('typed fills preserve instruments, actual amounts and decimal strings', () => {
    const fills: Fill[] = [
      {
        requestId: randomUUID(),
        amountOut: '999999.123456',
        feeBps: '25',
        actualFeeAmount: '0.00000000000025',
        outputInstrument: { admin: 'issuer', id: 'USDC' },
        type: 'swap',
      },
      {
        requestId: randomUUID(),
        actualBaseIn: '1',
        actualQuoteIn: '2',
        actualBaseRefund: '0.01',
        actualQuoteRefund: '0',
        actualLpOut: '1.2345678900',
        type: 'deposit',
      },
      {
        requestId: randomUUID(),
        actualLpBurned: '0.0000000001',
        actualBaseOut: '0.01',
        actualQuoteOut: '0.02',
        type: 'withdraw',
      },
    ];
    const encoded = jsonText(fills);
    for (const part of [
      '"type":"swap"',
      '"type":"deposit"',
      '"type":"withdraw"',
      '"actualLpOut":"1.2345678900"',
      '"actualLpBurned":"0.0000000001"',
    ]) {
      expect(encoded).toContain(part);
    }
    const decoded = (JSON.parse(encoded) as unknown[]).map(readFill);
    expect(decoded).toEqual(fills);
  });

  it('legacy fills and reserves expose missing execution fee and LP supply as null', () => {
    expect(
      readFill({
        requestId: 'legacy',
        amountOut: '10',
        outputInstrument: { admin: 'issuer', id: 'USDC' },
        type: 'swap',
      }),
    ).toMatchObject({ feeBps: null, actualFeeAmount: null });
    const reserves = { stateId: 'state', baseReserve: '1', quoteReserve: '2', spotPrice: '2', invariant: '2' };
    expect(Value.Decode(Reserves, reserves)).toEqual({ ...reserves, lpTokenSupply: null });
    expect(Value.Decode(Reserves, { ...reserves, lpTokenSupply: '1.0000000001' })).toMatchObject({
      lpTokenSupply: '1.0000000001',
    });
  });
});
