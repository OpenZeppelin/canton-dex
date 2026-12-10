import type { SnapSwapPreparation, SwapSnapPrepare } from '@canton-dex/shared';
import { getRecordFields } from '@canton-dex/shared/prepared-claim';
import { verifyPreparedSwap } from '@canton-dex/shared/prepared-request';
import { Value, type Exercise } from '@canton-network/core-ledger-proto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { changePreparedRequest, cid, command, expiresAt, traderPartyId } from '../../prepared-request-fixture.js';

// The synthetic grant and pool from the withdrawal vector, with a swap of 2 BASE for at least 1.99 QUOTE.
const preparedTransaction =
  'Cu0HCgMyLjESATAa0AUKATDCPskFGsYFCgMyLjESQjAwMDIwMjAyMDIwMjAyMDIwMjAyMDIwMjAyMDIwMjAyMDIwMjAyMDIwMjAyMDIwMjAyMDIwMjAyMDIwMjAyMDIwMhoDZGV4IlQKQGFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWISBFBvb2waClBvb2xBY2Nlc3M6BnRyYWRlckoWUG9vbEFjY2Vzc19SZXF1ZXN0U3dhcFL8A3L5AxJXCg9pbnB1dEhvbGRpbmdDaWQSREpCMDAwNDA0MDQwNDA0MDQwNDA0MDQwNDA0MDQwNDA0MDQwNDA0MDQwNDA0MDQwNDA0MDQwNDA0MDQwNDA0MDQwNDA0ElEKCWNvbmZpZ0NpZBJESkIwMDAzMDMwMzAzMDMwMzAzMDMwMzAzMDMwMzAzMDMwMzAzMDMwMzAzMDMwMzAzMDMwMzAzMDMwMzAzMDMwMzAzMDMSUAoTaW5wdXRBbGxvY2F0aW9uQXJncxI5cjcSGwoHY29udGV4dBIQcg4SDAoGdmFsdWVzEgJiABIYCgRtZXRhEhByDhIMCgZ2YWx1ZXMSAmIAElEKFG91dHB1dEFsbG9jYXRpb25BcmdzEjlyNxIbCgdjb250ZXh0EhByDhIMCgZ2YWx1ZXMSAmIAEhgKBG1ldGESEHIOEgwKBnZhbHVlcxICYgASpQEKBXRlcm1zEpsBcpgBEjMKCXJlcXVlc3RJZBImQiQ2ZjM5YjM1ZC0yODUyLTQ4MGYtYTMyOS0zNzY0MTEzNTBkM2USHQoJZGlyZWN0aW9uEhCCAQ0SC0Jhc2VUb1F1b3RlEg8KCGFtb3VudEluEgMyATISEAoGbWluT3V0EgYyBDEuOTkSHwoSc2V0dGxlbWVudERlYWRsaW5lEgkpAIPRYnh2DgBiATEaxQEKATHCPr4BGrsBCgMyLjESQjAwMDQwNDA0MDQwNDA0MDQwNDA0MDQwNDA0MDQwNDA0MDQwNDA0MDQwNDA0MDQwNDA0MDQwNDA0MDQwNDA0MDQwNBoDZGV4IlQKQGFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWISBFBvb2waClBvb2xBY2Nlc3M6BnRyYWRlckoHQ29uc3VtZVICCgBYASIiEiAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAACIkCAESIAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAEpMIEi4KBnRyYWRlchIkNmYzOWIzNWQtMjg1Mi00ODBmLWEzMjktMzc2NDExMzUwZDNlGgRzeW5jKiQwMDAwMDAwMC0wMDAwLTAwMDAtMDAwMC0wMDAwMDAwMDAwMDAwATqeAgqbAgoDMi4xEkIwMDAyMDIwMjAyMDIwMjAyMDIwMjAyMDIwMjAyMDIwMjAyMDIwMjAyMDIwMjAyMDIwMjAyMDIwMjAyMDIwMjAyMDIaA2RleCJUCkBhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiEgRQb29sGgpQb29sQWNjZXNzKnVycxIMCgNkdnYSBToDZHZ2EhIKBnRyYWRlchIIOgZ0cmFkZXISTwoHcG9vbENpZBJESkIwMDAxMDEwMTAxMDEwMTAxMDEwMTAxMDEwMTAxMDEwMTAxMDEwMTAxMDEwMTAxMDEwMTAxMDEwMTAxMDEwMTAxMDE6+wIK+AIKAzIuMRJCMDAwMTAxMDEwMTAxMDEwMTAxMDEwMTAxMDEwMTAxMDEwMTAxMDEwMTAxMDEwMTAxMDEwMTAxMDEwMTAxMDEwMTAxGgNkZXgiTgpAYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYhIEUG9vbBoEUG9vbCrXAXLUARIMCgNkdnYSBToDZHZ2Ej8KCWJhc2VUb2tlbhIycjASHgoKaW5zdHJ1bWVudBIQcg4SDAoCaWQSBkIEQkFTRRIOCghkZWNpbWFscxICGAwSQQoKcXVvdGVUb2tlbhIzcjESHwoKaW5zdHJ1bWVudBIRcg8SDQoCaWQSB0IFUVVPVEUSDgoIZGVjaW1hbHMSAhgMEkAKB2xwVG9rZW4SNXIzEiEKCmluc3RydW1lbnQSE3IREg8KAmlkEglCB2xwOnBvb2wSDgoIZGVjaW1hbHMSAhgUOooCCocCCgMyLjESQjAwMDMwMzAzMDMwMzAzMDMwMzAzMDMwMzAzMDMwMzAzMDMwMzAzMDMwMzAzMDMwMzAzMDMwMzAzMDMwMzAzMDMwMxoDZGV4IlQKQGFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWISBFBvb2waClBvb2xDb25maWcqYXJfEgwKA2R2dhIFOgNkdnYSTwoHcG9vbENpZBJESkIwMDAxMDEwMTAxMDEwMTAxMDEwMTAxMDEwMTAxMDEwMTAxMDEwMTAxMDEwMTAxMDEwMTAxMDEwMTAxMDEwMTAxMDFYgMC/h4XPnQc=';
