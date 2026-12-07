import { randomBytes, randomUUID } from 'node:crypto';
import type { PoolSummary, ReviewDecision } from '@canton-dex/client';
import { TopologyMismatch, verifyPreparedTopology } from '@canton-dex/shared/topology';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  apply,
  approveTrader,
  backendUrl,
  createWallet,
  expectProblem,
  requestLedger,
  partyPrefix,
  registerParty,
  signIn,
  signInAsOperator,
  signUpTrader,
  createSimulatedDocument,
  createUniqueHint,
  type Session,
} from './stack.js';

let operator: Session;
let delegatedPools: PoolSummary[];
let pool: PoolSummary;

const listPoolsByName = async ({ client }: Session) =>
  (await client.pools.listPools()).toSorted((left, right) => left.name.localeCompare(right.name));

beforeAll(async () => {
  operator = await signInAsOperator();
  delegatedPools = await listPoolsByName(operator);
  const [first] = delegatedPools;
  if (!first) throw new Error('The operator has no delegated pool: the demo bootstrap did not seed the venue');
  pool = first;
});

/** Applies and gets approved for the seeded pool under `partyHint`. */
const approveNewTrader = (partyHint = createUniqueHint()) => approveTrader(operator, pool.poolId, partyHint);

interface ActiveContract {
  contractEntry?: {
    JsActiveContract?: {
      createdEvent: { templateId: string; contractId: string; createArgument: Record<string, unknown> };
    };
  };
}

/** Reads the party's active contracts from the participant with the trader's own token. */
async function listActiveContracts(trader: Session, party: string) {
  const { offset } = await requestLedger<{ offset: number }>(trader, '/v2/state/ledger-end');
  const contracts = await requestLedger<ActiveContract[]>(trader, '/v2/state/active-contracts', {
    activeAtOffset: offset,
    eventFormat: {
      verbose: true,
      filtersByParty: {
        [party]: {
          cumulative: [{ identifierFilter: { WildcardFilter: { value: { includeCreatedEventBlob: false } } } }],
        },
      },
    },
  });
  return contracts.flatMap(({ contractEntry }) =>
    contractEntry?.JsActiveContract ? [contractEntry.JsActiveContract.createdEvent] : [],
  );
}

describe('the seeded venue', () => {
  it('shows both demo prices and distinguishes operator, Bob and new trader access', async () => {
    const profile = await operator.client.loadProfile();
    expect(profile.role).toBe('OPERATOR');
    expect(profile.partyId).toMatch(new RegExp(`^${partyPrefix}-operator::1220[0-9a-f]{64}$`));
    expect(delegatedPools).toEqual(
      ['dCBTC', 'deXAU'].map((baseSymbol) => ({
        poolId: expect.any(String) as string,
        name: `${baseSymbol}/cUSDC`,
        baseSymbol,
        quoteSymbol: 'cUSDC',
        baseDecimals: 6,
        quoteDecimals: 6,
        hasPoolAccess: true,
        spotPrice: '1',
        lpSymbol: expect.stringMatching(/^lp:/) as string,
        lpAdmin: expect.stringMatching(new RegExp(`^${partyPrefix}-dvv::`)) as string,
        // TEMPORARY(deposit flow): the reserves hold bob's seeded 100/100 deposit on top of the 1000/1000 seed.
        reserves: { baseReserve: '1100', quoteReserve: '1100', lpTokenSupply: '1100', lockedSupply: '1000' },
      })),
    );
    expect(await listPoolsByName(await signIn('bob', 'bob'))).toEqual(delegatedPools);

    const trader = await signUpTrader();
    expect(await trader.client.loadProfile()).toMatchObject({
      role: 'TRADER',
      partyId: null,
      displayName: 'End To End',
    });
    expect(await listPoolsByName(trader)).toEqual(delegatedPools.map((pool) => ({ ...pool, hasPoolAccess: false })));
    expect(await trader.client.onboarding.loadOwnOnboarding()).toBeNull();
  });

  it('answers 401 without a token and keeps each role to its own routes', async () => {
    for (const path of [
      '/v1/me',
      '/v1/pools',
      '/v1/deposit-requests',
      '/v1/onboardings/mine',
      '/v1/admin/onboardings',
      '/',
    ]) {
      const response = await fetch(`${backendUrl}${path}`);
      expect(response.status, path).toBe(401);
      expect(response.headers.get('content-type')).toBe('application/problem+json');
    }
    const trader = await signUpTrader();
    await expectProblem(() => trader.client.admin.listOnboardings(), 403);
    await expectProblem(
      () =>
        trader.client.admin.reviewOnboarding(randomUUID(), {
          decision: 'REJECTED',
          approvedPoolIds: [],
          partyHint: null,
        }),
      403,
    );
    await expectProblem(() => operator.client.onboarding.loadOwnOnboarding(), 403);
    await expectProblem(
      () =>
        operator.client.onboarding.submitApplication({
          legalName: 'Operator',
          countryCode: 'PT',
          documents: [createSimulatedDocument()],
        }),
      403,
    );
  });
});

