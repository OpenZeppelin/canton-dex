import { v30_topology as v30, v31_topology as v31 } from '@canton-network/core-ledger-proto';
import type { LedgerCommonSchemas } from '@canton-network/wallet-sdk';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as history from '../../../src/canton/history.js';
import * as ledgerApi from '../../../src/canton/ledger.js';
import type { ReadableParties, Transaction } from '../../../src/canton/ledger.js';
import * as party from '../../../src/canton/external-parties.js';
import * as ping from '../../../src/canton/ping.js';
import * as topology from '../../../src/onboarding/party-topology.js';
import { onboardingLedger } from '../../../src/onboarding/onboarding-ledger.js';
import * as packageManifest from '../../../src/venue/packages.js';
import * as catalogue from '../../../src/venue/pools.js';
import { createActAs, createReadAs } from '../../ledger-fixture.js';
import { venueTemplates } from '../../venue-fixture.js';

const OPERATOR = 'operator::1220';
const TRADER = 'dex_acme::1220ab';
const DVV = 'dvv::1220';
const COMMAND = 'command-1';
const POOLS = ['pool-a', 'pool-b'];
const unavailable = { status: 503, code: 'ISSUANCE_HISTORY_UNAVAILABLE' };

const createGrant = (poolId: string, changes: object = {}) => ({
  CreatedEvent: {
    templateId: venueTemplates.access.id,
    contractId: `${poolId}-grant`,
    signatories: [DVV],
    observers: [TRADER],
    createArgument: { dvv: DVV, trader: TRADER, poolCid: poolId },
    ...changes,
  },
});
const exercise = (poolId: string, changes: object = {}) => ({
  ExercisedEvent: {
    templateId: venueTemplates.delegation.id,
    contractId: 'delegation',
    choice: 'VenueDelegation_GrantPoolAccess',
    choiceArgument: { trader: TRADER, configCid: `${poolId}-config` },
    actingParties: [OPERATOR],
    exerciseResult: `${poolId}-grant`,
    ...changes,
  },
});
const createIssuanceEvents = (poolIds = POOLS) => poolIds.flatMap((poolId) => [exercise(poolId), createGrant(poolId)]);
const createTransaction = (events: object[] = createIssuanceEvents(), commandId = COMMAND) =>
  ({ commandId, updateId: 'update-1', events }) as unknown as Transaction;
const createDelegatedPools = (poolIds = POOLS, changes: object = {}) =>
  poolIds.map((poolId) => ({
    poolId,
    pool: {},
    factories: undefined,
    dvv: DVV,
    delegationCid: 'delegation',
    configCid: `${poolId}-config`,
    ...changes,
  }));

interface LedgerState {
  end?: number;
  histories?: Transaction[][];
  pools?: ReturnType<typeof createDelegatedPools> | null;
  submitted?: Transaction | Error;
}

function mockLedger({
  end = 110,
  histories = [],
  pools = createDelegatedPools(),
  submitted = createTransaction(),
}: LedgerState = {}) {
  const operator = catalogue.operatorLedger;
  const loadPrimaryParty = vi.spyOn(operator, 'loadPrimaryParty').mockResolvedValue(OPERATOR);
  const scan = vi.spyOn(history, 'scanHistory').mockResolvedValue({ outcome: 'absent', end });
  for (const entries of histories) {
    scan.mockImplementationOnce((_ledger, _offset, _readers, _templates, match) => {
      if (typeof match !== 'function') throw new Error('Expected an issuance history search');
      const result = entries.map(match).find((entry) => entry !== undefined);
      return Promise.resolve(result === undefined ? { outcome: 'absent', end } : { outcome: 'found', end, result });
    });
  }
  vi.spyOn(catalogue, 'listDelegatedPools').mockResolvedValue(pools);
  const submit = vi
    .spyOn(operator, 'submit')
    .mockImplementation(() => (submitted instanceof Error ? Promise.reject(submitted) : Promise.resolve(submitted)));
  return { scan, submit, primaryParty: loadPrimaryParty };
}

const issue = (beginOffset = 100, poolIds = POOLS, onHistoryChecked?: (offset: number) => Promise<void>) =>
  onboardingLedger.issue(
    { commandId: COMMAND, beginOffset, operator: OPERATOR, trader: TRADER, poolIds },
    onHistoryChecked,
  );
const recover = (beginOffset = 100) =>
  onboardingLedger.recover({ commandId: COMMAND, beginOffset, operator: OPERATOR, trader: TRADER, poolIds: POOLS });
