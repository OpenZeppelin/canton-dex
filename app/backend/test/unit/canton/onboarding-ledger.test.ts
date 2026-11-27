import { v30_topology as v30, v31_topology as v31 } from '@canton-network/core-ledger-proto';
import type { LedgerCommonSchemas } from '@canton-network/wallet-sdk';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as ledgerApi from '../../../src/canton/ledger.js';
import type { Transaction } from '../../../src/canton/ledger.js';
import * as party from '../../../src/canton/external-parties.js';
import * as ping from '../../../src/canton/ping.js';
import * as topology from '../../../src/onboarding/party-topology.js';
import { onboardingLedger } from '../../../src/onboarding/onboarding-ledger.js';
import type { StoredPartyChallenge } from '../../../src/platform/database.js';
import * as packageManifest from '../../../src/venue/packages.js';
import * as catalogue from '../../../src/venue/pools.js';

const OPERATOR = 'operator::1220';
const TRADER = 'dex_acme::1220ab';
const DVV = 'dvv::1220';
const COMMAND = 'command-1';
const POOLS = ['pool-a', 'pool-b'];
const templates = {
  dexId: 'dex',
  delegation: { id: 'dex:VenueDelegation:VenueDelegation', query: '#dex:VenueDelegation:VenueDelegation' },
  pool: { id: 'dex:Pool:Pool', query: '#dex:Pool:Pool' },
  config: { id: 'dex:Pool:PoolConfig', query: '#dex:Pool:PoolConfig' },
  access: { id: 'dex:Pool:PoolAccess', query: '#dex:Pool:PoolAccess' },
};
const unavailable = { status: 503, code: 'ISSUANCE_HISTORY_UNAVAILABLE' };

const grant = (poolId: string, changes: object = {}) => ({
  CreatedEvent: {
    templateId: templates.access.id,
    contractId: `${poolId}-grant`,
    signatories: [DVV],
    observers: [TRADER],
    createArgument: { dvv: DVV, trader: TRADER, poolCid: poolId },
    ...changes,
  },
});
const exercise = (poolId: string, changes: object = {}) => ({
  ExercisedEvent: {
    templateId: templates.delegation.id,
    contractId: 'delegation',
    choice: 'VenueDelegation_GrantPoolAccess',
    choiceArgument: { trader: TRADER, configCid: `${poolId}-config` },
    actingParties: [OPERATOR],
    exerciseResult: `${poolId}-grant`,
    ...changes,
  },
});
const issuanceEvents = (poolIds = POOLS) => poolIds.flatMap((poolId) => [exercise(poolId), grant(poolId)]);
const transaction = (events: object[] = issuanceEvents(), commandId = COMMAND) =>
  ({ commandId, updateId: 'update-1', events }) as unknown as Transaction;
const page = (from: number, to: number, transactions: Transaction[] = [], nextPageToken?: string) => ({
  lowestPageOffsetExclusive: from,
  highestPageOffsetInclusive: to,
  updates: transactions.map((tx, index) => ({
    update: { Transaction: { value: { ...tx, offset: from + index + 1 } } },
  })),
  ...(nextPageToken ? { nextPageToken } : {}),
});
const delegated = (poolIds = POOLS, changes: object = {}) =>
  poolIds.map((poolId) => ({
    poolId,
    name: poolId,
    dvv: DVV,
    delegationCid: 'delegation',
    configCid: `${poolId}-config`,
    ...changes,
  }));

type Call = (resource: string, args?: { body: Record<string, unknown> }) => Promise<unknown>;

interface LedgerState {
  end?: number;
  pruned?: number | undefined;
  pages?: object[];
  pools?: ReturnType<typeof delegated> | null;
  submitted?: Transaction | Error;
}