describe('deposit requests', () => {
  it('lets an approved trader record one unsigned request and shows it to the operator', async () => {
    const { trader, id, partyHint } = await approveNewTrader();
    const requestId = randomUUID();
    const input = { poolId: pool.poolId, baseAmount: '0.000001', quoteAmount: '12.345678' };
    const record = (terms = input) => trader.client.depositRequests.recordDepositRequest(requestId, terms);
    await expectProblem(() => record(), 403);

    const wallet = await createWallet('ED25519');
    expect((await registerParty(trader, id, wallet)).status).toBe('COMPLETED');
    const partyId = `${partyHint}::${wallet.fingerprint}`;
    const contractsBefore = await listActiveContracts(trader, partyId);
    const traderPools = await trader.client.pools.listPools();
    expect(traderPools.filter(({ hasPoolAccess }) => hasPoolAccess).map(({ poolId }) => poolId)).toEqual([pool.poolId]);
    const ungranted = traderPools.find(({ poolId }) => poolId !== pool.poolId);
    if (!ungranted) throw new Error('The trader cannot see the second demo pool');
    await expectProblem(() => record({ ...input, poolId: ungranted.poolId }), 403);
    await expectProblem(() => operator.client.depositRequests.recordDepositRequest(requestId, input), 403);
    await expectProblem(() => trader.client.depositRequests.listDepositRequests(), 403);
    await expectProblem(() => record({ ...input, baseAmount: '0.0000001' }), 400);

    const [recorded, retried] = await Promise.all([record(), record()]);
    expect(recorded).toMatchObject({
      ...input,
      requestId,
      traderAccountId: (await trader.client.loadProfile()).accountId,
    });
    expect(retried).toEqual(recorded);
    await expectProblem(() => record({ ...input, baseAmount: '1' }), 409);
    const { items } = await operator.client.depositRequests.listDepositRequests();
    expect(items.filter((request) => request.requestId === requestId)).toEqual([recorded]);
    await expect(operator.client.depositRequests.listDepositRequests({ search: requestId })).resolves.toMatchObject({
      items: [recorded],
      nextCursor: null,
    });
    await expect(operator.client.depositRequests.listDepositRequests({ search: randomUUID() })).resolves.toMatchObject({
      items: [],
      nextCursor: null,
    });
    expect(await listActiveContracts(trader, partyId)).toEqual(contractsBefore);
  });
});

describe('withdrawal requests', () => {
  it('lets bob record one unsigned request for his seeded position and shows it to the operator', async () => {
    const bob = await signIn('bob', 'bob');
    const [position] = await bob.client.positions.listPositions();
    if (!position) throw new Error('The demo seeded no position for bob');
    const requestId = randomUUID();
    const input = { poolId: position.poolId, lpAmount: position.lpAvailable, toleranceBps: 50 };
    const record = (terms = input) => bob.client.withdrawalRequests.recordWithdrawalRequest(requestId, terms);
    await expectProblem(() => operator.client.withdrawalRequests.recordWithdrawalRequest(requestId, input), 403);
    await expectProblem(() => bob.client.withdrawalRequests.listWithdrawalRequests(), 403);
    await expectProblem(() => record({ ...input, toleranceBps: 5001 }), 400, 'INVALID_REQUEST');

    const [recorded, retried] = await Promise.all([record(), record()]);
    expect(recorded).toMatchObject({ ...input, requestId, status: 'UNSIGNED' });
    expect(retried).toEqual(recorded);
    await expectProblem(() => record({ ...input, toleranceBps: 100 }), 409);
    await expect(
      operator.client.withdrawalRequests.listWithdrawalRequests({ search: requestId }),
    ).resolves.toMatchObject({ items: [recorded], nextCursor: null });
    // Recording is unsigned: the position is untouched.
    expect(await bob.client.positions.listPositions()).toContainEqual(position);
  });
});

