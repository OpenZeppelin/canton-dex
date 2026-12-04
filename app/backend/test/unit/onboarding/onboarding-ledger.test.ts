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

const createGrant = (poolId: string, changes: object = {}) => ({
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
const createIssuanceEvents = (poolIds = POOLS) => poolIds.flatMap((poolId) => [exercise(poolId), createGrant(poolId)]);
const createTransaction = (events: object[] = createIssuanceEvents(), commandId = COMMAND) =>
  ({ commandId, updateId: 'update-1', events }) as unknown as Transaction;
const createDelegated = (poolIds = POOLS, changes: object = {}) =>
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
  pools?: ReturnType<typeof createDelegated> | null;
  submitted?: Transaction | Error;
}

function mockLedger({
  end = 110,
  histories = [],
  pools = createDelegated(),
  submitted = createTransaction(),
}: LedgerState = {}) {
  const operator = catalogue.operatorLedger;
  const loadPrimaryParty = vi.spyOn(operator, 'loadPrimaryParty').mockResolvedValue(OPERATOR);
  const scan = vi.spyOn(history, 'scanHistory').mockResolvedValue({ outcome: 'absent', end });
  for (const entries of histories) {
    scan.mockImplementationOnce((_ledger, _offset, _readers, _templates, match) => {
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
  vi.spyOn(packageManifest, 'loadPackages').mockResolvedValue(templates);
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
          templateId: templates.delegation.id,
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
      [templates.delegation.query, templates.access.query],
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

  it('asks for a new review when the operator no longer has the delegation for every approved pool', async () => {
    for (const pools of [null, [], createDelegated(['pool-a'])]) {
      const { submit } = mockLedger({ end: 100, pools });
      await expect(issue()).rejects.toMatchObject({ status: 409, code: 'REVIEW_AUTHORITY_CHANGED' });
      expect(submit).not.toHaveBeenCalled();
    }
  });

  it('checks history once more before asking for a review, in case the old delegation committed first', async () => {
    const { submit } = mockLedger({ pools: null, histories: [[], [createTransaction()]] });
    expect(await issue()).toEqual(expectedIssuance);
    expect(submit).not.toHaveBeenCalled();
  });

  it('refuses to choose between two delegations for one pool', async () => {
    const { submit } = mockLedger({
      end: 100,
      pools: [...createDelegated(), ...createDelegated(['pool-a'], { delegationCid: 'second-delegation' })],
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
  it('uses only readable projections when rights change after a handover', async () => {
    const { scan } = mockLedger();
    const readersUsed = vi.fn<(readers: ReadableParties) => void>();
    scan.mockImplementation(async (_ledger, _offset, loadReaders) => {
      readersUsed(await loadReaders());
      return { outcome: 'absent', end: 110 };
    });
    const rights = vi.spyOn(ledgerApi, 'listServiceUserRights');
    const executeAs = (party: string) => ({ kind: { CanExecuteAs: { value: { party } } } });
    rights.mockResolvedValue([executeAs(OPERATOR), { kind: { CanExecuteAsAnyParty: { value: {} } } }]);
    await expect(recover()).rejects.toMatchObject(unavailable);
    expect(readersUsed).not.toHaveBeenCalled();

    const projections: [LedgerCommonSchemas['Right'][], ReadableParties][] = [
      [[createActAs(OPERATOR), createReadAs(DVV)], { scope: 'parties', parties: [OPERATOR, DVV] }],
      [
        [executeAs('execute-only'), createActAs('successor'), createReadAs(OPERATOR)],
        { scope: 'parties', parties: ['successor', OPERATOR] },
      ],
      [[{ kind: { CanReadAsAnyParty: { value: {} } } }], { scope: 'any' }],
      [[{ kind: { CanActAsAnyParty: { value: {} } } }], { scope: 'any' }],
    ];
    for (const [available, readers] of projections) {
      rights.mockResolvedValue(available);
      expect(await recover()).toBeUndefined();
      expect(readersUsed).toHaveBeenLastCalledWith(readers);
    }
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

  it('checks the trusted Ping package and the effective hosting on the venue synchronizer', async () => {
    const { SUBMISSION, CONFIRMATION, OBSERVATION } = v30.Enums_ParticipantPermission;
    const { ACTIVE, ONBOARDING } = v31.PartyToParticipant_HostingParticipant_HostingState;
    const partyDetails = { party: TRADER, threshold: 1 };
    const createMapping30 = (host: Partial<v30.PartyToParticipant_HostingParticipant>) =>
      v30.PartyToParticipant.create({ ...partyDetails, participants: [{ participantUid: 'venue', ...host }] });
    const createMapping31 = (host: Partial<v31.PartyToParticipant_HostingParticipant>) =>
      v31.PartyToParticipant.create({ ...partyDetails, participants: [{ participantUid: 'venue', ...host }] });
    vi.spyOn(catalogue.operatorLedger, 'loadPrimaryParty').mockResolvedValue(OPERATOR);
    vi.spyOn(catalogue.operatorLedger, 'loadLedgerEnd').mockResolvedValue(42);
    const synchronizer = vi.spyOn(catalogue, 'loadVenueSynchronizer').mockResolvedValue(proof.synchronizerId);
    vi.spyOn(party, 'loadParticipantId').mockResolvedValue('venue');
    const registered = vi.spyOn(ledgerApi, 'isPackageRegistered').mockResolvedValue(true);
    const lookup = vi
      .spyOn(topology, 'loadEffectiveParty')
      .mockResolvedValue(createMapping30({ permission: CONFIRMATION }));
    const admit = () => onboardingLedger.admitParty(proof, POOLS);
    await expect(onboardingLedger.loadPingContext()).resolves.toEqual({
      operator: OPERATOR,
      beginOffset: 42,
    });
    expect(registered).toHaveBeenCalledExactlyOnceWith(catalogue.operatorLedger.api, ping.pingPackageId);

    for (const permission of [SUBMISSION, CONFIRMATION]) {
      for (const mapping of [createMapping30({ permission }), createMapping31({ permission, state: ACTIVE })]) {
        lookup.mockResolvedValueOnce(mapping);
        await expect(admit()).resolves.toEqual({ synchronizerId: proof.synchronizerId, hosting: 'venue' });
      }
    }
    expect(synchronizer).toHaveBeenCalledWith(OPERATOR);
    expect(lookup).toHaveBeenCalledWith(TRADER, proof.synchronizerId);
    synchronizer.mockResolvedValueOnce('new-sync');
    await expect(admit()).rejects.toMatchObject({ status: 409, code: 'PARTY_CHALLENGE_REPLACED' });
    registered.mockResolvedValue(false);
    await expect(onboardingLedger.loadPingContext()).rejects.toMatchObject({
      status: 503,
      code: 'PARTY_PROOF_PACKAGE_UNAVAILABLE',
    });
    for (const mapping of [
      undefined,
      createMapping30({ permission: CONFIRMATION, onboarding: {} }),
      createMapping30({ permission: OBSERVATION }),
      createMapping30({}),
      createMapping31({ permission: CONFIRMATION, state: ONBOARDING }),
      createMapping31({ permission: OBSERVATION, state: ACTIVE }),
      createMapping31({ state: ACTIVE }),
      createMapping31({ permission: SUBMISSION }),
    ]) {
      lookup.mockResolvedValueOnce(mapping);
      await expect(admit()).rejects.toMatchObject({ status: 409, code: 'PARTY_UNREACHABLE' });
    }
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
    for (const result of ['absent', 'incomplete'] as const) {
      find.mockResolvedValue(result);
      await expect(verify()).rejects.toMatchObject({
        status: 503,
        message: 'The service cannot read the operator’s Ping history',
      });
    }
    find.mockResolvedValue('absent');
    rights.mockRejectedValueOnce(new Error('Rights service unavailable'));
    await expect(verify()).rejects.toMatchObject({ status: 503 });
    find.mockRejectedValueOnce(new Error('Cannot access operator update stream'));
    await expect(verify()).rejects.toMatchObject({ status: 503 });
  });
});
