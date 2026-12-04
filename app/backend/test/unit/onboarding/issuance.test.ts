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
import { APPROVE, hasDatabase, useOnboardingApp } from './harness.js';

type ProviderRequest = Parameters<Ledger['provider']['request']>[0];
const templates = {
  dexId: 'dex',
  delegation: { id: 'dex:VenueDelegation:VenueDelegation', query: '#dex:VenueDelegation:VenueDelegation' },
  pool: { id: 'dex:Pool:Pool', query: '#dex:Pool:Pool' },
  config: { id: 'dex:Pool:PoolConfig', query: '#dex:Pool:PoolConfig' },
  state: { id: 'dex:Pool:PoolState', query: '#dex:Pool:PoolState' },
  access: { id: 'dex:Pool:PoolAccess', query: '#dex:Pool:PoolAccess' },
};

describe.skipIf(!hasDatabase)('pool access issuance', () => {
  const t = useOnboardingApp();
  const { issuer, operatorPools, parties, issuance, request, review, approvedSigner } = t;

  it('recovers the signed party and all grants from one operator command', async () => {
    const trader = 'signing-trader';
    const pools = ['first-pool', 'second-pool'];
    const { id, partyId, mine, prepare, submit, retry } = await approvedSigner(trader, pools);
    const prepared = await prepare();
    expect(prepared.statusCode).toBe(200);
    for (const topology of [{}, { partyId: null }, { partyId: 42 }, { partyId: ' ' }]) {
      await expect(
        t.db
          .updateTable('onboardings')
          .set({ topology: JSON.stringify(topology), party_signature: 'signed', party_status: 'SUBMITTING' })
          .where('id', '=', id)
          .execute(),
      ).rejects.toMatchObject({ code: '23514' });
    }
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
    expect(issuance.issue).not.toHaveBeenCalled();

    let allocated = false;
    parties.isRegistered.mockImplementation(() => Promise.resolve(allocated));
    parties.allocate.mockImplementationOnce(() => {
      allocated = true;
      return Promise.resolve();
    });
    issuance.issue.mockImplementation((...args) => onboardingLedger.issue(...args));
    issuance.recover.mockImplementation((...args) => onboardingLedger.recover(...args));
    const ledger = catalogue.operatorLedger;
    vi.spyOn(ledgerApi, 'serviceUserRights').mockResolvedValue([
      { kind: { CanActAs: { value: { party: 'operator' } } } },
      { kind: { CanReadAs: { value: { party: 'dvv' } } } },
    ]);
    vi.spyOn(packageManifest, 'packages').mockResolvedValue(templates);
    vi.spyOn(ledger, 'primaryParty').mockResolvedValue('operator');
    vi.spyOn(ledger, 'ledgerEnd').mockResolvedValueOnce(104).mockResolvedValue(105);
    vi.spyOn(catalogue, 'delegatedPools').mockResolvedValue(
      pools.map((poolId) => ({
        pool: {},
        factories: undefined,
        poolId,
        dvv: 'dvv',
        delegationCid: 'delegation',
        configCid: poolId + '-config',
      })),
    );
    const history: Record<string, unknown>[] = [
      { lowestPageOffsetExclusive: 100, highestPageOffsetInclusive: 104, updates: [] },
    ];
    let prunedOffset = 100;
    vi.spyOn(ledger.provider, 'request').mockImplementation(({ params }: ProviderRequest) => {
      if (params.resource === '/v2/state/latest-pruned-offsets')
        return Promise.resolve({ participantPrunedUpToInclusive: prunedOffset });
      expect(params.resource).toBe('/v2/updates/get-updates-page');
      return Promise.resolve(history.shift());
    });
    const exercises = pools.map((poolId) => ({
      ExercisedEvent: {
        templateId: templates.delegation.id,
        contractId: 'delegation',
        choice: 'VenueDelegation_GrantPoolAccess',
        choiceArgument: { trader: partyId, configCid: poolId + '-config' },
        actingParties: ['operator'],
        exerciseResult: poolId + '-cid',
      },
    }));
    const grant = (poolId: string, changes: object = {}) => ({
      templateId: templates.access.id,
      contractId: poolId + '-cid',
      signatories: ['dvv'],
      observers: [partyId],
      createArgument: { dvv: 'dvv', trader: partyId, poolCid: poolId },
      ...changes,
    });
    const firstGrant = grant('first-pool');
    const grants = [firstGrant, grant('second-pool')];
    // The submit response lacks one grant. Its outcome must be recovered from the ledger.
    const ledgerSubmit = vi.spyOn(ledger, 'submit').mockImplementation((_actAs, _readAs, _commands, opts) =>
      Promise.resolve({
        commandId: opts?.commandId,
        updateId: 'issuance-update',
        events: [{ CreatedEvent: firstGrant }],
      } as unknown as Transaction),
    );
    expect((await submit(preparationId)).json<Onboarding>()).toMatchObject({
      status: 'LEDGER_UNRESOLVED',
      ledgerSteps: [],
    });
    const [commandId] = issuance.issue.mock.calls[0] ?? [];
    if (!commandId) throw new Error('Expected an issuance command');
    const transactionPage = (created: object[]) => ({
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
    prunedOffset = 104;
    history.push(
      { lowestPageOffsetExclusive: 104, highestPageOffsetInclusive: 105, updates: [] },
      { lowestPageOffsetExclusive: 104, highestPageOffsetInclusive: 104, updates: [] },
    );
    vi.mocked(catalogue.delegatedPools).mockResolvedValue([]);
    await expect(onboardingLedger.issue('older-command', 100, 'operator', partyId, pools)).rejects.toMatchObject({
      code: 'ISSUANCE_HISTORY_UNAVAILABLE',
    });
    // An orphaned ledger response must resume the same command after a process restart.
    await t.restart();
    expect((await mine()).json<Onboarding>().status).toBe('LEDGER_UNRESOLVED');
    // A committed transaction with the same command prevents even an explicit resubmission, although it lacks a grant.
    history.push(transactionPage([firstGrant]));
    expect((await retry(preparationId)).json<Onboarding>()).toMatchObject({
      status: 'LEDGER_UNRESOLVED',
      ledgerSteps: [],
    });
    for (const invalid of [
      [firstGrant, grant('second-pool', { templateId: 'old-package:Pool:PoolAccess' })],
      [firstGrant, grant('second-pool', { signatories: ['operator'] })],
      [firstGrant, grant('second-pool', { observers: ['unrelated'] })],
      [firstGrant, firstGrant],
      [...grants, grant('unapproved-pool')],
    ]) {
      history.push(transactionPage(invalid));
      expect((await mine()).json<Onboarding>()).toMatchObject({ status: 'LEDGER_UNRESOLVED', ledgerSteps: [] });
    }
    expect(ledgerSubmit).toHaveBeenCalledTimes(1);
    history.push(transactionPage(grants));
    const completed = (await mine()).json<Onboarding>();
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
    expect(issuance.issue.mock.calls.map((call) => call[0])).toEqual([commandId, commandId]);
    const first = issuance.issue.mock.calls[0]?.slice(0, 5);
    expect(first).toEqual([expect.any(String), 100, 'operator', partyId, pools]);
    expect(issuance.recover.mock.calls).toContainEqual([commandId, 104, 'operator', partyId, pools]);
    expect(ledgerSubmit).toHaveBeenCalledExactlyOnceWith(
      ['operator'],
      ['dvv'],
      pools.map((poolId) => ({
        ExerciseCommand: {
          templateId: templates.delegation.id,
          contractId: 'delegation',
          choice: 'VenueDelegation_GrantPoolAccess',
          choiceArgument: { configCid: poolId + '-config', trader: partyId },
        },
      })),
      { commandId, deduplicationOffset: 104 },
    );
    expect(parties.allocate).toHaveBeenCalledTimes(1);
  });

  it('requires the new operator to review a transferred pool and keeps the proven trader party', async () => {
    const { id, mine, partyId, prepare, submit } = await approvedSigner('handover-trader');
    const preparationId = (await prepare()).json<Onboarding>().party?.preparationId;
    parties.isRegistered.mockResolvedValue(true);
    vi.spyOn(packageManifest, 'packages').mockResolvedValue(templates);
    vi.spyOn(catalogue.operatorLedger, 'ledgerEnd').mockResolvedValue(100);
    vi.spyOn(catalogue.operatorLedger, 'primaryParty').mockResolvedValue('operator');
    vi.spyOn(catalogue, 'delegatedPools').mockResolvedValue(null);
    const ledgerSubmit = vi.spyOn(catalogue.operatorLedger, 'submit');
    issuance.issue.mockImplementationOnce((...args) => onboardingLedger.issue(...args));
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
    operatorPools.mockResolvedValueOnce(null);
    expect((await review('operator', id, APPROVE)).statusCode).toBe(403);
    // The party is already registered, so the new operator's approval issues the access itself.
    issuance.issue.mockResolvedValueOnce({
      updateId: 'reviewed-grant',
      grants: [{ issuer: 'dvv', poolId: 'operator-pool', contractId: 'granted' }],
    });
    expect((await review('successor', id, APPROVE)).json<Onboarding>().status).toBe('COMPLETED');
    expect((await mine()).json<Onboarding>()).toMatchObject({
      status: 'COMPLETED',
      party: { partyId },
      review: { reviewedBy: successor.id },
      ledgerSteps: [{ poolId: 'operator-pool', contractId: 'granted', updateId: 'reviewed-grant', issuer: 'dvv' }],
    });
    expect(issuance.issue.mock.calls.map((call) => call[2])).toEqual(['operator', 'new-operator']);
    expect(ledgerSubmit).not.toHaveBeenCalled();
  });

  describe('with the ledger boundary stubbed', () => {
    const grantFor = (poolId: string) => ({ issuer: 'dvv', poolId, contractId: `${poolId}-grant` });
    const issued = (...poolIds: string[]) => ({ updateId: 'update-1', grants: poolIds.map(grantFor) });

    /** An approved trader whose party Canton already reports as registered. */
    async function registeredSigner(trader: string, pools?: string[]) {
      const signer = await approvedSigner(trader, pools);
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
      const signer = await registeredSigner('two-pools-trader', ['a-pool', 'b-pool']);
      issuance.issue.mockResolvedValue(issued('b-pool', 'a-pool'));
      const completed = (await signer.submit(signer.preparationId)).json<Onboarding>();
      const { issuance_command_id: commandId } = await claim(signer.id);
      expect(completed.status).toBe('COMPLETED');
      expect(completed.ledgerSteps).toEqual(
        ['b-pool', 'a-pool'].map((poolId) => ({ ...grantFor(poolId), updateId: 'update-1', commandId })),
      );
      expect(issuance.issue.mock.calls[0]?.slice(0, 5)).toEqual([
        commandId,
        100,
        'operator',
        signer.partyId,
        ['a-pool', 'b-pool'],
      ]);
    });

    it('claims no command when the ledger offset is unavailable, and issues on the next explicit retry', async () => {
      const signer = await registeredSigner('offset-trader');
      issuance.ledgerEnd.mockRejectedValueOnce(new Error('participant unavailable'));
      expect((await signer.submit(signer.preparationId)).json<Onboarding>().status).toBe('LEDGER_UNRESOLVED');
      expect(await claim(signer.id)).toEqual({
        issuance_command_id: null,
        issuance_begin_offset: null,
        issuance_unresolved: true,
      });
      expect((await signer.mine()).json<Onboarding>().status).toBe('LEDGER_UNRESOLVED');
      expect(issuance.ledgerEnd).toHaveBeenCalledTimes(1);
      expect(issuance.issue).not.toHaveBeenCalled();
      expect(issuance.recover).not.toHaveBeenCalled();

      issuance.issue.mockResolvedValue(issued('operator-pool'));
      expect((await signer.retry(signer.preparationId)).json<Onboarding>().status).toBe('COMPLETED');
      expect(issuance.issue).toHaveBeenCalledTimes(1);
    });

    it('only searches the ledger from a read after a submission whose outcome is unknown', async () => {
      const signer = await registeredSigner('lost-issue-trader');
      issuance.issue.mockRejectedValue(new Error('response lost'));
      expect((await signer.submit(signer.preparationId)).json<Onboarding>()).toMatchObject({
        status: 'LEDGER_UNRESOLVED',
        ledgerSteps: [],
      });
      const { issuance_command_id: commandId } = await claim(signer.id);

      issuance.recover.mockResolvedValueOnce(undefined);
      expect((await signer.mine()).json<Onboarding>().status).toBe('LEDGER_UNRESOLVED');
      issuance.recover.mockResolvedValueOnce(issued('operator-pool'));
      const completed = (await signer.mine()).json<Onboarding>();
      expect(completed.status).toBe('COMPLETED');
      expect(completed.ledgerSteps).toEqual([{ ...grantFor('operator-pool'), updateId: 'update-1', commandId }]);
      expect(issuance.recover.mock.calls).toEqual(
        Array.from({ length: 2 }, () => [commandId, 100, 'operator', signer.partyId, ['operator-pool']]),
      );
      expect(issuance.issue).toHaveBeenCalledTimes(1);
    });

    it('keeps the same command ID across retries', async () => {
      const signer = await registeredSigner('same-command-trader');
      issuance.issue.mockRejectedValue(new Error('response lost'));
      await signer.submit(signer.preparationId);
      await signer.retry(signer.preparationId);
      issuance.issue.mockResolvedValue(issued('operator-pool'));
      expect((await signer.retry(signer.preparationId)).json<Onboarding>().status).toBe('COMPLETED');
      const commandIds = issuance.issue.mock.calls.map(([commandId]) => commandId);
      expect(commandIds).toHaveLength(3);
      expect(new Set(commandIds).size).toBe(1);
      expect(issuance.ledgerEnd).toHaveBeenCalledTimes(1);
    });

    it('treats a transaction without grants as unresolved', async () => {
      const signer = await registeredSigner('no-grants-trader');
      issuance.issue.mockResolvedValue(issued());
      expect((await signer.submit(signer.preparationId)).json<Onboarding>()).toMatchObject({
        status: 'LEDGER_UNRESOLVED',
        ledgerSteps: [],
      });
    });

    it('moves the search start forward only to an offset that the ledger adapter has checked', async () => {
      const signer = await registeredSigner('checked-offset-trader');
      issuance.issue.mockImplementationOnce(
        async (_commandId, _beginOffset, _operator, _trader, _pools, onHistoryChecked) => {
          await onHistoryChecked?.(150);
          throw new Error('response lost');
        },
      );
      await signer.submit(signer.preparationId);
      expect((await claim(signer.id)).issuance_begin_offset).toBe('150');

      for (const invalidOffset of [149, -1, 1.5, Number.NaN]) {
        issuance.issue.mockImplementationOnce(
          async (_commandId, _beginOffset, _operator, _trader, _pools, onHistoryChecked) => {
            await onHistoryChecked?.(invalidOffset);
            return issued('operator-pool');
          },
        );
        expect((await signer.retry(signer.preparationId)).json<Onboarding>().status).toBe('LEDGER_UNRESOLVED');
        expect((await claim(signer.id)).issuance_begin_offset).toBe('150');
      }
      expect(issuance.issue.mock.calls.at(-1)?.[1]).toBe(150);
    });

    it('asks for a new review, and then uses a new command, when the delegation changed', async () => {
      const signer = await registeredSigner('authority-trader');
      issuance.issue.mockRejectedValueOnce(new HttpError(409, 'Review again', 'REVIEW_AUTHORITY_CHANGED'));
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

      issuance.ledgerEnd.mockResolvedValue(200);
      issuance.issue.mockResolvedValue(issued('operator-pool'));
      expect((await review('operator', signer.id, APPROVE)).json<Onboarding>().status).toBe('COMPLETED');
      const [first, second] = issuance.issue.mock.calls;
      expect(second?.[0]).not.toBe(first?.[0]);
      expect(second?.[1]).toBe(200);
    });

    it('gives concurrent retries a single command', async () => {
      const signer = await registeredSigner('concurrent-issue-trader');
      issuance.ledgerEnd.mockRejectedValueOnce(new Error('participant unavailable'));
      await signer.submit(signer.preparationId);
      issuance.issue.mockResolvedValue(issued('operator-pool'));
      const responses = await Promise.all(Array.from({ length: 5 }, () => signer.retry(signer.preparationId)));
      expect(responses.every((response) => response.statusCode === 200)).toBe(true);
      expect(new Set(issuance.issue.mock.calls.map(([commandId]) => commandId)).size).toBe(1);
      expect((await signer.mine()).json<Onboarding>().status).toBe('COMPLETED');
    });
  });
});