describe('applying and review', () => {
  it('validates the application exactly as the shared schema says', async () => {
    const trader = await signUpTrader();
    const valid = { legalName: 'End To End Trading', countryCode: 'PT', documents: [createSimulatedDocument()] };
    for (const invalid of [
      { ...valid, documents: [] },
      { ...valid, legalName: ' ' },
      { ...valid, countryCode: 'pt' },
      { ...valid, documents: [createSimulatedDocument({ sizeBytes: 10_485_761 })] },
      { ...valid, documents: [{ ...createSimulatedDocument(), simulated: 'true' }] },
      { ...valid, unknown: true },
    ]) {
      await expectProblem(() => trader.client.onboarding.submitApplication(invalid as never), 400, 'INVALID_REQUEST');
    }
    expect(await trader.client.onboarding.loadOwnOnboarding()).toBeNull();
    const applied = await trader.client.onboarding.submitApplication(valid);
    expect(applied).toMatchObject({
      status: 'AWAITING_REVIEW_AND_PARTY',
      application: valid,
      review: null,
      party: null,
    });
    expect(await trader.client.onboarding.loadOnboarding(applied.id)).toEqual(applied);
    await expectProblem(() => trader.client.onboarding.submitApplication(valid), 409);
    const other = await signUpTrader();
    await expectProblem(() => other.client.onboarding.loadOnboarding(applied.id), 404);
    expect((await operator.client.admin.listOnboardings()).map(({ id }) => id)).toContain(applied.id);
  });

  it('approves only pools the venue delegated to the operator, and saves one review', async () => {
    const trader = await signUpTrader();
    const { id } = await apply(trader);
    const approval: ReviewDecision = {
      decision: 'APPROVED',
      approvedPoolIds: [pool.poolId],
      partyHint: createUniqueHint(),
    };
    await expectProblem(
      () => operator.client.admin.reviewOnboarding(id, { ...approval, approvedPoolIds: ['00deadbeef'] }),
      400,
      'UNKNOWN_ONBOARDING_POOL',
    );
    await expectProblem(
      () => operator.client.admin.reviewOnboarding(id, { ...approval, approvedPoolIds: [] }),
      400,
      'INVALID_REQUEST',
    );
    await expectProblem(
      () => operator.client.admin.reviewOnboarding(id, { ...approval, partyHint: 'Not A Hint' }),
      400,
      'INVALID_REQUEST',
    );
    await expectProblem(() => operator.client.admin.reviewOnboarding(randomUUID(), approval), 404);

    const approved = await operator.client.admin.reviewOnboarding(id, approval);
    expect(approved.review).toMatchObject({ ...approval, reviewedBy: (await operator.client.loadProfile()).accountId });
    expect(await operator.client.admin.reviewOnboarding(id, approval)).toEqual(approved);
    await expectProblem(
      () => operator.client.admin.reviewOnboarding(id, { decision: 'REJECTED', approvedPoolIds: [], partyHint: null }),
      409,
    );
  });

  it('keeps a rejected trader out of party registration', async () => {
    const trader = await signUpTrader();
    const { id } = await apply(trader);
    const rejected = await operator.client.admin.reviewOnboarding(id, {
      decision: 'REJECTED',
      approvedPoolIds: [],
      partyHint: null,
    });
    expect(rejected.status).toBe('REJECTED');
    const wallet = await createWallet('SECP256K1');
    await expectProblem(() => trader.client.onboarding.prepareParty(id, { publicKey: wallet.publicKey }), 409);
    expect((await trader.client.onboarding.loadOwnOnboarding())?.party).toBeNull();
  });
});

