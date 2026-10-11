import { describe, expect, it } from 'vitest';
import { InvalidRequest } from '../../../src/platform/errors.js';
import { parseJson, type JsonObject } from '../../../src/platform/request.js';
import { faucetRequest, faucetStatusPreparation, faucetSubmission } from '../../../src/tokens/requests.js';

const PREPARATION = 'd7df79ee-c1b4-4e7d-af10-9af9a379987d';

describe('faucet requests', () => {
  it('retains exact custom decimal literals and full instrument identity', () => {
    const body = parseJson(
      '{"amounts":[{"instrument":{"admin":"issuer","id":"BTC"},"amount":12345678901234567890.12345678}]}',
    ) as JsonObject;
    expect(faucetRequest(body)).toEqual({
      amounts: [{ instrument: { admin: 'issuer', id: 'BTC' }, amount: '12345678901234567890.12345678' }],
    });
  });

  it.each([
    {},
    { amounts: [] },
    { amounts: null },
    { amounts: {} },
    { amounts: [null] },
    { amounts: [{ instrument: { id: 'BTC' }, amount: '1' }] },
    { amounts: [{ instrument: { admin: 'issuer', id: 'BTC' } }] },
  ])('rejects malformed custom selections', (body) => {
    expect(() => faucetRequest(body)).toThrow(InvalidRequest);
  });

  it('supports latest status or an explicitly owned preparation lookup', () => {
    expect(faucetStatusPreparation({})).toBeUndefined();
    expect(faucetStatusPreparation({ preparationId: PREPARATION })).toBe(PREPARATION);
    expect(() => faucetStatusPreparation({ preparationId: 'invalid' })).toThrow(InvalidRequest);
    expect(() => faucetStatusPreparation({ preparationId: null })).toThrow(InvalidRequest);
  });

  it('reads a submission without changing its exact signature identity', () => {
    expect(faucetSubmission({ preparationId: PREPARATION, signature: 'signed-bytes' })).toEqual({
      preparationId: PREPARATION,
      signature: 'signed-bytes',
    });
  });
});
