import { POOL_TEMPLATES, type DepositPreparation, type DepositQuote } from '@canton-dex/shared';
import { ClaimMismatch, computePreparedTransactionHash, getRecordFields } from '@canton-dex/shared/prepared-claim';
import { verifyPreparedDeposit } from '@canton-dex/shared/prepared-request';
import { PreparedTransaction, type Exercise } from '@canton-network/core-ledger-proto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

// Synthetic V3 wire vector: trader requests 2 BASE + 2 QUOTE from a pool of six-decimal tokens, with one consumed holding.
const preparedTransaction =
  'CqoJCgMyLjESATAajQcKATDCPoYHGoMHCgMyLjESQjAwMDIwMjAyMDIwMjAyMDIwMjAyMDIwMjAyMDIwMjAyMDIwMjAyMDIwMjAyMDIwMjAyMDIwMjAyMDIwMjAyMDIwMhoDZGV4IlQKQGFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWISBFBvb2waClBvb2xBY2Nlc3M6BnRyYWRlckoiUG9vbEFjY2Vzc19SZXF1ZXN0TGlxdWlkaXR5RGVwb3NpdFKtBXKqBRJWCg5iYXNlSG9sZGluZ0NpZBJESkIwMDA0MDQwNDA0MDQwNDA0MDQwNDA0MDQwNDA0MDQwNDA0MDQwNDA0MDQwNDA0MDQwNDA0MDQwNDA0MDQwNDA0MDQSVwoPcXVvdGVIb2xkaW5nQ2lkEkRKQjAwMDUwNTA1MDUwNTA1MDUwNTA1MDUwNTA1MDUwNTA1MDUwNTA1MDUwNTA1MDUwNTA1MDUwNTA1MDUwNTA1MDUwNRJRCgljb25maWdDaWQSREpCMDAwMzAzMDMwMzAzMDMwMzAzMDMwMzAzMDMwMzAzMDMwMzAzMDMwMzAzMDMwMzAzMDMwMzAzMDMwMzAzMDMwMzAzEk8KEmJhc2VBbGxvY2F0aW9uQXJncxI5cjcSGwoHY29udGV4dBIQcg4SDAoGdmFsdWVzEgJiABIYCgRtZXRhEhByDhIMCgZ2YWx1ZXMSAmIAElAKE3F1b3RlQWxsb2NhdGlvbkFyZ3MSOXI3EhsKB2NvbnRleHQSEHIOEgwKBnZhbHVlcxICYgASGAoEbWV0YRIQcg4SDAoGdmFsdWVzEgJiABJNChBscEFsbG9jYXRpb25BcmdzEjlyNxIbCgdjb250ZXh0EhByDhIMCgZ2YWx1ZXMSAmIAEhgKBG1ldGESEHIOEgwKBnZhbHVlcxICYgASsQEKBXRlcm1zEqcBcqQBEhYKCXJlcXVlc3RJZBIJQgdkZXBvc2l0Eh8KEnNldHRsZW1lbnREZWFkbGluZRIJKQCD0WJ4dg4AEhQKDW1heEJhc2VBbW91bnQSAzIBMhIVCg5tYXhRdW90ZUFtb3VudBIDMgEyEhIKCG1pbkxwT3V0EgYyBDEuOTkSEwoIbWluUmF0aW8SBzIFMC45OTUSEwoIbWF4UmF0aW8SBzIFMS4wMDViATEaxQEKATHCPr4BGrsBCgMyLjESQjAwMDQwNDA0MDQwNDA0MDQwNDA0MDQwNDA0MDQwNDA0MDQwNDA0MDQwNDA0MDQwNDA0MDQwNDA0MDQwNDA0MDQwNBoDZGV4IlQKQGFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWISBFBvb2waClBvb2xBY2Nlc3M6BnRyYWRlckoHQ29uc3VtZVICCgBYASIiEiAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAACIkCAESIAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAErQHEhEKBnRyYWRlchIHZGVwb3NpdBoEc3luYyokMDAwMDAwMDAtMDAwMC0wMDAwLTAwMDAtMDAwMDAwMDAwMDAwMAE6ngIKmwIKAzIuMRJCMDAwMjAyMDIwMjAyMDIwMjAyMDIwMjAyMDIwMjAyMDIwMjAyMDIwMjAyMDIwMjAyMDIwMjAyMDIwMjAyMDIwMjAyGgNkZXgiVApAYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYhIEUG9vbBoKUG9vbEFjY2Vzcyp1cnMSDAoDZHZ2EgU6A2R2dhISCgZ0cmFkZXISCDoGdHJhZGVyEk8KB3Bvb2xDaWQSREpCMDAwMTAxMDEwMTAxMDEwMTAxMDEwMTAxMDEwMTAxMDEwMTAxMDEwMTAxMDEwMTAxMDEwMTAxMDEwMTAxMDEwMTAxOrkCCrYCCgMyLjESQjAwMDEwMTAxMDEwMTAxMDEwMTAxMDEwMTAxMDEwMTAxMDEwMTAxMDEwMTAxMDEwMTAxMDEwMTAxMDEwMTAxMDEwMRoDZGV4Ik4KQGFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWISBFBvb2waBFBvb2wqlQFykgESDAoDZHZ2EgU6A2R2dhI/CgliYXNlVG9rZW4SMnIwEh4KCmluc3RydW1lbnQSEHIOEgwKAmlkEgZCBEJBU0USDgoIZGVjaW1hbHMSAhgMEkEKCnF1b3RlVG9rZW4SM3IxEh8KCmluc3RydW1lbnQSEXIPEg0KAmlkEgdCBVFVT1RFEg4KCGRlY2ltYWxzEgIYDDqKAgqHAgoDMi4xEkIwMDAzMDMwMzAzMDMwMzAzMDMwMzAzMDMwMzAzMDMwMzAzMDMwMzAzMDMwMzAzMDMwMzAzMDMwMzAzMDMwMzAzMDMaA2RleCJUCkBhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiYWJhYmFiEgRQb29sGgpQb29sQ29uZmlnKmFyXxIMCgNkdnYSBToDZHZ2Ek8KB3Bvb2xDaWQSREpCMDAwMTAxMDEwMTAxMDEwMTAxMDEwMTAxMDEwMTAxMDEwMTAxMDEwMTAxMDEwMTAxMDEwMTAxMDEwMTAxMDEwMTAxWIDAv4eFz50H';