/** Stubs the operator's ledger: its end offset, pruning point, update pages in order, delegation and submit result. */
function ledger({ end = 110, pruned, pages = [], pools = delegated(), submitted = transaction() }: LedgerState = {}) {
  const operator = catalogue.operatorLedger;
  const queue = [...pages];
  vi.spyOn(operator, 'ledgerEnd').mockResolvedValue(end);
  const primaryParty = vi.spyOn(operator, 'primaryParty').mockResolvedValue(OPERATOR);
  const listRights = vi.fn<() => Promise<{ rights: LedgerCommonSchemas['Right'][] }>>().mockResolvedValue({
    rights: [
      { kind: { CanActAs: { value: { party: OPERATOR } } } },
      { kind: { CanReadAs: { value: { party: DVV } } } },
    ],
  });
  vi.spyOn(operator, 'sdk').mockResolvedValue({ user: { rights: { list: listRights } } } as never);
  const get = vi.fn<Call>(() =>
    Promise.resolve(pruned === undefined ? {} : { participantPrunedUpToInclusive: pruned }),
  );
  const post = vi.fn<Call>(() => Promise.resolve(queue.shift()));
  vi.spyOn(operator, 'api', 'get').mockReturnValue({ get, post } as never);
  vi.spyOn(catalogue, 'delegatedPools').mockResolvedValue(pools);
  const submit = vi
    .spyOn(operator, 'submit')
    .mockImplementation(() => (submitted instanceof Error ? Promise.reject(submitted) : Promise.resolve(submitted)));
  return { get, post, submit, primaryParty, listRights };
}

const issue = (beginOffset = 100, poolIds = POOLS, onHistoryChecked?: (offset: number) => Promise<void>) =>
  onboardingLedger.issue(COMMAND, beginOffset, OPERATOR, TRADER, poolIds, onHistoryChecked);
const recover = (beginOffset = 100) => onboardingLedger.recover(COMMAND, beginOffset, OPERATOR, TRADER, POOLS);
const expectedIssuance = {
  updateId: 'update-1',
  grants: POOLS.map((poolId) => ({ issuer: DVV, poolId, contractId: `${poolId}-grant` })),
};

beforeEach(() => {
  vi.restoreAllMocks();
  vi.spyOn(packageManifest, 'packages').mockResolvedValue(templates);
});