const reviewedTerms: SwapSnapPrepare['terms'] = {
  requestId: '6f39b35d-2852-480f-a329-376411350d3e',
  direction: 'BaseToQuote',
  amountIn: '2',
  minOut: '1.99',
  settlementDeadline: '2099-01-01T00:05:00Z',
};
const reviewed: SwapSnapPrepare = { poolId: cid('01'), grantCid: command.grantContractId, terms: reviewedTerms };
const preparation: SnapSwapPreparation = {
  outcome: 'prepared',
  poolId: reviewed.poolId,
  requestId: reviewedTerms.requestId,
  terms: reviewedTerms,
  command,
  inputHoldingCid: cid('04'),
  minDeadlineMs: 120_000,
  maxDeadlineMs: 600_000,
  snap: { preparedTransaction, hash: 'SKXxOz3QU+6eTOem/mfuEjpVisbhdwjiclnzKC4K/mM=', expiresAt },
};

const setField = (path: string[], json: Parameters<typeof Value.fromJson>[0]) => (root: Exercise) => {
  const value = path.reduce<Value | undefined>((record, field) => getRecordFields(record).get(field), root.chosenValue);
  if (!value) throw new Error(`Missing ${path.join('.')} in the test vector`);
  value.sum = Value.fromJson(json).sum;
};
const setDirection = (constructor: string) => setField(['terms', 'direction'], { enum: { constructor } });
async function rehash(change: Parameters<typeof changePreparedRequest>[1]) {
  return { ...preparation, snap: { expiresAt, ...(await changePreparedRequest(preparedTransaction, change)) } };
}
beforeEach(() => void vi.spyOn(Date, 'now').mockReturnValue(Date.parse(expiresAt) - 1));
afterEach(() => vi.restoreAllMocks());

it.each([
  ['BaseToQuote', 'BASE', 'QUOTE'],
  ['QuoteToBase', 'QUOTE', 'BASE'],
] as const)('returns the signed hash, payment and minimum for %s', async (direction, input, output) => {
  const terms = { ...reviewedTerms, direction };
  const response = direction === 'BaseToQuote' ? preparation : await rehash(setDirection(direction));
  const result = await verifyPreparedSwap({ ...response, terms }, { ...reviewed, terms }, traderPartyId);
  expect(Buffer.from(result.hash).toString('base64')).toBe(response.snap.hash);
  expect(result.amounts).toEqual([{ instrumentId: input, amount: '2' }]);
  expect(result.minimums).toEqual([{ instrumentId: output, amount: '1.99' }]);
});

it('verifies a prepared swap on the venue clock when the browser clock is ahead', async () => {
  vi.mocked(Date.now).mockReturnValue(Date.parse(reviewedTerms.settlementDeadline) + 1);
  const result = await verifyPreparedSwap(preparation, reviewed, traderPartyId, () => Date.parse(expiresAt) - 1);
  expect(Buffer.from(result.hash).toString('base64')).toBe(preparation.snap.hash);
});

it.each<[string, (root: Exercise, spend: Exercise) => void, RegExp]>([
  ['opposite direction', setDirection('QuoteToBase'), /direction/],
  ['text instead of a direction enum', setField(['terms', 'direction'], { text: 'BaseToQuote' }), /direction/],
  ['larger input', setField(['terms', 'amountIn'], { numeric: '2.01' }), /limits/],
  ['lower output minimum', setField(['terms', 'minOut'], { numeric: '1.98' }), /limits/],
  ['later deadline', setField(['terms', 'settlementDeadline'], { timestamp: '4070909100000001' }), /deadline/],
  ['different grant', (root) => (root.contractId = cid('06')), /as the trader/],
  ['different holding', setField(['inputHoldingCid'], { contractId: cid('06') }), /holding/],
  ['unreviewed consumption', (_root, spend) => (spend.contractId = cid('06')), /consumes a contract/],
])('rejects a rehashed swap with %s', async (_label, change, error) => {
  await expect(verifyPreparedSwap(await rehash(change), reviewed, traderPartyId)).rejects.toThrow(error);
});

it.each<[string, (preparation: SnapSwapPreparation, review: SwapSnapPrepare) => void, RegExp]>([
  ['different hash', (p) => (p.snap.hash = Buffer.alloc(32).toString('base64')), /hash/],
  ['different pool', (_p, review) => (review.poolId = cid('06')), /reviewed/],
  ['different reviewed grant', (_p, review) => (review.grantCid = cid('06')), /reviewed/],
  ['different signer', (p) => (p.command.partyId = 'other'), /reviewed/],
  ['expired signing window', () => vi.mocked(Date.now).mockReturnValue(Date.parse(expiresAt)), /signing window/],
  ['shorter registry TTL', (p) => (p.maxDeadlineMs = 240_000), /deadline/],
])('rejects a %s before signing', async (_label, change, error) => {
  const [response, review] = structuredClone([preparation, reviewed] as const);
  change(response, review);
  await expect(verifyPreparedSwap(response, review, traderPartyId)).rejects.toThrow(error);
});