const expectedIssuance = {
  updateId: 'update-1',
  grants: POOLS.map((poolId) => ({ issuer: DVV, poolId, contractId: `${poolId}-grant` })),
};

beforeEach(() => {
  vi.restoreAllMocks();
  vi.spyOn(packageManifest, 'loadPackages').mockResolvedValue(venueTemplates);
});

describe('issuing pool access', () => {
  it('submits one grant exercise per pool as the operator, reading as the DVV, deduplicated from the checked offset', async () => {
    const { submit, scan } = mockLedger();
    const checked = vi.fn(() => Promise.resolve());
    expect(await issue(100, POOLS, checked)).toEqual(expectedIssuance);
    expect(submit).toHaveBeenCalledExactlyOnceWith(
      [OPERATOR],
      [DVV],
      POOLS.map((poolId) => ({
        ExerciseCommand: {
          templateId: venueTemplates.delegation.id,
          contractId: 'delegation',
          choice: 'VenueDelegation_GrantPoolAccess',
          choiceArgument: { configCid: `${poolId}-config`, trader: TRADER },
        },
      })),
      { commandId: COMMAND, deduplicationOffset: 110 },
    );
    expect(checked).toHaveBeenCalledExactlyOnceWith(110);
    expect(scan).toHaveBeenCalledExactlyOnceWith(
      catalogue.operatorLedger,
      100,
      expect.any(Function) as object,
      [venueTemplates.delegation.query, venueTemplates.access.query],
      expect.any(Function) as object,
    );
  });

  it('deduplicates at the claimed offset without reporting a new checked offset', async () => {
    const { submit } = mockLedger({ end: 100 });
    const checked = vi.fn(() => Promise.resolve());
    expect(await issue(100, POOLS, checked)).toEqual(expectedIssuance);
    expect(checked).not.toHaveBeenCalled();
    expect(submit.mock.calls[0]?.[3]).toEqual({ commandId: COMMAND, deduplicationOffset: 100 });
  });

  it('returns a committed issuance from history without submitting again', async () => {
    const { submit } = mockLedger({
      histories: [[createTransaction([createGrant('x')], 'another-command'), createTransaction()]],
    });
    expect(await issue()).toEqual(expectedIssuance);
    expect(submit).not.toHaveBeenCalled();
  });

  it.each([[[]], [['pool-a', 'pool-a']]])('refuses the pool list %j', async (poolIds) => {
    const { submit } = mockLedger();
    await expect(issue(100, poolIds)).rejects.toThrow('Expected distinct approved pools');
    expect(submit).not.toHaveBeenCalled();
  });

  it.each([
    ['has no delegation', null],
    ['has no delegated pool', []],
    ['has only one of the approved pools', createDelegatedPools(['pool-a'])],
  ])('asks for a new review when the operator %s', async (_case, pools) => {
    const { submit } = mockLedger({ end: 100, pools });
    await expect(issue()).rejects.toMatchObject({ status: 409, code: 'REVIEW_AUTHORITY_CHANGED' });
    expect(submit).not.toHaveBeenCalled();
  });

  it('checks history once more before asking for a review, in case the old delegation committed first', async () => {
    const { submit } = mockLedger({ pools: null, histories: [[], [createTransaction()]] });
    expect(await issue()).toEqual(expectedIssuance);
    expect(submit).not.toHaveBeenCalled();
  });

  it('refuses to choose between two delegations for one pool', async () => {
    const { submit } = mockLedger({
      end: 100,
      pools: [...createDelegatedPools(), ...createDelegatedPools(['pool-a'], { delegationCid: 'second-delegation' })],
    });
    await expect(issue()).rejects.toMatchObject({ status: 503 });
    expect(submit).not.toHaveBeenCalled();
  });

  it('refuses to issue for a reviewer other than the operator this service signs as', async () => {
    const { submit, primaryParty } = mockLedger({ end: 100 });
    primaryParty.mockResolvedValue('successor::1220');
    await expect(issue()).rejects.toMatchObject({ status: 503, message: 'The reviewing operator is unavailable' });
    expect(submit).not.toHaveBeenCalled();
  });

  it.each<[string, Transaction, string]>([
    ['another command', createTransaction(createIssuanceEvents(), 'another-command'), 'Unexpected command'],
    ['a missing grant', createTransaction([createGrant('pool-a')]), 'Committed grants differ'],
    [
      'an extra grant',
      createTransaction([...createIssuanceEvents(), createGrant('pool-c')]),
      'Committed grants differ',
    ],
    [
      'a grant from another template',
      createTransaction([createGrant('pool-a'), createGrant('pool-b', { templateId: 'old:Pool:PoolAccess' })]),
      'Unexpected pool access',
    ],
    [
      'a grant for another trader',
      createTransaction([
        createGrant('pool-a'),
        createGrant('pool-b', { createArgument: { dvv: DVV, trader: 'mallory::1220', poolCid: 'pool-b' } }),
      ]),
      'Unexpected pool access',
    ],
    [
      'a grant the trader cannot see',
      createTransaction([createGrant('pool-a'), createGrant('pool-b', { observers: [] })]),
      'Unexpected pool access',
    ],
    [
      'a grant with a second signatory',
      createTransaction([createGrant('pool-a'), createGrant('pool-b', { signatories: [DVV, OPERATOR] })]),
      'Unexpected pool access',
    ],
    [
      'a grant signed by another DVV',
      createTransaction([
        createGrant('pool-a'),
        createGrant('pool-b', {
          signatories: ['other-dvv'],
          createArgument: { dvv: 'other-dvv', trader: TRADER, poolCid: 'pool-b' },
        }),
      ]),
      'signed by a different DVV',
    ],
    [
      'an archive',
      createTransaction([...createIssuanceEvents(), { ArchivedEvent: { contractId: 'pool-a-grant' } }]),
      'Unexpected archive',
    ],
    [
      'a payload that is not an object',
      createTransaction([createGrant('pool-a'), createGrant('pool-b', { createArgument: 'pool-b' })]),
      'Expected an object',
    ],
  ])('rejects a submit response with %s', async (_case, submitted, message) => {
    mockLedger({ end: 100, submitted });
    await expect(issue()).rejects.toThrow(message);
  });

  it('passes a submit failure through, leaving the outcome unknown', async () => {
    const failure = new Error('participant unavailable');
    mockLedger({ end: 100, submitted: failure });
    await expect(issue()).rejects.toBe(failure);
  });
});