const trader = 'trader';
const packageId = 'ab'.repeat(32);
const cid = (byte: string) => '00' + byte.repeat(32);
const expiresAt = '2099-01-01T00:00:00Z';
const quote: DepositQuote = {
  input: { poolId: cid('01'), amount: '2', side: 'base', slippageBps: 50 },
  stateCid: 'state',
  baseAmount: '2',
  quoteAmount: '2',
  expectedLpAmount: '2',
  baseDecimals: 6,
  quoteDecimals: 6,
  minLpOut: '1.99',
  minRatio: '0.995',
  maxRatio: '1.005',
  settlementDeadline: '2099-01-01T00:05:00Z',
};
function disclosure(byte: string, template: string) {
  return { contractId: cid(byte), templateId: packageId + ':' + template, createdEventBlob: 'disclosure' };
}
const grant = disclosure('02', POOL_TEMPLATES.access);
const command = {
  partyId: trader,
  synchronizerId: 'sync',
  grantTemplateId: grant.templateId,
  grantContractId: grant.contractId,
  configCid: cid('03'),
  disclosedContracts: [grant, disclosure('01', POOL_TEMPLATES.pool), disclosure('03', POOL_TEMPLATES.config)],
};
const preparation = {
  outcome: 'prepared',
  wallet: 'snap',
  requestId: 'deposit',
  quote,
  command,
  holdings: { baseHoldingCid: cid('04'), quoteHoldingCid: cid('05') },
  snap: { preparedTransaction, hash: 'oMmnffCOlq2519p6VjDGkqxWtDInwpPqTI7zs0fLi0E=', expiresAt },
} satisfies DepositPreparation;