describe('issuing pool access', () => {
  it('submits one grant exercise per pool as the operator, reading as the DVV, deduplicated from the checked offset', async () => {
    const { submit, post } = ledger({ pages: [page(100, 110)] });
    const checked = vi.fn(() => Promise.resolve());
    expect(await issue(100, POOLS, checked)).toEqual(expectedIssuance);
    expect(submit).toHaveBeenCalledExactlyOnceWith(
      [OPERATOR],
      [DVV],
      POOLS.map((poolId) => ({
        ExerciseCommand: {
          templateId: templates.delegation.id,
          contractId: 'delegation',
          choice: 'VenueDelegation_GrantPoolAccess',
          choiceArgument: { configCid: `${poolId}-config`, trader: TRADER },
        },
      })),
      { commandId: COMMAND, deduplicationOffset: 110 },
    );
    expect(checked).toHaveBeenCalledExactlyOnceWith(110);
    expect(post).toHaveBeenCalledExactlyOnceWith('/v2/updates/get-updates-page', {
      body: expect.objectContaining({ beginOffsetExclusive: 100, endOffsetInclusive: 110 }) as object,
    });
  });

  it('does not read history or report a checked offset when nothing happened since the claim', async () => {
    const { submit, post, get } = ledger({ end: 100 });
    const checked = vi.fn(() => Promise.resolve());
    expect(await issue(100, POOLS, checked)).toEqual(expectedIssuance);
    expect(get).not.toHaveBeenCalled();
    expect(post).not.toHaveBeenCalled();
    expect(checked).not.toHaveBeenCalled();
    expect(submit.mock.calls[0]?.[3]).toEqual({ commandId: COMMAND, deduplicationOffset: 100 });
  });

  it('returns a committed issuance from history without submitting again', async () => {
    const { submit } = ledger({
      pages: [page(100, 110, [transaction([grant('x')], 'another-command'), transaction()])],
    });
    expect(await issue()).toEqual(expectedIssuance);
    expect(submit).not.toHaveBeenCalled();
  });

  it.each([[[]], [['pool-a', 'pool-a']]])('refuses the pool list %j', async (poolIds) => {
    const { submit } = ledger();
    await expect(issue(100, poolIds)).rejects.toThrow('Expected distinct approved pools');
    expect(submit).not.toHaveBeenCalled();
  });

  it('asks for a new review when the operator no longer has the delegation for every approved pool', async () => {
    for (const pools of [null, [], delegated(['pool-a'])]) {
      const { submit } = ledger({ end: 100, pools });
      await expect(issue()).rejects.toMatchObject({ status: 409, code: 'REVIEW_AUTHORITY_CHANGED' });
      expect(submit).not.toHaveBeenCalled();
    }
  });

  it('checks history once more before asking for a review, in case the old delegation committed first', async () => {
    const { submit } = ledger({ pools: null, pages: [page(100, 110), page(100, 110, [transaction()])] });
    expect(await issue()).toEqual(expectedIssuance);
    expect(submit).not.toHaveBeenCalled();
  });

  it('refuses to choose between two delegations for one pool', async () => {
    const { submit } = ledger({
      end: 100,
      pools: [...delegated(), ...delegated(['pool-a'], { delegationCid: 'second-delegation' })],
    });
    await expect(issue()).rejects.toMatchObject({ status: 503 });
    expect(submit).not.toHaveBeenCalled();
  });

  it('refuses to issue for a reviewer other than the operator this service signs as', async () => {
    const { submit, primaryParty } = ledger({ end: 100 });
    primaryParty.mockResolvedValue('successor::1220');
    await expect(issue()).rejects.toMatchObject({ status: 503, message: 'The reviewing operator is unavailable' });
    expect(submit).not.toHaveBeenCalled();
  });

  it.each<[string, Transaction, string]>([
    ['another command', transaction(issuanceEvents(), 'another-command'), 'Unexpected command'],
    ['a missing grant', transaction([grant('pool-a')]), 'Committed grants differ'],
    ['an extra grant', transaction([...issuanceEvents(), grant('pool-c')]), 'Committed grants differ'],
    [
      'a grant from another template',
      transaction([grant('pool-a'), grant('pool-b', { templateId: 'old:Pool:PoolAccess' })]),
      'Unexpected pool access',
    ],
    [
      'a grant for another trader',
      transaction([
        grant('pool-a'),
        grant('pool-b', { createArgument: { dvv: DVV, trader: 'mallory::1220', poolCid: 'pool-b' } }),
      ]),
      'Unexpected pool access',
    ],
    [
      'a grant the trader cannot see',
      transaction([grant('pool-a'), grant('pool-b', { observers: [] })]),
      'Unexpected pool access',
    ],
    [
      'a grant with a second signatory',
      transaction([grant('pool-a'), grant('pool-b', { signatories: [DVV, OPERATOR] })]),
      'Unexpected pool access',
    ],
    [
      'a grant signed by another DVV',
      transaction([
        grant('pool-a'),
        grant('pool-b', {
          signatories: ['other-dvv'],
          createArgument: { dvv: 'other-dvv', trader: TRADER, poolCid: 'pool-b' },
        }),
      ]),
      'signed by a different DVV',
    ],
    [
      'an archive',
      transaction([...issuanceEvents(), { ArchivedEvent: { contractId: 'pool-a-grant' } }]),
      'Unexpected archive',
    ],
    [
      'a payload that is not an object',
      transaction([grant('pool-a'), grant('pool-b', { createArgument: 'pool-b' })]),
      'Expected an object',
    ],
  ])('rejects a submit response with %s', async (_case, submitted, message) => {
    ledger({ end: 100, submitted });
    await expect(issue()).rejects.toThrow(message);
  });

  it('passes a submit failure through, leaving the outcome unknown', async () => {
    const failure = new Error('participant unavailable');
    ledger({ end: 100, submitted: failure });
    await expect(issue()).rejects.toBe(failure);
  });
});