describe('searching the ledger for an issuance', () => {
  const executeAs = (party: string) => ({ kind: { CanExecuteAs: { value: { party } } } });

  /** Gives the service user these rights and records the readers each history search asks for. */
  function mockRights(rights: LedgerCommonSchemas['Right'][]) {
    const { scan } = mockLedger();
    const readersUsed = vi.fn<(readers: ReadableParties) => void>();
    scan.mockImplementation(async (_ledger, _offset, loadReaders) => {
      readersUsed(await loadReaders());
      return { outcome: 'absent', end: 110 };
    });
    vi.spyOn(ledgerApi, 'listServiceUserRights').mockResolvedValue(rights);
    return readersUsed;
  }

  it('refuses to search when the service user can only execute', async () => {
    const readersUsed = mockRights([executeAs(OPERATOR), { kind: { CanExecuteAsAnyParty: { value: {} } } }]);
    await expect(recover()).rejects.toMatchObject(unavailable);
    expect(readersUsed).not.toHaveBeenCalled();
  });

  it.each<[string, LedgerCommonSchemas['Right'][], ReadableParties]>([
    [
      'the operator and the DVV',
      [createActAs(OPERATOR), createReadAs(DVV)],
      { scope: 'parties', parties: [OPERATOR, DVV] },
    ],
    [
      'a successor that reads as the operator',
      [executeAs('execute-only'), createActAs('successor'), createReadAs(OPERATOR)],
      { scope: 'parties', parties: ['successor', OPERATOR] },
    ],
    ['a reader of any party', [{ kind: { CanReadAsAnyParty: { value: {} } } }], { scope: 'any' }],
    ['an actor for any party', [{ kind: { CanActAsAnyParty: { value: {} } } }], { scope: 'any' }],
  ])('searches only the projections readable to %s', async (_case, rights, readers) => {
    const readersUsed = mockRights(rights);
    expect(await recover()).toBeUndefined();
    expect(readersUsed).toHaveBeenLastCalledWith(readers);
  });

  it('requires complete history before treating an issuance as absent or submitting again', async () => {
    const { scan, submit } = mockLedger();
    scan.mockResolvedValueOnce({ outcome: 'incomplete' }).mockResolvedValueOnce({ outcome: 'incomplete' });
    await expect(recover()).rejects.toMatchObject(unavailable);
    await expect(issue()).rejects.toMatchObject(unavailable);
    expect(submit).not.toHaveBeenCalled();
    await expect(recover()).resolves.toBeUndefined();
  });

  it.each<[string, object[], string]>([
    ['a grant missing', [exercise('pool-a'), createGrant('pool-a')], 'Committed grants differ'],
    [
      'an exercise of another choice',
      [
        exercise('pool-a', { choice: 'VenueDelegation_Revoke' }),
        exercise('pool-b'),
        createGrant('pool-a'),
        createGrant('pool-b'),
      ],
      'Unexpected delegation exercise',
    ],
    [
      'an exercise by another party',
      [
        exercise('pool-a', { actingParties: ['mallory::1220'] }),
        exercise('pool-b'),
        createGrant('pool-a'),
        createGrant('pool-b'),
      ],
      'Unexpected delegation exercise',
    ],
    [
      'an exercise for another trader',
      [
        exercise('pool-a', { choiceArgument: { trader: 'mallory::1220' } }),
        exercise('pool-b'),
        createGrant('pool-a'),
        createGrant('pool-b'),
      ],
      'Unexpected delegation exercise',
    ],
    [
      'an exercise on another template',
      [
        exercise('pool-a', { templateId: 'dex:Pool:Pool' }),
        exercise('pool-b'),
        createGrant('pool-a'),
        createGrant('pool-b'),
      ],
      'Unexpected delegation exercise',
    ],
    [
      'a grant that no exercise returned',
      [
        exercise('pool-a'),
        exercise('pool-b', { exerciseResult: 'other-grant' }),
        createGrant('pool-a'),
        createGrant('pool-b'),
      ],
      'Grant contracts differ',
    ],
    ['grants without their exercises', [createGrant('pool-a'), createGrant('pool-b')], 'Grant contracts differ'],
  ])('rejects a committed transaction with %s', async (_case, events, message) => {
    mockLedger({ histories: [[createTransaction(events)]] });
    await expect(recover()).rejects.toThrow(message);
    const { submit } = mockLedger({ histories: [[createTransaction(events)]] });
    await expect(issue()).rejects.toThrow(message);
    expect(submit).not.toHaveBeenCalled();
  });

  it('ignores transactions for another command', async () => {
    mockLedger({ histories: [[createTransaction(createIssuanceEvents(), 'another-command')]] });
    expect(await recover()).toBeUndefined();
  });
});

