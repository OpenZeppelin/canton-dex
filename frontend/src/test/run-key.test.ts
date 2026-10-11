import { describe, expect, it, vi } from 'vitest';
import type { SettlementSelection } from '../lib/api/types';
import { outstandingRunIntent, recordRunIntent, resolveRunIntent } from '../lib/runKey';

const ACCOUNT = 'operator';
const POOL = 'pool';
const NAME = `dex.settlement-intent.${ACCOUNT}.${POOL}`;
const KEY = '11111111-0000-4000-8000-000000000042';
const SELECTION: SettlementSelection = {
  type: 'swap',
  retryOf: null,
  stateVersion: 'pool-state:configuration',
  policyVersion: 4,
  requests: [{ type: 'swap', requestId: 'request-1' }],
};
const INTENT = { idempotencyKey: KEY, selection: SELECTION };

describe('stored manual runs', () => {
  it('distinguishes an absent record from a fully parsed intent', () => {
    expect(outstandingRunIntent(ACCOUNT, POOL)).toEqual({ status: 'absent' });
    window.localStorage.setItem(NAME, JSON.stringify(INTENT));
    expect(outstandingRunIntent(ACCOUNT, POOL)).toEqual({ status: 'available', intent: INTENT });
  });

  it('keeps all request families and the exact selection of a retry', () => {
    for (const type of ['swap', 'deposit', 'withdraw'] as const) {
      const intent = {
        ...INTENT,
        selection: { ...SELECTION, type, retryOf: 'earlier-batch', requests: [{ type, requestId: 'request-1' }] },
      };
      window.localStorage.setItem(NAME, JSON.stringify(intent));
      expect(outstandingRunIntent(ACCOUNT, POOL)).toEqual({ status: 'available', intent });
    }
  });

  it.each([0, -1, Number.MAX_SAFE_INTEGER + 1, 2 ** 63 - 1024, -(2 ** 63 - 1024)])(
    'keeps the integer policy version %s as stored',
    (policyVersion) => {
      const intent = { ...INTENT, selection: { ...SELECTION, policyVersion } };
      window.localStorage.setItem(NAME, JSON.stringify(intent));
      expect(outstandingRunIntent(ACCOUNT, POOL)).toEqual({ status: 'available', intent });
    },
  );

  it.each([
    ['malformed JSON', '{'],
    ['null intent', 'null'],
    ['array intent', '[]'],
    ['missing key', JSON.stringify({ selection: SELECTION })],
    ['empty key', JSON.stringify({ ...INTENT, idempotencyKey: '' })],
    ['missing selection', JSON.stringify({ idempotencyKey: KEY })],
    ['boolean selection', JSON.stringify({ ...INTENT, selection: true })],
    ['unknown family', JSON.stringify({ ...INTENT, selection: { ...SELECTION, type: 'other' } })],
    ['missing retry', JSON.stringify({ ...INTENT, selection: { ...SELECTION, retryOf: undefined } })],
    ['invalid retry', JSON.stringify({ ...INTENT, selection: { ...SELECTION, retryOf: 1 } })],
    ['empty state version', JSON.stringify({ ...INTENT, selection: { ...SELECTION, stateVersion: ' ' } })],
    ['missing policy version', JSON.stringify({ ...INTENT, selection: { ...SELECTION, policyVersion: undefined } })],
    ['fractional policy version', JSON.stringify({ ...INTENT, selection: { ...SELECTION, policyVersion: 1.5 } })],
    ['policy version above int64', JSON.stringify({ ...INTENT, selection: { ...SELECTION, policyVersion: 2 ** 63 } })],
    [
      'policy version that serializes below int64',
      JSON.stringify({ ...INTENT, selection: { ...SELECTION, policyVersion: -(2 ** 63) } }),
    ],
    [
      'policy version below int64',
      JSON.stringify({ ...INTENT, selection: { ...SELECTION, policyVersion: -(2 ** 64) } }),
    ],
    ['exponent policy version', JSON.stringify({ ...INTENT, selection: { ...SELECTION, policyVersion: 1e21 } })],
    ['non-array requests', JSON.stringify({ ...INTENT, selection: { ...SELECTION, requests: {} } })],
    ['null request', JSON.stringify({ ...INTENT, selection: { ...SELECTION, requests: [null] } })],
    [
      'wrong request family',
      JSON.stringify({
        ...INTENT,
        selection: { ...SELECTION, requests: [{ type: 'deposit', requestId: 'request-1' }] },
      }),
    ],
    ['missing request id', JSON.stringify({ ...INTENT, selection: { ...SELECTION, requests: [{ type: 'swap' }] } })],
    [
      'duplicate membership',
      JSON.stringify({
        ...INTENT,
        selection: { ...SELECTION, requests: [...SELECTION.requests, ...SELECTION.requests] },
      }),
    ],
  ])('preserves %s and refuses to replace its unanswered key', (_label, raw) => {
    window.localStorage.setItem(NAME, raw);
    const write = vi.spyOn(Storage.prototype, 'setItem');

    expect(outstandingRunIntent(ACCOUNT, POOL).status).toBe('invalid');
    expect(() => recordRunIntent(ACCOUNT, POOL, SELECTION)).toThrow('saved manual run is invalid');
    expect(resolveRunIntent(ACCOUNT, POOL, KEY).status).toBe('invalid');
    expect(window.localStorage.getItem(NAME)).toBe(raw);
    expect(write).not.toHaveBeenCalled();
  });

  it('treats a failed storage read as unavailable and writes nothing', () => {
    window.localStorage.setItem(NAME, JSON.stringify(INTENT));
    const read = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new DOMException('Storage blocked', 'SecurityError');
    });
    const write = vi.spyOn(Storage.prototype, 'setItem');

    expect(outstandingRunIntent(ACCOUNT, POOL).status).toBe('unreadable');
    expect(() => recordRunIntent(ACCOUNT, POOL, SELECTION)).toThrow('could not read the saved manual run');
    expect(write).not.toHaveBeenCalled();
    read.mockRestore();
    expect(window.localStorage.getItem(NAME)).toBe(JSON.stringify(INTENT));
  });

  it('does not remove another run when an earlier run is answered', () => {
    window.localStorage.setItem(NAME, JSON.stringify(INTENT));
    expect(resolveRunIntent(ACCOUNT, POOL, 'another-key')).toEqual({ status: 'available', intent: INTENT });
    expect(window.localStorage.getItem(NAME)).toBe(JSON.stringify(INTENT));
  });

  it('clears only a readable matching key after the venue answers it', () => {
    window.localStorage.setItem(NAME, JSON.stringify(INTENT));
    expect(resolveRunIntent(ACCOUNT, POOL, KEY)).toEqual({ status: 'absent' });
    expect(window.localStorage.getItem(NAME)).toBeNull();
  });

  it('keeps an answered record when storage refuses removal', () => {
    window.localStorage.setItem(NAME, JSON.stringify(INTENT));
    vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(() => {
      throw new DOMException('Storage blocked', 'SecurityError');
    });
    expect(resolveRunIntent(ACCOUNT, POOL, KEY).status).toBe('unreadable');
    expect(window.localStorage.getItem(NAME)).toBe(JSON.stringify(INTENT));
  });

  it('blocks when storage reports removal but the answered record remains', () => {
    window.localStorage.setItem(NAME, JSON.stringify(INTENT));
    vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(() => {});
    expect(resolveRunIntent(ACCOUNT, POOL, KEY).status).toBe('unreadable');
    expect(window.localStorage.getItem(NAME)).toBe(JSON.stringify(INTENT));
  });
});
