import type { WithdrawalPreparation, WithdrawalQuote } from '@canton-dex/shared';
import { ClaimMismatch, getRecordFields } from '@canton-dex/shared/prepared-claim';
import { verifyPreparedWithdrawal } from '@canton-dex/shared/prepared-request';
import type { Exercise } from '@canton-network/core-ledger-proto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { changePreparedRequest, cid, command, expiresAt, traderPartyId } from '../../prepared-request-fixture.js';

// The deposit vector turned into a withdrawal of 2 LP of a six-decimal pool, with its one LP holding consumed.
const preparedTransaction =
  'CqYICgMyLjESATAaiQYKATDCPoIGGv8FCgMyLjESQjAwMDIwMjAyMDIwMjAyMDIwMjAyMDIwMjAyMDIwMjAyMDIwMjAyMDIwMjAyMDIwMjAyMDIwMjAyMDIwMjAyMDIwMhoDZGV4IlQKQGFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWISBFBvb2waClBvb2xBY2Nlc3M6BnRyYWRlckolUG9vbEFjY2Vzc19SZXF1ZXN0TGlxdWlkaXR5V2l0aGRyYXdhbFKmBHKjBBJUCgxscEhvbGRpbmdDaWQSREpCMDAwNDA0MDQwNDA0MDQwNDA0MDQwNDA0MDQwNDA0MDQwNDA0MDQwNDA0MDQwNDA0MDQwNDA0MDQwNDA0MDQwNDA0ElEKCWNvbmZpZ0NpZBJESkIwMDAzMDMwMzAzMDMwMzAzMDMwMzAzMDMwMzAzMDMwMzAzMDMwMzAzMDMwMzAzMDMwMzAzMDMwMzAzMDMwMzAzMDMSTwoSYmFzZUFsbG9jYXRpb25BcmdzEjlyNxIbCgdjb250ZXh0EhByDhIMCgZ2YWx1ZXMSAmIAEhgKBG1ldGESEHIOEgwKBnZhbHVlcxICYgASUAoTcXVvdGVBbGxvY2F0aW9uQXJncxI5cjcSGwoHY29udGV4dBIQcg4SDAoGdmFsdWVzEgJiABIYCgRtZXRhEhByDhIMCgZ2YWx1ZXMSAmIAEk0KEGxwQWxsb2NhdGlvbkFyZ3MSOXI3EhsKB2NvbnRleHQSEHIOEgwKBnZhbHVlcxICYgASGAoEbWV0YRIQcg4SDAoGdmFsdWVzEgJiABKFAQoFdGVybXMSfHJ6EhkKCXJlcXVlc3RJZBIMQgp3aXRoZHJhd2FsEg8KCGxwQW1vdW50EgMyATISFAoKbWluQmFzZU91dBIGMgQxLjk5EhUKC21pblF1b3RlT3V0EgYyBDEuOTkSHwoSc2V0dGxlbWVudERlYWRsaW5lEgkpAIPRYnh2DgBiATEaxQEKATHCPr4BGrsBCgMyLjESQjAwMDQwNDA0MDQwNDA0MDQwNDA0MDQwNDA0MDQwNDA0MDQwNDA0MDQwNDA0MDQwNDA0MDQwNDA0MDQwNDA0MDQwNBoDZGV4IlQKQGFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWISBFBvb2waClBvb2xBY2Nlc3M6BnRyYWRlckoHQ29uc3VtZVICCgBYASIiEiAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAACIkCAESIAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAEvkHEhQKBnRyYWRlchIKd2l0aGRyYXdhbBoEc3luYyokMDAwMDAwMDAtMDAwMC0wMDAwLTAwMDAtMDAwMDAwMDAwMDAwMAE6ngIKmwIKAzIuMRJCMDAwMjAyMDIwMjAyMDIwMjAyMDIwMjAyMDIwMjAyMDIwMjAyMDIwMjAyMDIwMjAyMDIwMjAyMDIwMjAyMDIwMjAyGgNkZXgiVApAYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYhIEUG9vbBoKUG9vbEFjY2Vzcyp1cnMSDAoDZHZ2EgU6A2R2dhISCgZ0cmFkZXISCDoGdHJhZGVyEk8KB3Bvb2xDaWQSREpCMDAwMTAxMDEwMTAxMDEwMTAxMDEwMTAxMDEwMTAxMDEwMTAxMDEwMTAxMDEwMTAxMDEwMTAxMDEwMTAxMDEwMTAxOvsCCvgCCgMyLjESQjAwMDEwMTAxMDEwMTAxMDEwMTAxMDEwMTAxMDEwMTAxMDEwMTAxMDEwMTAxMDEwMTAxMDEwMTAxMDEwMTAxMDEwMRoDZGV4Ik4KQGFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWISBFBvb2waBFBvb2wq1wFy1AESDAoDZHZ2EgU6A2R2dhI/CgliYXNlVG9rZW4SMnIwEh4KCmluc3RydW1lbnQSEHIOEgwKAmlkEgZCBEJBU0USDgoIZGVjaW1hbHMSAhgMEkEKCnF1b3RlVG9rZW4SM3IxEh8KCmluc3RydW1lbnQSEXIPEg0KAmlkEgdCBVFVT1RFEg4KCGRlY2ltYWxzEgIYDBJACgdscFRva2VuEjVyMxIhCgppbnN0cnVtZW50EhNyERIPCgJpZBIJQgdscDpwb29sEg4KCGRlY2ltYWxzEgIYFDqKAgqHAgoDMi4xEkIwMDAzMDMwMzAzMDMwMzAzMDMwMzAzMDMwMzAzMDMwMzAzMDMwMzAzMDMwMzAzMDMwMzAzMDMwMzAzMDMwMzAzMDMaA2RleCJUCkBhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiEgRQb29sGgpQb29sQ29uZmlnKmFyXxIMCgNkdnYSBToDZHZ2Ek8KB3Bvb2xDaWQSREpCMDAwMTAxMDEwMTAxMDEwMTAxMDEwMTAxMDEwMTAxMDEwMTAxMDEwMTAxMDEwMTAxMDEwMTAxMDEwMTAxMDEwMTAxWIDAv4eFz50H';