describe('proving a venue-hosted party', () => {
  const proof = {
    operator: OPERATOR,
    partyId: TRADER,
    nonce: 'one-time challenge',
    synchronizerId: 'sync',
    expiresAt: '2026-11-26T11:30:00.000Z',
    beginOffset: 40,
  };

  const { SUBMISSION, CONFIRMATION, OBSERVATION } = v30.Enums_ParticipantPermission;
  const { ACTIVE, ONBOARDING } = v31.PartyToParticipant_HostingParticipant_HostingState;
  const partyDetails = { party: TRADER, threshold: 1 };
  const createMapping30 = (host: Partial<v30.PartyToParticipant_HostingParticipant>) =>
    v30.PartyToParticipant.create({ ...partyDetails, participants: [{ participantUid: 'venue', ...host }] });
  const createMapping31 = (host: Partial<v31.PartyToParticipant_HostingParticipant>) =>
    v31.PartyToParticipant.create({ ...partyDetails, participants: [{ participantUid: 'venue', ...host }] });
  const admit = () => onboardingLedger.admitParty(proof, POOLS);

  /** The venue hosts the trader's party as a confirming participant until a test changes the lookup. */
  function mockVenueHosting() {
    vi.spyOn(catalogue.operatorLedger, 'loadPrimaryParty').mockResolvedValue(OPERATOR);
    vi.spyOn(catalogue.operatorLedger, 'loadLedgerEnd').mockResolvedValue(42);
    const synchronizer = vi.spyOn(catalogue, 'loadVenueSynchronizer').mockResolvedValue(proof.synchronizerId);
    vi.spyOn(party, 'loadParticipantId').mockResolvedValue('venue');
    const registered = vi.spyOn(ledgerApi, 'isPackageRegistered').mockResolvedValue(true);
    const lookup = vi
      .spyOn(topology, 'loadEffectiveParty')
      .mockResolvedValue(createMapping30({ permission: CONFIRMATION }));
    return { synchronizer, registered, lookup };
  }

  it.each([
    ['a version 30 host that may submit', createMapping30({ permission: SUBMISSION })],
    ['an active version 31 host that may submit', createMapping31({ permission: SUBMISSION, state: ACTIVE })],
    ['a version 30 host that may confirm', createMapping30({ permission: CONFIRMATION })],
    ['an active version 31 host that may confirm', createMapping31({ permission: CONFIRMATION, state: ACTIVE })],
  ])('admits a party the venue hosts as %s', async (_case, mapping) => {
    const { lookup } = mockVenueHosting();
    lookup.mockResolvedValueOnce(mapping);
    await expect(admit()).resolves.toEqual({ synchronizerId: proof.synchronizerId, hosting: 'venue' });
  });

  it.each([
    ['no mapping', undefined],
    ['a version 30 host that is still onboarding', createMapping30({ permission: CONFIRMATION, onboarding: {} })],
    ['a version 30 host that only observes', createMapping30({ permission: OBSERVATION })],
    ['a version 30 host without a permission', createMapping30({})],
    ['a version 31 host that is still onboarding', createMapping31({ permission: CONFIRMATION, state: ONBOARDING })],
    ['an active version 31 host that only observes', createMapping31({ permission: OBSERVATION, state: ACTIVE })],
    ['an active version 31 host without a permission', createMapping31({ state: ACTIVE })],
    ['a version 31 host without a state', createMapping31({ permission: SUBMISSION })],
  ])('answers PARTY_UNREACHABLE for %s', async (_case, mapping) => {
    const { lookup } = mockVenueHosting();
    lookup.mockResolvedValueOnce(mapping);
    await expect(admit()).rejects.toMatchObject({ status: 409, code: 'PARTY_UNREACHABLE' });
  });

  it('checks the trusted Ping package and the effective hosting on the venue synchronizer', async () => {
    const { synchronizer, registered, lookup } = mockVenueHosting();
    await expect(onboardingLedger.loadPingContext()).resolves.toEqual({
      operator: OPERATOR,
      beginOffset: 42,
    });
    expect(registered).toHaveBeenCalledExactlyOnceWith(catalogue.operatorLedger.api, ping.pingPackageId);

    await expect(admit()).resolves.toEqual({ synchronizerId: proof.synchronizerId, hosting: 'venue' });
    expect(synchronizer).toHaveBeenCalledWith(OPERATOR);
    expect(lookup).toHaveBeenCalledWith(TRADER, proof.synchronizerId);
    synchronizer.mockResolvedValueOnce('new-sync');
    await expect(admit()).rejects.toMatchObject({ status: 409, code: 'PARTY_CHALLENGE_REPLACED' });
    registered.mockResolvedValue(false);
    await expect(onboardingLedger.loadPingContext()).rejects.toMatchObject({
      status: 503,
      code: 'PARTY_PROOF_PACKAGE_UNAVAILABLE',
    });
    const unavailable = new Error('Venue topology unavailable');
    lookup.mockRejectedValueOnce(unavailable);
    await expect(admit()).rejects.toBe(unavailable);
  });

  it('distinguishes a verified Ping, a complete history without it, and unavailable ledger evidence', async () => {
    const verify = () => onboardingLedger.hasPing(proof);
    const find = vi.spyOn(ping, 'findPing').mockResolvedValue('found');
    const rights = vi.spyOn(ledgerApi, 'listServiceUserRights').mockResolvedValue([createReadAs(OPERATOR)]);
    const registered = vi.spyOn(ledgerApi, 'isPackageRegistered').mockResolvedValue(false);
    await expect(verify()).resolves.toBe(true);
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
    await expect(verify()).rejects.toMatchObject({ status: 503, code: 'PARTY_PROOF_HISTORY_UNAVAILABLE' });

    find.mockResolvedValue('absent');
    await expect(verify()).rejects.toMatchObject({ status: 503, code: 'PARTY_PROOF_PACKAGE_UNAVAILABLE' });
    registered.mockResolvedValue(true);
    await expect(verify()).resolves.toBe(false);
    rights.mockResolvedValue([{ kind: { CanReadAsAnyParty: { value: {} } } }]);
    await expect(verify()).resolves.toBe(false);

    rights.mockResolvedValue([createActAs(TRADER)]);
    rights.mockRejectedValueOnce(new Error('Rights service unavailable'));
    await expect(verify()).rejects.toMatchObject({ status: 503 });
    find.mockRejectedValueOnce(new Error('Cannot access operator update stream'));
    await expect(verify()).rejects.toMatchObject({ status: 503 });
  });

  it.each([
    ['a history without the Ping', 'absent'],
    ['an incomplete history', 'incomplete'],
  ] as const)('answers 503 for %s when the service cannot read as the operator', async (_case, result) => {
    vi.spyOn(ping, 'findPing').mockResolvedValue(result);
    vi.spyOn(ledgerApi, 'listServiceUserRights').mockResolvedValue([createActAs(TRADER)]);
    vi.spyOn(ledgerApi, 'isPackageRegistered').mockResolvedValue(true);
    await expect(onboardingLedger.hasPing(proof)).rejects.toMatchObject({
      status: 503,
      message: 'The service cannot read the operator’s Ping history',
    });
  });
});