describe('searching the ledger for an issuance', () => {
  it('finds nothing, without reading pages, when the ledger has not moved', async () => {
    const { post, listRights } = ledger({ end: 100 });
    expect(await recover()).toBeUndefined();
    expect(listRights).not.toHaveBeenCalled();
    expect(post).not.toHaveBeenCalled();
  });

  it('follows pages until the ledger end and reads as the operator and every party the service can read', async () => {
    const { post } = ledger({
      pages: [page(100, 104, [], 'next'), page(104, 107, [], 'next'), page(107, 110, [transaction()])],
    });
    expect(await recover()).toEqual(expectedIssuance);
    expect(post.mock.calls.map(([, args]) => args?.body.beginOffsetExclusive)).toEqual([100, 104, 107]);
    expect(post.mock.calls[0]?.[1]?.body).toMatchObject({
      endOffsetInclusive: 110,
      updateFormat: {
        includeTransactions: {
          transactionShape: 'TRANSACTION_SHAPE_LEDGER_EFFECTS',
          eventFormat: {
            filtersByParty: { [OPERATOR]: expect.any(Object) as object, [DVV]: expect.any(Object) as object },
          },
        },
      },
    });
  });

  it('uses only readable projections when rights change after a handover', async () => {
    const { get, post, listRights } = ledger({ pages: [page(100, 110), page(100, 110), page(100, 110)] });
    const executeOnly = { kind: { CanExecuteAs: { value: { party: OPERATOR } } } };
    listRights.mockResolvedValue({ rights: [executeOnly, { kind: { CanExecuteAsAnyParty: { value: {} } } }] });
    await expect(recover()).rejects.toMatchObject(unavailable);
    expect(get).not.toHaveBeenCalled();
    expect(post).not.toHaveBeenCalled();

    const cumulative = [templates.delegation.query, templates.access.query].map((templateId) => ({
      identifierFilter: { TemplateFilter: { value: { templateId } } },
    }));
    listRights.mockResolvedValue({
      rights: [
        { kind: { CanExecuteAs: { value: { party: 'execute-only' } } } },
        { kind: { CanActAs: { value: { party: 'successor' } } } },
        { kind: { CanReadAs: { value: { party: OPERATOR } } } },
      ],
    });
    expect(await recover()).toBeUndefined();
    const updateFormat = (eventFormat: object) => ({
      includeTransactions: {
        eventFormat,
        transactionShape: 'TRANSACTION_SHAPE_LEDGER_EFFECTS',
      },
    });
    expect(post.mock.lastCall?.[1]?.body.updateFormat).toEqual(
      updateFormat({
        verbose: true,
        filtersByParty: { successor: { cumulative }, [OPERATOR]: { cumulative } },
      }),
    );
    for (const kind of [{ CanReadAsAnyParty: { value: {} } }, { CanActAsAnyParty: { value: {} } }]) {
      listRights.mockResolvedValue({ rights: [{ kind }] });
      expect(await recover()).toBeUndefined();
      expect(post.mock.lastCall?.[1]?.body.updateFormat).toEqual(
        updateFormat({ verbose: true, filtersForAnyParty: { cumulative } }),
      );
    }
  });

  it('starts after the pruned range and finds an issuance that survived there', async () => {
    const { post } = ledger({ pruned: 105, pages: [page(105, 110, [transaction()])] });
    expect(await recover()).toEqual(expectedIssuance);
    expect(post.mock.calls[0]?.[1]).toMatchObject({ body: { beginOffsetExclusive: 105 } });
  });

  it('cannot prove non-execution once part of the range is pruned', async () => {
    ledger({ pruned: 105, pages: [page(105, 110)] });
    await expect(recover()).rejects.toMatchObject(unavailable);
    ledger({ pruned: 100, pages: [page(100, 110)] });
    expect(await recover()).toBeUndefined();
  });

  it.each<[string, LedgerState, number]>([
    ['a begin offset beyond the ledger end', { end: 99 }, 100],
    ['a negative begin offset', {}, -1],
    ['a fractional begin offset', {}, 100.5],
    ['a negative pruning offset', { pruned: -1 }, 100],
    ['a fractional pruning offset', { pruned: 100.5 }, 100],
    ['a page that starts elsewhere', { pages: [page(101, 110)] }, 100],
    ['a page that does not advance', { pages: [page(100, 100)] }, 100],
    ['a page that ends beyond the ledger end', { pages: [page(100, 111)] }, 100],
    ['a last page that stops short', { pages: [page(100, 105)] }, 100],
    ['a missing update entry', { pages: [{ ...page(100, 110), updates: [{}] }] }, 100],
    ['a page without an end offset', { pages: [{ lowestPageOffsetExclusive: 100, updates: [] }] }, 100],
  ])('refuses %s', async (_case, state, beginOffset) => {
    ledger(state);
    await expect(recover(beginOffset)).rejects.toMatchObject(unavailable);
  });

  it.each([{}, { UnknownUpdate: {} }])('cannot reissue after an unrecognized ledger update %o', async (update) => {
    const { submit } = ledger({ pages: [{ ...page(100, 110), updates: [{ update }] }] });
    await expect(issue()).rejects.toMatchObject(unavailable);
    expect(submit).not.toHaveBeenCalled();
  });

  it.each<[string, object[], string]>([
    ['a grant missing', [exercise('pool-a'), grant('pool-a')], 'Committed grants differ'],
    [
      'an exercise of another choice',
      [exercise('pool-a', { choice: 'VenueDelegation_Revoke' }), exercise('pool-b'), grant('pool-a'), grant('pool-b')],
      'Unexpected delegation exercise',
    ],
    [
      'an exercise by another party',
      [exercise('pool-a', { actingParties: ['mallory::1220'] }), exercise('pool-b'), grant('pool-a'), grant('pool-b')],
      'Unexpected delegation exercise',
    ],
    [
      'an exercise for another trader',
      [
        exercise('pool-a', { choiceArgument: { trader: 'mallory::1220' } }),
        exercise('pool-b'),
        grant('pool-a'),
        grant('pool-b'),
      ],
      'Unexpected delegation exercise',
    ],
    [
      'an exercise on another template',
      [exercise('pool-a', { templateId: 'dex:Pool:Pool' }), exercise('pool-b'), grant('pool-a'), grant('pool-b')],
      'Unexpected delegation exercise',
    ],
    [
      'a grant that no exercise returned',
      [exercise('pool-a'), exercise('pool-b', { exerciseResult: 'other-grant' }), grant('pool-a'), grant('pool-b')],
      'Grant contracts differ',
    ],
    ['grants without their exercises', [grant('pool-a'), grant('pool-b')], 'Grant contracts differ'],
  ])('rejects a committed transaction with %s', async (_case, events, message) => {
    ledger({ pages: [page(100, 110, [transaction(events)])] });
    await expect(recover()).rejects.toThrow(message);
    const { submit } = ledger({ pages: [page(100, 110, [transaction(events)])] });
    await expect(issue()).rejects.toThrow(message);
    expect(submit).not.toHaveBeenCalled();
  });

  it('ignores updates that are not transactions of this command', async () => {
    const updates = page(100, 110, [transaction(issuanceEvents(), 'another-command')]);
    const checkpoint = { update: { OffsetCheckpoint: { value: { offset: 105 } } } };
    ledger({ pages: [{ ...updates, updates: [...updates.updates, checkpoint] }] });
    expect(await recover()).toBeUndefined();
  });
});

