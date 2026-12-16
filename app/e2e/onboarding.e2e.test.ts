import { randomBytes, randomUUID } from 'node:crypto';
import type { PoolSummary, ReviewDecision } from '@canton-dex/client';
import { decimalToUnits } from '@canton-dex/shared';
import { TopologyMismatch, verifyPreparedTopology } from '@canton-dex/shared/topology';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  allocateCip103Party,
  answerPartyChallenge,
  confirmPartyChallengeOncePinged,
  linkCip103Trader,
} from './cip103-wallet.js';
import {
  apply,
  approveTrader,
  backendUrl,
  createWallet,
  expectProblem,
  listActiveContracts,
  listDemoPools,
  loadSeededVenue,
  requestLedger,
  partyPrefix,
  registerParty,
  signIn,
  signUpTrader,
  createSimulatedDocument,
  createUniqueHint,
  type Session,
} from './stack.js';

let operator: Session;
let delegatedPools: PoolSummary[];
let pool: PoolSummary;

beforeAll(async () => {
  ({ operator, delegatedPools, pool } = await loadSeededVenue());
});

/** Applies and gets approved for the seeded pool under `partyHint`. */
const approveNewTrader = (partyHint = createUniqueHint()) => approveTrader(operator, pool.poolId, partyHint);

describe.concurrent('the seeded venue', () => {
  it('shows both demo prices and distinguishes operator, Bob and new trader access', async () => {
    const profile = await operator.client.loadProfile();
    expect(profile.role).toBe('OPERATOR');
    expect(profile.partyId).toMatch(new RegExp(`^${partyPrefix}-operator::1220[0-9a-f]{64}$`));
    const demoPools = [
      {
        baseSymbol: 'dCBTC',
        spotPrice: '100000',
        reserves: { lockedSupply: '3162.2776601683' },
      },
      {
        baseSymbol: 'deXAU',
        spotPrice: '4000',
        reserves: {
          baseReserve: '250.025',
          quoteReserve: '1000100',
          lpTokenSupply: '15812.9694396718',
          lockedSupply: '15811.3883008418',
        },
      },
    ];
    expect(delegatedPools).toMatchObject(
      demoPools.map(({ baseSymbol, spotPrice, reserves }) => ({
        poolId: expect.any(String) as string,
        name: `${baseSymbol}/cUSDC`,
        baseSymbol,
        quoteSymbol: 'cUSDC',
        baseDecimals: 6,
        quoteDecimals: 6,
        hasPoolAccess: true,
        spotPrice,
        lpSymbol: expect.stringMatching(/^lp:/) as string,
        lpAdmin: expect.stringMatching(new RegExp(`^${partyPrefix}-dvv::`)) as string,
        reserves,
      })),
    );
    // A long-lived stack can hold more than the seed in the dCBTC demo pool, so expect at least the seed.
    const btcReserves = delegatedPools.find(({ baseSymbol }) => baseSymbol === 'dCBTC')?.reserves;
    if (!btcReserves) throw new Error('The seeded dCBTC pool has no reserves');
    expect(decimalToUnits(btcReserves.baseReserve)).toBeGreaterThanOrEqual(decimalToUnits('10.001'));
    expect(decimalToUnits(btcReserves.quoteReserve)).toBeGreaterThanOrEqual(decimalToUnits('1000100'));
    expect(decimalToUnits(btcReserves.lpTokenSupply)).toBeGreaterThanOrEqual(decimalToUnits('3162.5938879343'));
    expect(await listDemoPools(await signIn('bob', 'bob'))).toEqual(delegatedPools);

    const trader = await signUpTrader();
    expect(await trader.client.loadProfile()).toMatchObject({
      role: 'TRADER',
      partyId: null,
      displayName: 'End To End',
    });
    expect(await listDemoPools(trader)).toEqual(delegatedPools.map((pool) => ({ ...pool, hasPoolAccess: false })));
    expect(await trader.client.onboarding.loadOwnOnboarding()).toBeNull();
  });

  it('answers 401 without a token and keeps each role to its own routes', async () => {
    const paths = [
      '/v1/me',
      '/v1/pools',
      '/v1/onboardings/mine',
      '/v1/admin/onboardings',
      '/v1/deposit-requests',
      '/v1/withdrawal-requests',
      '/',
    ];
    const responses = await Promise.all(paths.map((path) => fetch(`${backendUrl}${path}`)));
    expect(responses.map(({ status, headers }) => [status, headers.get('content-type')])).toEqual(
      paths.map(() => [401, 'application/problem+json']),
    );
    const trader = await signUpTrader();
    await expectProblem(() => trader.client.admin.listOnboardings(), 403);
    await expectProblem(() => trader.client.depositRequests.listDepositRequests(), 403);
    await expectProblem(() => trader.client.withdrawalRequests.listWithdrawalRequests(), 403);
    await expectProblem(() => trader.client.admin.pausePool(pool.poolId), 403);
    await expectProblem(() => trader.client.admin.resumePool(pool.poolId), 403);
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

describe.concurrent('applying and review', () => {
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

describe.concurrent('party registration on Canton', () => {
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
      expect(await listDemoPools(trader)).toEqual(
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

describe.concurrent('party linking with a CIP-0103 wallet', () => {
  it('links the party a CIP-0103 wallet creates only once its Ping answers the challenge, and grants the pool', async () => {
    const { trader, id } = await approveNewTrader();
    const partyId = await allocateCip103Party(trader);
    const challenge = await trader.client.onboarding.challengeParty(id, { partyId });
    expect(challenge).toMatchObject({ partyId, operator: (await operator.client.loadProfile()).partyId });

    await expectProblem(
      () => trader.client.onboarding.confirmPartyChallenge(id, { preparationId: challenge.preparationId }),
      409,
      'PARTY_PROOF_PENDING',
    );
    await answerPartyChallenge(trader, partyId, challenge);

    await expect(confirmPartyChallengeOncePinged(trader, id, challenge)).resolves.toMatchObject({
      verifiedPartyId: partyId,
    });
    expect(await trader.client.loadProfile()).toMatchObject({ partyId });
    expect(await trader.client.pools.listPools()).toContainEqual(
      expect.objectContaining({ poolId: pool.poolId, hasPoolAccess: true }),
    );
  });

  it('links no party the trader cannot act as, and discards the challenge on request', async () => {
    const owner = await linkCip103Trader(operator, pool.poolId);
    const { trader, id } = await approveNewTrader();
    await trader.client.onboarding.ensureWalletUser();
    const challenge = await trader.client.onboarding.challengeParty(id, { partyId: owner.partyId });

    await expect(answerPartyChallenge(trader, owner.partyId, challenge)).rejects.toThrow(/HTTP 403/);
    await expectProblem(
      () => trader.client.onboarding.confirmPartyChallenge(id, { preparationId: challenge.preparationId }),
      409,
      'PARTY_PROOF_PENDING',
    );
    const discarded = await trader.client.onboarding.discardPartyChallenge(id, {
      preparationId: challenge.preparationId,
    });

    expect(discarded).toMatchObject({ pendingPartyChallenge: null, verifiedPartyId: null });
    expect((await trader.client.loadProfile()).partyId).toBeNull();
  });
});
