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
import { APPROVE, createGrantFor, hasDatabase, NOT_DELEGATED, useOnboardingApp } from './harness.js';

type ProviderRequest = Parameters<Ledger['provider']['request']>[0];
const templates = {
  dexId: 'dex',
  delegation: { id: 'dex:VenueDelegation:VenueDelegation', query: '#dex:VenueDelegation:VenueDelegation' },
  pool: { id: 'dex:Pool:Pool', query: '#dex:Pool:Pool' },
  config: { id: 'dex:Pool:PoolConfig', query: '#dex:Pool:PoolConfig' },
  access: { id: 'dex:Pool:PoolAccess', query: '#dex:Pool:PoolAccess' },
};

describe.skipIf(!hasDatabase)('pool access issuance', () => {
  const t = useOnboardingApp();
  const { issuer, loadOperatorPools, parties, ledger, request, review, approveSigner } = t;

  it('recovers the signed party and all grants from one operator command', async () => {
    const trader = 'signing-trader';
    const pools = ['first-pool', 'second-pool'];
    const { id, partyId, loadOwnOnboarding, prepare, submit, retry } = await approveSigner(trader, pools);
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
    expect(ledger.issue).not.toHaveBeenCalled();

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
    vi.spyOn(packageManifest, 'loadPackages').mockResolvedValue(templates);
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
    const history: Record<string, unknown>[] = [
      { lowestPageOffsetExclusive: 100, highestPageOffsetInclusive: 104, updates: [] },
    ];
    let prunedOffset = 100;
    vi.spyOn(operatorLedger.provider, 'request').mockImplementation(({ params }: ProviderRequest) => {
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
    const createGrant = (poolId: string, changes: object = {}) => ({
      templateId: templates.access.id,
      contractId: poolId + '-cid',
      signatories: ['dvv'],
      observers: [partyId],
      createArgument: { dvv: 'dvv', trader: partyId, poolCid: poolId },
      ...changes,
    });
    const firstGrant = createGrant('first-pool');
    const grants = [firstGrant, createGrant('second-pool')];
    // The submit response lacks one grant. Its outcome must be recovered from the ledger.
    const ledgerSubmit = vi.spyOn(operatorLedger, 'submit').mockImplementation((_actAs, _readAs, _commands, opts) =>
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
    const commandId = ledger.issue.mock.calls[0]?.[0].commandId;
    if (!commandId) throw new Error('Expected an issuance command');
    const createTransactionPage = (created: object[]) => ({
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
    history.push(createTransactionPage([firstGrant]));
    expect((await retry(preparationId)).json<Onboarding>()).toMatchObject({
      status: 'LEDGER_UNRESOLVED',
      ledgerSteps: [],
    });
    for (const invalid of [
      [firstGrant, createGrant('second-pool', { templateId: 'old-package:Pool:PoolAccess' })],
      [firstGrant, createGrant('second-pool', { signatories: ['operator'] })],
      [firstGrant, createGrant('second-pool', { observers: ['unrelated'] })],
      [firstGrant, firstGrant],
      [...grants, createGrant('unapproved-pool')],
    ]) {
      history.push(createTransactionPage(invalid));
      expect((await loadOwnOnboarding()).json<Onboarding>()).toMatchObject({
        status: 'LEDGER_UNRESOLVED',
        ledgerSteps: [],
      });
    }
    expect(ledgerSubmit).toHaveBeenCalledTimes(1);
    history.push(createTransactionPage(grants));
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
    const { id, loadOwnOnboarding, partyId, prepare, submit } = await approveSigner('handover-trader');
    const preparationId = (await prepare()).json<Onboarding>().party?.preparationId;
    parties.isRegistered.mockResolvedValue(true);
    vi.spyOn(packageManifest, 'loadPackages').mockResolvedValue(templates);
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
    const createIssued = (...poolIds: string[]) => ({ updateId: 'update-1', grants: poolIds.map(createGrantFor) });

    /** An approved trader whose party Canton already reports as registered. */
    async function registerSigner(trader: string, pools?: string[]) {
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
      const signer = await registerSigner('two-pools-trader', ['a-pool', 'b-pool']);
      ledger.issue.mockResolvedValue(createIssued('b-pool', 'a-pool'));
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
      const signer = await registerSigner('offset-trader');
      ledger.loadLedgerEnd.mockRejectedValueOnce(new Error('participant unavailable'));
      expect((await signer.submit(signer.preparationId)).json<Onboarding>().status).toBe('LEDGER_UNRESOLVED');
      expect(await claim(signer.id)).toEqual({
        issuance_command_id: null,
        issuance_begin_offset: null,
        issuance_unresolved: true,
      });
      expect((await signer.loadOwnOnboarding()).json<Onboarding>().status).toBe('LEDGER_UNRESOLVED');
      expect(ledger.loadLedgerEnd).toHaveBeenCalledTimes(1);
      expect(ledger.issue).not.toHaveBeenCalled();
      expect(ledger.recover).not.toHaveBeenCalled();

      ledger.issue.mockResolvedValue(createIssued('operator-pool'));
      expect((await signer.retry(signer.preparationId)).json<Onboarding>().status).toBe('COMPLETED');
      expect(ledger.issue).toHaveBeenCalledTimes(1);
    });

    it('only searches the ledger from a read after a submission whose outcome is unknown', async () => {
      const signer = await registerSigner('lost-issue-trader');
      ledger.issue.mockRejectedValue(new Error('response lost'));
      expect((await signer.submit(signer.preparationId)).json<Onboarding>()).toMatchObject({
        status: 'LEDGER_UNRESOLVED',
        ledgerSteps: [],
      });
      const { issuance_command_id: commandId } = await claim(signer.id);

      ledger.recover.mockResolvedValueOnce(undefined);
      expect((await signer.loadOwnOnboarding()).json<Onboarding>().status).toBe('LEDGER_UNRESOLVED');
      ledger.recover.mockResolvedValueOnce(createIssued('operator-pool'));
      const completed = (await signer.loadOwnOnboarding()).json<Onboarding>();
      expect(completed.status).toBe('COMPLETED');
      expect(completed.ledgerSteps).toEqual([{ ...createGrantFor('operator-pool'), updateId: 'update-1', commandId }]);
      expect(ledger.recover.mock.calls).toEqual(
        Array.from({ length: 2 }, () => [
          { commandId, beginOffset: 100, operator: 'operator', trader: signer.partyId, poolIds: ['operator-pool'] },
        ]),
      );
      expect(ledger.issue).toHaveBeenCalledTimes(1);
    });

    it('keeps the same command ID across retries', async () => {
      const signer = await registerSigner('same-command-trader');
      ledger.issue.mockRejectedValue(new Error('response lost'));
      await signer.submit(signer.preparationId);
      await signer.retry(signer.preparationId);
      ledger.issue.mockResolvedValue(createIssued('operator-pool'));
      expect((await signer.retry(signer.preparationId)).json<Onboarding>().status).toBe('COMPLETED');
      const commandIds = ledger.issue.mock.calls.map(([issuance]) => issuance.commandId);
      expect(commandIds).toHaveLength(3);
      expect(new Set(commandIds).size).toBe(1);
      expect(ledger.loadLedgerEnd).toHaveBeenCalledTimes(1);
    });

    it('treats a transaction without grants as unresolved', async () => {
      const signer = await registerSigner('no-grants-trader');
      ledger.issue.mockResolvedValue(createIssued());
      expect((await signer.submit(signer.preparationId)).json<Onboarding>()).toMatchObject({
        status: 'LEDGER_UNRESOLVED',
        ledgerSteps: [],
      });
    });

    it('moves the search start forward only to an offset that the ledger adapter has checked', async () => {
      const signer = await registerSigner('checked-offset-trader');
      ledger.issue.mockImplementationOnce(async (_request, onHistoryChecked) => {
        await onHistoryChecked?.(150);
        throw new Error('response lost');
      });
      await signer.submit(signer.preparationId);
      expect((await claim(signer.id)).issuance_begin_offset).toBe('150');

      for (const invalidOffset of [149, -1, 1.5, Number.NaN]) {
        ledger.issue.mockImplementationOnce(async (_request, onHistoryChecked) => {
          await onHistoryChecked?.(invalidOffset);
          return createIssued('operator-pool');
        });
        expect((await signer.retry(signer.preparationId)).json<Onboarding>().status).toBe('LEDGER_UNRESOLVED');
        expect((await claim(signer.id)).issuance_begin_offset).toBe('150');
      }
      expect(ledger.issue.mock.calls.at(-1)?.[0].beginOffset).toBe(150);
    });

    it('asks for a new review, and then uses a new command, when the delegation changed', async () => {
      const signer = await registerSigner('authority-trader');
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
      ledger.issue.mockResolvedValue(createIssued('operator-pool'));
      expect((await review('operator', signer.id, APPROVE)).json<Onboarding>().status).toBe('COMPLETED');
      const [first, second] = ledger.issue.mock.calls;
      expect(second?.[0].commandId).not.toBe(first?.[0].commandId);
      expect(second?.[0].beginOffset).toBe(200);
    });

    it('gives concurrent retries a single command', async () => {
      const signer = await registerSigner('concurrent-issue-trader');
      ledger.loadLedgerEnd.mockRejectedValueOnce(new Error('participant unavailable'));
      await signer.submit(signer.preparationId);
      ledger.issue.mockResolvedValue(createIssued('operator-pool'));
      const responses = await Promise.all(Array.from({ length: 5 }, () => signer.retry(signer.preparationId)));
      expect(responses.every((response) => response.statusCode === 200)).toBe(true);
      expect(new Set(ledger.issue.mock.calls.map(([issuance]) => issuance.commandId)).size).toBe(1);
      expect((await signer.loadOwnOnboarding()).json<Onboarding>().status).toBe('COMPLETED');
    });
  });
});