describe('party registration on Canton', () => {
  it.each(['SECP256K1', 'ED25519'] as const)(
    'registers an external party for a %s wallet key and grants it pool access on the ledger',
    async (algorithm) => {
      const { trader, id, partyHint } = await approveNewTrader();
      const wallet = await createWallet(algorithm);
      const completed = await registerParty(trader, id, wallet);

      const partyId = `${partyHint}::${wallet.fingerprint}`;
      expect(completed.status).toBe('COMPLETED');
      expect(completed.party).toMatchObject({
        partyId,
        publicKey: wallet.publicKey,
        publicKeyFingerprint: wallet.fingerprint,
        status: 'CONFIRMED',
      });
      expect(completed.ledgerSteps).toEqual([
        {
          poolId: pool.poolId,
          contractId: expect.stringMatching(/^00[0-9a-f]+$/) as string,
          commandId: expect.stringMatching(/^[0-9a-f-]{36}$/) as string,
          updateId: expect.any(String) as string,
          issuer: expect.stringMatching(new RegExp(`^${partyPrefix}-dvv::`)) as string,
        },
      ]);
      expect((await trader.client.loadProfile()).partyId).toBe(partyId);
      expect(await listPoolsByName(trader)).toEqual(
        delegatedPools.map((entry) => ({ ...entry, hasPoolAccess: entry.poolId === pool.poolId })),
      );

      // On the participant itself: the trader's user may act as exactly this party, and the party sees its grant.
      const { rights } = await requestLedger<{ rights: { kind: Record<string, { value: { party?: string } }> }[] }>(
        trader,
        `/v2/users/${trader.subject}/rights`,
      );
      expect(rights).toEqual([{ kind: { CanActAs: { value: { party: partyId } } } }]);
      const grants = (await listActiveContracts(trader, partyId)).filter(({ templateId }) =>
        templateId.endsWith(':Pool:PoolAccess'),
      );
      expect(grants.map(({ contractId }) => contractId)).toEqual(
        completed.ledgerSteps.map(({ contractId }) => contractId),
      );
      expect(grants[0]?.createArgument).toMatchObject({ trader: partyId, poolCid: pool.poolId });

      // Nothing changes on later reads or on a retry, and the account cannot apply again.
      expect(await trader.client.onboarding.loadOwnOnboarding()).toEqual(completed);
      expect(
        await trader.client.onboarding.submitParty(id, { preparationId: completed.party?.preparationId ?? '' }),
      ).toEqual(completed);
      await expectProblem(() => apply(trader), 409);
      const listed = (await operator.client.admin.listOnboardings()).find((onboarding) => onboarding.id === id);
      expect(listed).toEqual(completed);
    },
  );

  it('returns the same preparation for the same key and refuses another key', async () => {
    const { trader, id, partyHint } = await approveNewTrader();
    const wallet = await createWallet('SECP256K1');
    const first = await trader.client.onboarding.prepareParty(id, { publicKey: wallet.publicKey });
    expect(first.party).toMatchObject({ partyId: `${partyHint}::${wallet.fingerprint}`, status: 'PREPARED' });
    expect(Date.parse(first.party?.expiresAt ?? '')).toBeGreaterThan(Date.now());
    expect(await trader.client.onboarding.prepareParty(id, { publicKey: wallet.publicKey })).toEqual(first);
    const otherWallet = await createWallet('SECP256K1');
    await expectProblem(() => trader.client.onboarding.prepareParty(id, { publicKey: otherWallet.publicKey }), 409);
    await expectProblem(() => trader.client.onboarding.prepareParty(id, { publicKey: 'AAAA' }), 409);
  });

  it('rejects a key Canton cannot use before asking the participant', async () => {
    const { trader, id } = await approveNewTrader();
    for (const publicKey of ['AAAA', randomBytes(44).toString('base64')]) {
      await expectProblem(() => trader.client.onboarding.prepareParty(id, { publicKey }), 400, 'INVALID_PARTY_KEY');
    }
    expect((await trader.client.onboarding.loadOwnOnboarding())?.party).toBeNull();
  });

  it('hands the wallet a topology that fails verification for any other key, name or host', async () => {
    const { trader, id } = await approveNewTrader();
    const wallet = await createWallet('SECP256K1');
    const { party } = await trader.client.onboarding.prepareParty(id, { publicKey: wallet.publicKey });
    if (!party) throw new Error('The backend returned no preparation');
    await expect(verifyPreparedTopology(party, 'SECP256K1')).resolves.toBeUndefined();
    const stranger = await createWallet('SECP256K1');
    for (const expected of [
      { publicKey: stranger.publicKey },
      { partyId: `dex_other::${wallet.fingerprint}` },
      { participantId: 'participant::1220' },
    ]) {
      await expect(verifyPreparedTopology({ ...party, ...expected }, 'SECP256K1')).rejects.toBeInstanceOf(
        TopologyMismatch,
      );
    }
    await expect(
      verifyPreparedTopology({ ...party, multiHash: randomBytes(34).toString('base64') }, 'SECP256K1'),
    ).rejects.toThrow();
  });

  it('refuses a wrong signature and still accepts the right one for the same preparation', async () => {
    const { trader, id } = await approveNewTrader();
    const wallet = await createWallet('SECP256K1');
    const { party } = await trader.client.onboarding.prepareParty(id, { publicKey: wallet.publicKey });
    if (!party) throw new Error('The backend returned no preparation');
    const stranger = await createWallet('SECP256K1');
    for (const signature of [stranger.sign(party.multiHash), wallet.sign(randomBytes(34).toString('base64')), 'AAAA']) {
      await expectProblem(
        () => trader.client.onboarding.submitParty(id, { preparationId: party.preparationId, signature }),
        400,
        'INVALID_PREPARATION_SIGNATURE',
      );
    }
    await expectProblem(
      () =>
        trader.client.onboarding.submitParty(id, {
          preparationId: randomUUID(),
          signature: wallet.sign(party.multiHash),
        }),
      409,
    );
    await expectProblem(
      () => trader.client.onboarding.submitParty(id, { preparationId: party.preparationId }),
      400,
      'INVALID_REQUEST',
    );
    expect((await trader.client.onboarding.loadOwnOnboarding())?.party?.status).toBe('PREPARED');

    const completed = await trader.client.onboarding.submitParty(id, {
      preparationId: party.preparationId,
      signature: wallet.sign(party.multiHash),
    });
    expect(completed.status).toBe('COMPLETED');
  });

  it('refuses to prepare a party that already exists on the synchronizer', async () => {
    const first = await approveNewTrader();
    const wallet = await createWallet('SECP256K1');
    expect((await registerParty(first.trader, first.id, wallet)).status).toBe('COMPLETED');

    // A second account approved under the same name, using the same wallet key, would get the same party ID.
    const second = await approveNewTrader(first.partyHint);
    await expectProblem(
      () => second.trader.client.onboarding.prepareParty(second.id, { publicKey: wallet.publicKey }),
      409,
      'PARTY_ALREADY_EXISTS',
    );
    expect((await second.trader.client.onboarding.loadOwnOnboarding())?.party).toBeNull();

    // With its own key the same name is a different party, and registers.
    const completed = await registerParty(second.trader, second.id, await createWallet('SECP256K1'));
    expect(completed.status).toBe('COMPLETED');
    expect(completed.party?.partyId).not.toBe(`${first.partyHint}::${wallet.fingerprint}`);
  });

  it('keeps another trader away from a registration in progress', async () => {
    const { trader, id } = await approveNewTrader();
    const wallet = await createWallet('SECP256K1');
    const { party } = await trader.client.onboarding.prepareParty(id, { publicKey: wallet.publicKey });
    if (!party) throw new Error('The backend returned no preparation');
    const intruder = await signUpTrader();
    const submission = { preparationId: party.preparationId, signature: wallet.sign(party.multiHash) };
    await expectProblem(() => intruder.client.onboarding.prepareParty(id, { publicKey: wallet.publicKey }), 404);
    await expectProblem(() => intruder.client.onboarding.submitParty(id, submission), 404);
    await expectProblem(() => intruder.client.onboarding.loadOnboarding(id), 404);
    expect((await intruder.client.loadProfile()).partyId).toBeNull();
  });
});