beforeEach(() => {
  vi.spyOn(Date, 'now').mockReturnValue(Date.parse(expiresAt) - 1);
});
afterEach(() => vi.restoreAllMocks());

it('returns only the verified hash and budgets', async () => {
  const { hash, amounts } = await verifyPreparedDeposit(preparation, quote, trader);
  expect(Buffer.from(hash).toString('base64')).toBe(preparation.snap.hash);
  expect(amounts).toEqual([
    { instrumentId: 'BASE', amount: '2' },
    { instrumentId: 'QUOTE', amount: '2' },
  ]);
});

it.each<[string, (value: typeof preparation) => void, RegExp]>([
  ['the wrong hash', (p) => (p.snap.hash = Buffer.alloc(32).toString('base64')), /hash/],
  ['a different holding', (p) => (p.holdings.baseHoldingCid = cid('06')), /holding/],
  ['different price limits', (p) => (p.quote.minRatio = '1'), /limits/],
  ['a different token precision', (p) => (p.quote.quoteDecimals = 2), /token precision/],
  ['a different signer', (p) => (p.command.partyId = 'other'), /does not act as/],
  ['an expired signing window', () => vi.mocked(Date.now).mockReturnValue(Date.parse(expiresAt)), /signing window/],
])('rejects %s before signing', async (_label, change, message) => {
  const changed = structuredClone(preparation);
  change(changed);
  const failure = verifyPreparedDeposit(changed, changed.quote, changed.command.partyId);
  await expect(failure).rejects.toThrow(message);
  await expect(failure).rejects.not.toBeInstanceOf(ClaimMismatch);
});

it.each<[string, (deposit: Exercise, spend: Exercise) => void, RegExp, Record<string, string>?]>([
  [
    'an unreviewed allocation argument',
    (deposit) => {
      const allocation = getRecordFields(deposit.chosenValue).get('baseAllocationArgs');
      const context = getRecordFields(allocation).get('context');
      const values = getRecordFields(context).get('values')?.sum;
      if (values?.oneofKind !== 'textMap') throw new Error('Missing allocation context');
      values.textMap.entries.push({ key: 'unreviewed', value: { sum: { oneofKind: 'bool', bool: true } } });
    },
    /allocation arguments/,
  ],
  [
    'an additional input contract',
    (_deposit, spend) => (spend.contractId = cid('06')),
    /other than its input holdings/,
  ],
  [
    'a consumed contract the venue lists beside the holdings',
    (_deposit, spend) => (spend.contractId = cid('06')),
    /other than its input holdings/,
    { configCid: cid('06') },
  ],
])('rejects a rehashed transaction with %s', async (_label, change, message, venueHoldings = {}) => {
  const tx = PreparedTransaction.fromBinary(Buffer.from(preparedTransaction, 'base64'));
  const [deposit, spend] =
    tx.transaction?.nodes.flatMap(({ versionedNode }) =>
      versionedNode.oneofKind === 'v1' && versionedNode.v1.nodeType.oneofKind === 'exercise'
        ? [versionedNode.v1.nodeType.exercise]
        : [],
    ) ?? [];
  if (!deposit || !spend) throw new Error('Expected a deposit and a consuming exercise');
  change(deposit, spend);
  const bytes = Buffer.from(PreparedTransaction.toBinary(tx)).toString('base64');
  const hash = Buffer.from(await computePreparedTransactionHash(bytes)).toString('base64');
  const snap = { ...preparation.snap, hash, preparedTransaction: bytes };
  const holdings = { ...preparation.holdings, ...venueHoldings };
  await expect(verifyPreparedDeposit({ ...preparation, holdings, snap }, quote, trader)).rejects.toThrow(message);
});
