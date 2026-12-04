import type { FaucetPreparation } from '@canton-dex/shared';
import { ClaimMismatch, computePreparedTransactionHash, verifyPreparedClaim } from '@canton-dex/shared/prepared-claim';
import { PreparedTransaction, type Exercise, type Value } from '@canton-network/core-ledger-proto';
import { describe, expect, it } from 'vitest';
import { claimant, preparedClaim } from '../../prepared-claim-fixture.js';

type Decoded = Required<Pick<PreparedTransaction, 'transaction' | 'metadata'>>;

function getExercises({ transaction }: Decoded): Exercise[] {
  return transaction.nodes.flatMap(({ versionedNode }) =>
    versionedNode.oneofKind === 'v1' && versionedNode.v1.nodeType.oneofKind === 'exercise'
      ? [versionedNode.v1.nodeType.exercise]
      : [],
  );
}

function claimOf(decoded: Decoded): Exercise {
  const claim = getExercises(decoded).find(({ choiceId }) => choiceId === 'TestTokenGrant_Claim');
  if (!claim) throw new Error('The fixture holds no claim');
  return claim;
}

/** A field of the grant's create argument. */
function getGrantField(decoded: Decoded, label: string): Value {
  const { contractId } = claimOf(decoded);
  const grant = decoded.metadata.inputContracts.flatMap(({ contract }) =>
    contract.oneofKind === 'v1' && contract.v1.contractId === contractId ? [contract.v1] : [],
  )[0];
  const fields = grant?.argument?.sum.oneofKind === 'record' ? grant.argument.sum.record.fields : [];
  const field = fields.find((candidate) => candidate.label === label)?.value;
  if (!field) throw new Error(`The fixture's grant has no ${label}`);
  return field;
}

/** Changes the prepared transaction and describes it with its own new hash, as a dishonest venue would. */
async function forgeClaim(change: (decoded: Decoded) => void, rehash = true): Promise<FaucetPreparation> {
  const decoded = PreparedTransaction.fromBinary(Buffer.from(preparedClaim.preparedTransaction, 'base64'));
  if (!decoded.transaction || !decoded.metadata) throw new Error('The fixture is incomplete');
  change(decoded as Decoded);
  const preparedTransaction = Buffer.from(PreparedTransaction.toBinary(decoded)).toString('base64');
  const hash = rehash
    ? Buffer.from(await computePreparedTransactionHash(preparedTransaction)).toString('base64')
    : preparedClaim.hash;
  return { ...preparedClaim, preparedTransaction, hash };
}

async function expectMismatch(preparation: FaucetPreparation, party: string, reason: string) {
  const failure = await verifyPreparedClaim(preparation, party).then(
    () => undefined,
    (error: unknown) => error,
  );
  expect(failure).toBeInstanceOf(ClaimMismatch);
  expect((failure as ClaimMismatch).message).toContain(reason);
}

describe('a prepared faucet claim', () => {
  it('passes as the claim the participant prepared, with the amounts read from its grant', async () => {
    const { hash, amounts } = await verifyPreparedClaim(preparedClaim, claimant);
    expect(Buffer.from(hash).toString('base64')).toBe(preparedClaim.hash);
    expect(amounts).toEqual(preparedClaim.amounts);
  });

  it('keeps its hash when it is encoded again unchanged', async () => {
    expect(await forgeClaim(() => {})).toEqual(preparedClaim);
  });

  const [base, quote] = preparedClaim.amounts as [FaucetPreparation['amounts'][0], FaucetPreparation['amounts'][0]];
  it.each<[string, Partial<FaucetPreparation>, string]>([
    ['another hash', { hash: Buffer.alloc(32, 7).toString('base64') }, 'not the hash'],
    ['a hash of another length', { hash: Buffer.alloc(31, 7).toString('base64') }, 'not the hash'],
    ['another grant ID', { grantId: 'another-grant' }, 'not the one requested'],
    ['another amount', { amounts: [base, { ...quote, amount: '2.6' }] }, 'other amounts'],
    ['another instrument', { amounts: [base, { ...quote, instrumentId: 'OTHER' }] }, 'other amounts'],
    ['fewer amounts', { amounts: [base] }, 'other amounts'],
    ['the amounts in another order', { amounts: [quote, base] }, 'other amounts'],
  ])('fails when the venue describes it with %s', async (_case, described, reason) => {
    await expectMismatch({ ...preparedClaim, ...described }, claimant, reason);
  });

  it('fails for a party other than its recipient', async () => {
    await expectMismatch(preparedClaim, 'stranger::1220ab', 'does not act as this party alone');
  });

  it.each<[string, (decoded: Decoded) => void, string]>([
    [
      'exercises another choice',
      (decoded) => (claimOf(decoded).choiceId = 'TestTokenGrant_Withdraw'),
      'does not claim a test-token grant',
    ],
    [
      'exercises a template of another name',
      (decoded) => {
        const { templateId } = claimOf(decoded);
        if (templateId) templateId.entityName = 'Allocation';
      },
      'does not claim a test-token grant',
    ],
    [
      'acts as a second party',
      ({ metadata }) => metadata.submitterInfo?.actAs.push('other::1220'),
      'does not act as this party alone',
    ],
    [
      'does not consume its grant',
      (decoded) => (claimOf(decoded).consuming = false),
      'does not claim a test-token grant',
    ],
    [
      'consumes a contract it did not create',
      (decoded) => {
        const offer = getExercises(decoded).find(({ choiceId }) => choiceId === 'TokenRules_OfferMint');
        if (!offer) throw new Error('The fixture offers no mint');
        offer.consuming = true;
      },
      'consumes a contract other than its grant',
    ],
    [
      'claims a grant issued to another party',
      (decoded) => (getGrantField(decoded, 'recipient').sum = { oneofKind: 'party', party: 'other::1220' }),
      'issued to another party',
    ],
    [
      'claims a grant with another ID',
      (decoded) => (getGrantField(decoded, 'grantId').sum = { oneofKind: 'text', text: 'another-grant' }),
      'not the one requested',
    ],
    [
      'claims a grant that is not among its input contracts',
      ({ metadata }) => (metadata.inputContracts.length = 0),
      'not a test-token grant',
    ],
  ])('fails for a transaction that %s, even with its own hash', async (_case, change, reason) => {
    await expectMismatch(await forgeClaim(change), claimant, reason);
  });

  it('fails for a transaction with a second root', async () => {
    // The participant's hash covers each node once, so this transaction has no hash of its own.
    const twoRoots = await forgeClaim(({ transaction }) => transaction.roots.push('1'), false);
    await expectMismatch(twoRoots, claimant, 'not a single claim');
  });

  it('fails on bytes that are not a prepared transaction', async () => {
    await expect(verifyPreparedClaim({ ...preparedClaim, preparedTransaction: 'AAAA' }, claimant)).rejects.toThrow();
  });
});