const quote: WithdrawalQuote = {
  input: { poolId: cid('01'), lpAmount: '2', toleranceBps: 50 },
  stateCid: 'state',
  baseAmount: '2',
  quoteAmount: '2',
  minBaseOut: '1.99',
  minQuoteOut: '1.99',
  baseDecimals: 6,
  quoteDecimals: 6,
  settlementDeadline: '2099-01-01T00:05:00Z',
};
const preparation = {
  outcome: 'prepared',
  wallet: 'snap',
  requestId: 'withdrawal',
  quote,
  command,
  holdings: { lpHoldingCid: cid('04') },
  snap: { preparedTransaction, hash: 'OJ94UZukh9+vbY8rkyIAY4GyuKp4HyHJSih9+45ad5g=', expiresAt },
} satisfies WithdrawalPreparation;

beforeEach(() => {
  vi.spyOn(Date, 'now').mockReturnValue(Date.parse(expiresAt) - 1);
});
afterEach(() => vi.restoreAllMocks());

it('returns only the verified hash and the LP amount the withdrawal locks', async () => {
  const { hash, amounts } = await verifyPreparedWithdrawal(preparation, quote, traderPartyId);
  expect(Buffer.from(hash).toString('base64')).toBe(preparation.snap.hash);
  expect(amounts).toEqual([{ instrumentId: 'lp:pool', amount: '2' }]);
});

it.each<[string, (value: typeof preparation) => void, RegExp]>([
  ['the wrong hash', (p) => (p.snap.hash = Buffer.alloc(32).toString('base64')), /hash/],
  ['a different LP holding', (p) => (p.holdings.lpHoldingCid = cid('06')), /holding/],
  ['a different minimum', (p) => (p.quote.minBaseOut = '1.98'), /tolerance/],
  ['a different token precision', (p) => (p.quote.quoteDecimals = 2), /token precision/],
  ['a different signer', (p) => (p.command.partyId = 'other'), /reviewed quote/],
  ['an expired signing window', () => vi.mocked(Date.now).mockReturnValue(Date.parse(expiresAt)), /signing window/],
])('rejects %s before signing', async (_label, change, message) => {
  const changed = structuredClone(preparation);
  change(changed);
  const failure = verifyPreparedWithdrawal(changed, changed.quote, traderPartyId);
  await expect(failure).rejects.toThrow(message);
  await expect(failure).rejects.not.toBeInstanceOf(ClaimMismatch);
});

function changeTerm(field: string, numeric: string) {
  return (request: Exercise) => {
    const value = getRecordFields(getRecordFields(request.chosenValue).get('terms')).get(field);
    if (value?.sum.oneofKind !== 'numeric') throw new Error(`Missing ${field}`);
    value.sum.numeric = numeric;
  };
}

it.each([
  ['a larger LP amount', changeTerm('lpAmount', '3')],
  ['a lower base minimum', changeTerm('minBaseOut', '1')],
  ['a lower quote minimum', changeTerm('minQuoteOut', '0')],
])('rejects a rehashed transaction that signs %s than the review', async (_label, change) => {
  const snap = { ...preparation.snap, ...(await changePreparedRequest(preparedTransaction, change)) };
  await expect(verifyPreparedWithdrawal({ ...preparation, snap }, quote, traderPartyId)).rejects.toThrow(
    /limits differ from the review/,
  );
});

it.each<[string, (request: Exercise, spend: Exercise) => void, Record<string, string>?]>([
  ['an additional input contract', (_request, spend) => (spend.contractId = cid('06'))],
  [
    'a consumed contract the venue lists beside the LP holding',
    (_request, spend) => (spend.contractId = cid('06')),
    { configCid: cid('06') },
  ],
])('rejects a rehashed transaction with %s', async (_label, change, venueHoldings = {}) => {
  const snap = { ...preparation.snap, ...(await changePreparedRequest(preparedTransaction, change)) };
  const holdings = { ...preparation.holdings, ...venueHoldings };
  await expect(verifyPreparedWithdrawal({ ...preparation, holdings, snap }, quote, traderPartyId)).rejects.toThrow(
    /other than its input holdings/,
  );
});