describe('proving a venue-hosted party', () => {
  const proof: StoredPartyChallenge = {
    operator: OPERATOR,
    partyId: TRADER,
    nonce: 'one-time challenge',
    synchronizerId: 'sync',
    expiresAt: '2026-11-26T11:30:00.000Z',
    beginOffset: 40,
  };

  it('requires active hosting on the venue participant and checks the trusted package', async () => {
    vi.spyOn(catalogue.operatorLedger, 'primaryParty').mockResolvedValue(OPERATOR);
    vi.spyOn(catalogue.operatorLedger, 'ledgerEnd').mockResolvedValue(42);
    const synchronizer = vi.spyOn(catalogue, 'venueSynchronizer').mockResolvedValue(proof.synchronizerId);
    vi.spyOn(party, 'participantId').mockResolvedValue('venue');
    const registered = vi.spyOn(ledgerApi, 'packageRegistered').mockResolvedValue(true);
    const lookup = vi.spyOn(topology, 'effectiveParty').mockResolvedValue(
      v30.PartyToParticipant.create({
        party: TRADER,
        threshold: 1,
        participants: [{ participantUid: 'venue', permission: v30.Enums_ParticipantPermission.CONFIRMATION }],
      }),
    );
    const context = () => onboardingLedger.pingContext(TRADER);
    await expect(context()).resolves.toEqual({
      operator: OPERATOR,
      synchronizerId: proof.synchronizerId,
      beginOffset: 42,
    });
    expect(synchronizer).toHaveBeenCalledExactlyOnceWith(OPERATOR);
    expect(lookup).toHaveBeenCalledExactlyOnceWith(TRADER, proof.synchronizerId);
    expect(registered).toHaveBeenCalledExactlyOnceWith(catalogue.operatorLedger.api, ping.pingPackageId);

    const { SUBMISSION, CONFIRMATION, OBSERVATION } = v30.Enums_ParticipantPermission;
    const { ACTIVE, ONBOARDING } = v31.PartyToParticipant_HostingParticipant_HostingState;
    for (const permission of [SUBMISSION, CONFIRMATION]) {
      const host = { participantUid: 'venue', permission };
      for (const mapping of [
        v30.PartyToParticipant.create({ participants: [host] }),
        v31.PartyToParticipant.create({ participants: [{ ...host, state: ACTIVE }] }),
      ]) {
        lookup.mockResolvedValueOnce(mapping);
        await expect(context()).resolves.toMatchObject({ operator: OPERATOR });
      }
    }
    registered.mockResolvedValue(false);
    await expect(context()).rejects.toMatchObject({ status: 503, code: 'PARTY_PROOF_PACKAGE_UNAVAILABLE' });
    for (const participants of [
      undefined,
      [{ participantUid: 'other', permission: SUBMISSION }],
      [{ participantUid: 'venue', permission: CONFIRMATION, onboarding: {} }],
      [{ participantUid: 'venue', permission: OBSERVATION }],
      [{ participantUid: 'venue' }],
    ]) {
      lookup.mockResolvedValueOnce(participants && v30.PartyToParticipant.create({ party: TRADER, participants }));
      await expect(context()).rejects.toMatchObject({ status: 409, code: 'PARTY_NOT_LOCAL' });
    }
    for (const host of [
      { permission: CONFIRMATION, state: ONBOARDING },
      { permission: OBSERVATION, state: ACTIVE },
      { state: ACTIVE },
      { permission: SUBMISSION },
    ]) {
      lookup.mockResolvedValueOnce(
        v31.PartyToParticipant.create({ participants: [{ participantUid: 'venue', ...host }] }),
      );
      await expect(context()).rejects.toMatchObject({ status: 409, code: 'PARTY_NOT_LOCAL' });
    }
    const unavailable = new Error('Venue topology unavailable');
    lookup.mockRejectedValueOnce(unavailable);
    await expect(context()).rejects.toBe(unavailable);
  });

  it('distinguishes a verified Ping, a complete history without it, and unavailable ledger evidence', async () => {
    const find = vi.spyOn(ping, 'findPing').mockResolvedValue(true);
    const rights = vi
      .spyOn(ledgerApi, 'serviceUserRights')
      .mockResolvedValue([{ kind: { CanReadAs: { value: { party: OPERATOR } } } }]);
    const registered = vi.spyOn(ledgerApi, 'packageRegistered').mockResolvedValue(false);
    await expect(onboardingLedger.hasPing(proof)).resolves.toBe(true);
    expect(rights).not.toHaveBeenCalled();
    expect(registered).not.toHaveBeenCalled();
    expect(find).toHaveBeenCalledExactlyOnceWith(catalogue.operatorLedger, {
      initiator: TRADER,
      responder: OPERATOR,
      id: proof.nonce,
      synchronizerId: proof.synchronizerId,
      afterOffset: proof.beginOffset,
      recordedThrough: proof.expiresAt,
    });
    find.mockResolvedValue('incomplete');
    await expect(onboardingLedger.hasPing(proof)).rejects.toMatchObject({
      status: 503,
      code: 'PARTY_PROOF_HISTORY_UNAVAILABLE',
    });

    find.mockResolvedValue(false);
    await expect(onboardingLedger.hasPing(proof)).rejects.toMatchObject({
      status: 503,
      code: 'PARTY_PROOF_PACKAGE_UNAVAILABLE',
    });
    registered.mockResolvedValue(true);
    await expect(onboardingLedger.hasPing(proof)).resolves.toBe(false);
    rights.mockResolvedValue([{ kind: { CanReadAsAnyParty: { value: {} } } }]);
    await expect(onboardingLedger.hasPing(proof)).resolves.toBe(false);

    rights.mockResolvedValue([{ kind: { CanActAs: { value: { party: TRADER } } } }]);
    for (const result of [false, 'incomplete'] as const) {
      find.mockResolvedValue(result);
      await expect(onboardingLedger.hasPing(proof)).rejects.toMatchObject({
        status: 503,
        message: 'The service cannot read the operator’s Ping history',
      });
    }
    find.mockResolvedValue(false);
    rights.mockRejectedValueOnce(new Error('Rights service unavailable'));
    await expect(onboardingLedger.hasPing(proof)).rejects.toMatchObject({ status: 503 });
    find.mockRejectedValueOnce(new Error('Cannot access operator update stream'));
    await expect(onboardingLedger.hasPing(proof)).rejects.toMatchObject({ status: 503 });
  });

  it('requires a transfer of an approved pool in the same DVV snapshot before reopening a review', async () => {
    const successor = 'successor';
    const contract = (templateId: string, contractId: string, value: Record<string, unknown>) => ({
      templateId,
      contractId,
      value: { dvv: DVV, ...value },
      createdEventBlob: 'blob',
    });
    const delegation = (operator: string) =>
      contract(templates.delegation.id, 'delegation-' + operator, { venueOperator: operator });
    const config = (operator: string, id: string) =>
      contract(templates.config.id, id, { venueOperator: operator, poolCid: 'pool-a' });
    const token = { instrument: { id: 'TOKEN' } };
    const pool = contract(templates.pool.id, 'pool-a', { baseToken: token, quoteToken: token });
    const query = () => onboardingLedger.reviewTransferred(OPERATOR, successor, POOLS);
    const rights = vi
      .spyOn(ledgerApi, 'serviceUserRights')
      .mockResolvedValue([
        { kind: { CanActAs: { value: { party: successor } } } },
        { kind: { CanReadAs: { value: { party: DVV } } } },
      ]);
    const contracts = vi.spyOn(catalogue.operatorLedger, 'contracts');
    const original = [delegation(OPERATOR), config(OPERATOR, 'old-config')];
    const transferred = [delegation(successor), config(successor, 'new-config')];
    for (const [snapshot, expected] of [
      [[pool, ...original], false],
      [[pool, ...original, ...transferred], false],
      [[pool, ...transferred, config(successor, 'other-config')], false],
      [[pool, ...transferred, delegation('third'), config('third', 'third-config')], false],
      [[pool, ...transferred, delegation(successor)], false],
      [[pool, delegation(successor)], false],
      [[pool, ...transferred], true],
    ] as const) {
      contracts.mockResolvedValueOnce([...snapshot]);
      await expect(query()).resolves.toBe(expected);
    }
    rights.mockResolvedValue([]);
    await expect(query()).resolves.toBe(false);
    expect(contracts).toHaveBeenCalledTimes(7);
  });
});
