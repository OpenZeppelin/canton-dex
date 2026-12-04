import { randomBytes } from 'node:crypto';
import type { Onboarding } from '@canton-dex/shared';
import { sql } from 'kysely';
import { describe, expect, it, vi } from 'vitest';
import * as ledgerApi from '../../../src/canton/ledger.js';
import type { Ledger, Transaction } from '../../../src/canton/ledger.js';
import { onboardingLedger } from '../../../src/onboarding/onboarding-ledger.js';
import * as packageManifest from '../../../src/venue/packages.js';
import * as catalogue from '../../../src/venue/pools.js';
import { findOrCreateAccount } from '../../../src/iam/store.js';
import { HttpError } from '../../../src/platform/errors.js';
import { APPROVE, createGrantFor, hasDatabase, NOT_DELEGATED, toSubject, useOnboardingApp } from './harness.js';
import { venueTemplates } from '../../venue-fixture.js';

type ProviderRequest = Parameters<Ledger['provider']['request']>[0];

describe.skipIf(!hasDatabase)('pool access issuance', () => {
  const t = useOnboardingApp();
  const { issuer, loadOperatorPools, parties, ledger, request, review, approveSigner } = t;

  /**
   * Routes issuance through the real ledger adapter, backed by a fake participant. The participant
   * answers history reads from `history`, and its submit response lacks the second pool's grant.
   */
  function mockParticipant(partyId: string, pools: string[]) {
    let allocated = false;
    parties.isRegistered.mockImplementation(() => Promise.resolve(allocated));
    parties.allocate.mockImplementationOnce(() => {
      allocated = true;
      return Promise.resolve();
    });
    ledger.issue.mockImplementation((...args) => onboardingLedger.issue(...args));
    ledger.recover.mockImplementation((...args) => onboardingLedger.recover(...args));
    const { operatorLedger } = catalogue;
    vi.spyOn(ledgerApi, 'listServiceUserRights').mockResolvedValue([
      { kind: { CanActAs: { value: { party: 'operator' } } } },
      { kind: { CanReadAs: { value: { party: 'dvv' } } } },
    ]);
    vi.spyOn(packageManifest, 'loadPackages').mockResolvedValue(venueTemplates);
    vi.spyOn(operatorLedger, 'loadPrimaryParty').mockResolvedValue('operator');
    vi.spyOn(operatorLedger, 'loadLedgerEnd').mockResolvedValueOnce(104).mockResolvedValue(105);
    vi.spyOn(catalogue, 'listDelegatedPools').mockResolvedValue(
      pools.map((poolId) => ({
        pool: {},
        factories: undefined,
        poolId,
        dvv: 'dvv',
        delegationCid: 'delegation',
        configCid: poolId + '-config',
      })),
    );
    const participant = {
      prunedOffset: 100,
      history: [{ lowestPageOffsetExclusive: 100, highestPageOffsetInclusive: 104, updates: [] }] as object[],
    };
    vi.spyOn(operatorLedger.provider, 'request').mockImplementation(({ params }: ProviderRequest) => {
      if (params.resource === '/v2/state/latest-pruned-offsets')
        return Promise.resolve({ participantPrunedUpToInclusive: participant.prunedOffset });
      expect(params.resource).toBe('/v2/updates/get-updates-page');
      return Promise.resolve(participant.history.shift());
    });
    const exercises = pools.map((poolId) => ({
      ExercisedEvent: {
        templateId: venueTemplates.delegation.id,
        contractId: 'delegation',
        choice: 'VenueDelegation_GrantPoolAccess',
        choiceArgument: { trader: partyId, configCid: poolId + '-config' },
        actingParties: ['operator'],
        exerciseResult: poolId + '-cid',
      },
    }));
    const createGrant = (poolId: string, changes: object = {}) => ({
      templateId: venueTemplates.access.id,
      contractId: poolId + '-cid',
      signatories: ['dvv'],
      observers: [partyId],
      createArgument: { dvv: 'dvv', trader: partyId, poolCid: poolId },
      ...changes,
    });
    const firstGrant = createGrant('first-pool');
    const grants = [firstGrant, createGrant('second-pool')];
    const ledgerSubmit = vi.spyOn(operatorLedger, 'submit').mockImplementation((_actAs, _readAs, _commands, opts) =>
      Promise.resolve({
        commandId: opts?.commandId,
        updateId: 'issuance-update',
        events: [{ CreatedEvent: firstGrant }],
      } as unknown as Transaction),
    );
    /** A history page with the transaction of `commandId`, which created these contracts. */
    const createTransactionPage = (commandId: string, created: object[]) => ({
      lowestPageOffsetExclusive: 104,
      highestPageOffsetInclusive: 105,
      updates: [
        {
          update: {
            Transaction: {
              value: {
                commandId,
                offset: 105,
                updateId: 'issuance-update',
                events: [...created.map((CreatedEvent) => ({ CreatedEvent })), ...exercises],
              },
            },
          },
        },
      ],
    });
    return { participant, createGrant, firstGrant, grants, ledgerSubmit, createTransactionPage };
  }

  it.each([
    ['no party', {}],
    ['a null party', { partyId: null }],
    ['a numeric party', { partyId: 42 }],
    ['a blank party', { partyId: ' ' }],
  ])('refuses to store a submitted topology with %s', async (_case, topology) => {
    const { id, prepare } = await approveSigner(toSubject('topology-trader', _case));
    expect((await prepare()).statusCode).toBe(200);
    await expect(
      t.db
        .updateTable('onboardings')
        .set({ topology: JSON.stringify(topology), party_signature: 'signed', party_status: 'SUBMITTING' })
        .where('id', '=', id)
        .execute(),
    ).rejects.toMatchObject({ code: '23514' });
  });

  it('recovers the signed party and all grants from one operator command', async () => {
    const trader = 'signing-trader';
    const pools = ['first-pool', 'second-pool'];
    const { id, partyId, loadOwnOnboarding, prepare, submit, retry } = await approveSigner(trader, pools);
    const prepared = await prepare();
    expect(prepared.statusCode).toBe(200);
    let preparationId = prepared.json<Onboarding>().party?.preparationId;
    expect(preparationId).toBeTypeOf('string');
    await sql`UPDATE onboardings SET preparation_expires_at = now() WHERE id = ${id}`.execute(t.db);
    expect((await submit(preparationId)).statusCode).toBe(409);
    const renewed = (await prepare()).json<Onboarding>().party?.preparationId;
    expect(renewed).not.toBe(preparationId);
    expect((await submit(preparationId)).statusCode).toBe(409);
    preparationId = renewed;
    expect((await submit(preparationId, 'other-trader')).statusCode).toBe(404);
    expect((await submit(preparationId, trader, randomBytes(34))).statusCode).toBe(400);
    expect(parties.allocate).not.toHaveBeenCalled();
    expect(ledger.issue).not.toHaveBeenCalled();

    const { participant, firstGrant, grants, ledgerSubmit, createTransactionPage } = mockParticipant(partyId, pools);
    // The submit response lacks one grant. Its outcome must be recovered from the ledger.
    expect((await submit(preparationId)).json<Onboarding>()).toMatchObject({
      status: 'LEDGER_UNRESOLVED',
      ledgerSteps: [],
    });
    const commandId = ledger.issue.mock.calls[0]?.[0].commandId;
    if (!commandId) throw new Error('Expected an issuance command');
    participant.prunedOffset = 104;
    participant.history.push(
      { lowestPageOffsetExclusive: 104, highestPageOffsetInclusive: 105, updates: [] },
      { lowestPageOffsetExclusive: 104, highestPageOffsetInclusive: 104, updates: [] },
    );
    vi.mocked(catalogue.listDelegatedPools).mockResolvedValue([]);
    await expect(
      onboardingLedger.issue({
        commandId: 'older-command',
        beginOffset: 100,
        operator: 'operator',
        trader: partyId,
        poolIds: pools,
      }),
    ).rejects.toMatchObject({
      code: 'ISSUANCE_HISTORY_UNAVAILABLE',
    });
    // An orphaned ledger response must resume the same command after a process restart.
    await t.restart();
    expect((await loadOwnOnboarding()).json<Onboarding>().status).toBe('LEDGER_UNRESOLVED');
    // A committed transaction with the same command prevents even an explicit resubmission, although it lacks a grant.
    participant.history.push(createTransactionPage(commandId, [firstGrant]));
    expect((await retry(preparationId)).json<Onboarding>()).toMatchObject({
      status: 'LEDGER_UNRESOLVED',
      ledgerSteps: [],
    });
    expect(ledgerSubmit).toHaveBeenCalledOnce();
    participant.history.push(createTransactionPage(commandId, grants));
    const completed = (await loadOwnOnboarding()).json<Onboarding>();
    expect(completed.status).toBe('COMPLETED');
    expect(completed.party).toMatchObject({ partyId, status: 'CONFIRMED' });
    expect(completed.ledgerSteps).toEqual(
      pools.map((poolId) => ({
        poolId,
        issuer: 'dvv',
        contractId: poolId + '-cid',
        updateId: 'issuance-update',
        commandId,
      })),
    );
    expect((await request(trader, 'GET', '/v1/me')).json()).toMatchObject({ partyId });
    expect(ledger.issue.mock.calls.map(([issuance]) => issuance.commandId)).toEqual([commandId, commandId]);
    const issued = { commandId, operator: 'operator', trader: partyId, poolIds: pools };
    expect(ledger.issue.mock.calls[0]?.[0]).toEqual({ ...issued, beginOffset: 100 });
    expect(ledger.recover.mock.calls).toContainEqual([{ ...issued, beginOffset: 104 }]);
    expect(ledgerSubmit).toHaveBeenCalledExactlyOnceWith(
      ['operator'],
      ['dvv'],
      pools.map((poolId) => ({
        ExerciseCommand: {
          templateId: venueTemplates.delegation.id,
          contractId: 'delegation',
          choice: 'VenueDelegation_GrantPoolAccess',
          choiceArgument: { configCid: poolId + '-config', trader: partyId },
        },
      })),
      { commandId, deduplicationOffset: 104 },
    );
    expect(parties.allocate).toHaveBeenCalledOnce();
  });

  type Participant = ReturnType<typeof mockParticipant>;

  it.each<[string, (participant: Participant) => object[]]>([
    [
      'a grant of another package',
      ({ firstGrant, createGrant }) => [
        firstGrant,
        createGrant('second-pool', { templateId: 'old-package:Pool:PoolAccess' }),
      ],
    ],
    [
      'a grant signed by the operator',
      ({ firstGrant, createGrant }) => [firstGrant, createGrant('second-pool', { signatories: ['operator'] })],
    ],
    [
      'a grant observed by another party',
      ({ firstGrant, createGrant }) => [firstGrant, createGrant('second-pool', { observers: ['unrelated'] })],
    ],
    ['the same grant twice', ({ firstGrant }) => [firstGrant, firstGrant]],
    ['a grant for an unapproved pool', ({ grants, createGrant }) => [...grants, createGrant('unapproved-pool')]],
  ])('leaves the issuance unresolved when the committed transaction has %s', async (_case, createInvalid) => {
    const pools = ['first-pool', 'second-pool'];
    const { partyId, loadOwnOnboarding, prepare, submit } = await approveSigner(
      toSubject('invalid-grants', _case),
      pools,
    );
    const preparationId = (await prepare()).json<Onboarding>().party?.preparationId;
    const fake = mockParticipant(partyId, pools);
    expect((await submit(preparationId)).json<Onboarding>().status).toBe('LEDGER_UNRESOLVED');
    const commandId = ledger.issue.mock.calls[0]?.[0].commandId;
    if (!commandId) throw new Error('Expected an issuance command');
    fake.participant.history.push(fake.createTransactionPage(commandId, createInvalid(fake)));
    expect((await loadOwnOnboarding()).json<Onboarding>()).toMatchObject({
      status: 'LEDGER_UNRESOLVED',
      ledgerSteps: [],
    });
    // The read reached the committed transaction, and nothing was submitted again.
    expect(fake.participant.history).toEqual([]);
    expect(fake.ledgerSubmit).toHaveBeenCalledOnce();
  });

  it('requires the new operator to review a transferred pool and keeps the proven trader party', async () => {
    const { id, loadOwnOnboarding, partyId, prepare, submit } = await approveSigner('handover-trader');
    const preparationId = (await prepare()).json<Onboarding>().party?.preparationId;
    parties.isRegistered.mockResolvedValue(true);
    vi.spyOn(packageManifest, 'loadPackages').mockResolvedValue(venueTemplates);
    vi.spyOn(catalogue.operatorLedger, 'loadLedgerEnd').mockResolvedValue(100);
    vi.spyOn(catalogue.operatorLedger, 'loadPrimaryParty').mockResolvedValue('operator');
    vi.spyOn(catalogue, 'listDelegatedPools').mockResolvedValue(null);
    const ledgerSubmit = vi.spyOn(catalogue.operatorLedger, 'submit');
    ledger.issue.mockImplementationOnce((...args) => onboardingLedger.issue(...args));
    expect((await submit(preparationId)).json<Onboarding>()).toMatchObject({
      status: 'AWAITING_REVIEW',
      review: null,
      party: { partyId, status: 'CONFIRMED' },
      ledgerSteps: [],
    });
    const successor = await findOrCreateAccount(t.db, issuer, 'successor', 'Successor');
    await t.db
      .updateTable('accounts')
      .set({ role: 'OPERATOR', party_id: 'new-operator' })
      .where('id', '=', successor.id)
      .execute();
    loadOperatorPools.mockResolvedValueOnce(NOT_DELEGATED);
    expect((await review('operator', id, APPROVE)).statusCode).toBe(403);
    // The party is already registered, so the new operator's approval issues the access itself.
    ledger.issue.mockResolvedValueOnce({
      updateId: 'reviewed-grant',
      grants: [{ issuer: 'dvv', poolId: 'operator-pool', contractId: 'granted' }],
    });
    expect((await review('successor', id, APPROVE)).json<Onboarding>().status).toBe('COMPLETED');
    expect((await loadOwnOnboarding()).json<Onboarding>()).toMatchObject({
      status: 'COMPLETED',
      party: { partyId },
      review: { reviewedBy: successor.id },
      ledgerSteps: [{ poolId: 'operator-pool', contractId: 'granted', updateId: 'reviewed-grant', issuer: 'dvv' }],
    });
    expect(ledger.issue.mock.calls.map(([issuance]) => issuance.operator)).toEqual(['operator', 'new-operator']);
    expect(ledgerSubmit).not.toHaveBeenCalled();
  });

  describe('with the ledger boundary stubbed', () => {
    const createIssuance = (...poolIds: string[]) => ({ updateId: 'update-1', grants: poolIds.map(createGrantFor) });

    /** An approved trader who prepared a party that Canton already reports as registered. */
    async function prepareSigner(trader: string, pools?: string[]) {
      const signer = await approveSigner(trader, pools);
      const preparationId = (await signer.prepare()).json<Onboarding>().party?.preparationId;
      parties.isRegistered.mockResolvedValue(true);
      return { ...signer, preparationId };
    }
    const claim = (id: string) =>
      t.db
        .selectFrom('onboardings')
        .select(['issuance_command_id', 'issuance_begin_offset', 'issuance_unresolved'])
        .where('id', '=', id)
        .executeTakeFirstOrThrow();

    it('records one step per granted pool, in the order Canton returned them', async () => {
      const signer = await prepareSigner('two-pools-trader', ['a-pool', 'b-pool']);
      ledger.issue.mockResolvedValue(createIssuance('b-pool', 'a-pool'));
      const completed = (await signer.submit(signer.preparationId)).json<Onboarding>();
      const { issuance_command_id: commandId } = await claim(signer.id);
      expect(completed.status).toBe('COMPLETED');
      expect(completed.ledgerSteps).toEqual(
        ['b-pool', 'a-pool'].map((poolId) => ({ ...createGrantFor(poolId), updateId: 'update-1', commandId })),
      );
      expect(ledger.issue.mock.calls[0]?.[0]).toEqual({
        commandId,
        beginOffset: 100,
        operator: 'operator',
        trader: signer.partyId,
        poolIds: ['a-pool', 'b-pool'],
      });
    });

    it('claims no command when the ledger offset is unavailable, and issues on the next explicit retry', async () => {
      const signer = await prepareSigner('offset-trader');
      ledger.loadLedgerEnd.mockRejectedValueOnce(new Error('participant unavailable'));
      expect((await signer.submit(signer.preparationId)).json<Onboarding>().status).toBe('LEDGER_UNRESOLVED');
      expect(await claim(signer.id)).toEqual({
        issuance_command_id: null,
        issuance_begin_offset: null,
        issuance_unresolved: true,
      });
      expect((await signer.loadOwnOnboarding()).json<Onboarding>().status).toBe('LEDGER_UNRESOLVED');
      expect(ledger.loadLedgerEnd).toHaveBeenCalledOnce();
      expect(ledger.issue).not.toHaveBeenCalled();
      expect(ledger.recover).not.toHaveBeenCalled();

      ledger.issue.mockResolvedValue(createIssuance('operator-pool'));
      expect((await signer.retry(signer.preparationId)).json<Onboarding>().status).toBe('COMPLETED');
      expect(ledger.issue).toHaveBeenCalledOnce();
    });

    it('only searches the ledger from a read after a submission whose outcome is unknown', async () => {
      const signer = await prepareSigner('lost-issue-trader');
      ledger.issue.mockRejectedValue(new Error('response lost'));
      expect((await signer.submit(signer.preparationId)).json<Onboarding>()).toMatchObject({
        status: 'LEDGER_UNRESOLVED',
        ledgerSteps: [],
      });
      const { issuance_command_id: commandId } = await claim(signer.id);

      ledger.recover.mockResolvedValueOnce(undefined);
      expect((await signer.loadOwnOnboarding()).json<Onboarding>().status).toBe('LEDGER_UNRESOLVED');
      ledger.recover.mockResolvedValueOnce(createIssuance('operator-pool'));
      const completed = (await signer.loadOwnOnboarding()).json<Onboarding>();
      expect(completed.status).toBe('COMPLETED');
      expect(completed.ledgerSteps).toEqual([{ ...createGrantFor('operator-pool'), updateId: 'update-1', commandId }]);
      expect(ledger.recover.mock.calls).toEqual(
        Array.from({ length: 2 }, () => [
          { commandId, beginOffset: 100, operator: 'operator', trader: signer.partyId, poolIds: ['operator-pool'] },
        ]),
      );
      expect(ledger.issue).toHaveBeenCalledOnce();
    });

    it('keeps the same command ID across retries', async () => {
      const signer = await prepareSigner('same-command-trader');
      ledger.issue.mockRejectedValue(new Error('response lost'));
      await signer.submit(signer.preparationId);
      await signer.retry(signer.preparationId);
      ledger.issue.mockResolvedValue(createIssuance('operator-pool'));
      expect((await signer.retry(signer.preparationId)).json<Onboarding>().status).toBe('COMPLETED');
      const commandIds = ledger.issue.mock.calls.map(([issuance]) => issuance.commandId);
      expect(commandIds).toHaveLength(3);
      expect(new Set(commandIds).size).toBe(1);
      expect(ledger.loadLedgerEnd).toHaveBeenCalledOnce();
    });

    it('treats a transaction without grants as unresolved', async () => {
      const signer = await prepareSigner('no-grants-trader');
      ledger.issue.mockResolvedValue(createIssuance());
      expect((await signer.submit(signer.preparationId)).json<Onboarding>()).toMatchObject({
        status: 'LEDGER_UNRESOLVED',
        ledgerSteps: [],
      });
    });

    /** Submits once and loses the response after the adapter has checked the history through offset 150. */
    async function loseResponseAfterOffset150(trader: string) {
      const signer = await prepareSigner(trader);
      ledger.issue.mockImplementationOnce(async (_request, onHistoryChecked) => {
        await onHistoryChecked?.(150);
        throw new Error('response lost');
      });
      await signer.submit(signer.preparationId);
      return signer;
    }

    it('moves the search start forward to an offset that the ledger adapter has checked', async () => {
      const signer = await loseResponseAfterOffset150('checked-offset-trader');
      expect((await claim(signer.id)).issuance_begin_offset).toBe('150');
    });

    it.each([
      ['an earlier offset', 149],
      ['a negative offset', -1],
      ['a fractional offset', 1.5],
      ['an offset that is not a number', Number.NaN],
    ])('keeps the search start when the ledger adapter then reports %s', async (_case, invalidOffset) => {
      const signer = await loseResponseAfterOffset150(toSubject('unchecked', _case));
      ledger.issue.mockImplementationOnce(async (_request, onHistoryChecked) => {
        await onHistoryChecked?.(invalidOffset);
        return createIssuance('operator-pool');
      });
      expect((await signer.retry(signer.preparationId)).json<Onboarding>().status).toBe('LEDGER_UNRESOLVED');
      expect((await claim(signer.id)).issuance_begin_offset).toBe('150');
      expect(ledger.issue.mock.calls.at(-1)?.[0].beginOffset).toBe(150);
    });

    it('asks for a new review, and then uses a new command, when the delegation changed', async () => {
      const signer = await prepareSigner('authority-trader');
      ledger.issue.mockRejectedValueOnce(new HttpError(409, 'Review again', 'REVIEW_AUTHORITY_CHANGED'));
      const reset = (await signer.submit(signer.preparationId)).json<Onboarding>();
      expect(reset).toMatchObject({
        status: 'AWAITING_REVIEW',
        review: null,
        party: { status: 'CONFIRMED' },
        ledgerSteps: [],
      });
      expect(reset.suggestedPartyHint).toBe('dex_authority_trader');
      expect(await claim(signer.id)).toEqual({
        issuance_command_id: null,
        issuance_begin_offset: null,
        issuance_unresolved: false,
      });
      expect((await signer.retry(signer.preparationId)).statusCode).toBe(409);

      const otherName = await review('operator', signer.id, { ...APPROVE, partyHint: 'dex_another_name' });
      expect(otherName.statusCode).toBe(409);
      expect(otherName.json()).toMatchObject({
        detail: 'This application already has a registered party with a different name',
      });

      ledger.loadLedgerEnd.mockResolvedValue(200);
      ledger.issue.mockResolvedValue(createIssuance('operator-pool'));
      expect((await review('operator', signer.id, APPROVE)).json<Onboarding>().status).toBe('COMPLETED');
      const [first, second] = ledger.issue.mock.calls;
      expect(second?.[0].commandId).not.toBe(first?.[0].commandId);
      expect(second?.[0].beginOffset).toBe(200);
    });

    it('gives concurrent retries a single command', async () => {
      const signer = await prepareSigner('concurrent-issue-trader');
      ledger.loadLedgerEnd.mockRejectedValueOnce(new Error('participant unavailable'));
      await signer.submit(signer.preparationId);
      ledger.issue.mockResolvedValue(createIssuance('operator-pool'));
      const responses = await Promise.all(Array.from({ length: 5 }, () => signer.retry(signer.preparationId)));
      expect(responses.every((response) => response.statusCode === 200)).toBe(true);
      expect(new Set(ledger.issue.mock.calls.map(([issuance]) => issuance.commandId)).size).toBe(1);
      expect((await signer.loadOwnOnboarding()).json<Onboarding>().status).toBe('COMPLETED');
    });
  });
});
