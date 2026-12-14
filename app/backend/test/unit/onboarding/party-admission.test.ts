import { v30_topology as v30, v31_topology as v31 } from '@canton-network/core-ledger-proto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as parties from '../../../src/canton/external-parties.js';
import * as ledger from '../../../src/canton/ledger.js';
import { pingPackageId } from '../../../src/canton/ping.js';
import { admitParty } from '../../../src/onboarding/party-admission.js';
import * as topology from '../../../src/onboarding/party-topology.js';
import * as manifests from '../../../src/venue/packages.js';
import * as venue from '../../../src/venue/pools.js';
import { venueSynchronizerId as synchronizerId } from '../../venue-fixture.js';

beforeEach(() => {
  vi.spyOn(venue, 'loadSynchronizerId').mockResolvedValue(synchronizerId);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

const { CONFIRMATION, OBSERVATION, SUBMISSION } = v30.Enums_ParticipantPermission;
const createHost = (participantUid: string, permission = CONFIRMATION) => ({ participantUid, permission });
const trader = 'trader::test';
const check = () => admitParty(trader, 'operator', ['approved']);
const dexId = 'dex';
const registryId = 'registry';
const dependencyId = 'registry-dependency';
const needed = [pingPackageId, dexId, registryId, dependencyId];
const token = { allocationFactory: 'allocate', settlementFactory: 'settle' };

function setup(
  mapping: Awaited<ReturnType<typeof topology.loadEffectiveParty>>,
  factories = { base: token, quote: token, lp: token },
) {
  const lookup = vi.spyOn(topology, 'loadEffectiveParty').mockResolvedValue(mapping);
  const pool = {
    poolId: 'approved',
    pool: {},
    factories,
    dvv: 'dvv',
    configCid: 'config',
    delegationCid: 'delegation',
  };
  const catalogue = vi
    .spyOn(venue, 'listDelegatedPools')
    .mockResolvedValue([pool, { ...pool, poolId: 'other', factories: undefined }]);
  const dar = vi.spyOn(manifests, 'listDeployedDarPackages').mockResolvedValue(needed.slice(1));
  vi.spyOn(manifests, 'loadPackages').mockResolvedValue({ dexId } as manifests.Packages);
  vi.spyOn(parties, 'loadParticipantId').mockResolvedValue('venue');
  const packageFor = vi.spyOn(ledger, 'findActiveContractPackageId').mockResolvedValue(registryId);
  const missing = vi.spyOn(parties, 'listMissingVettedPackages').mockResolvedValue([]);
  return { lookup, catalogue, dar, packageFor, missing };
}

it('keeps a party hosted only at the venue on the local path', async () => {
  const { lookup, catalogue } = setup(
    v30.PartyToParticipant.create({ participants: [createHost('venue')], threshold: 1 }),
  );
  await expect(check()).resolves.toBe('venue');
  expect(lookup).toHaveBeenCalledWith(trader, synchronizerId);
  expect(catalogue).not.toHaveBeenCalled();
});

it('checks remote co-hosts while classifying a confirming venue-hosted party as local', async () => {
  const { missing } = setup(
    v30.PartyToParticipant.create({ participants: [createHost('venue'), createHost('remote')], threshold: 2 }),
  );
  await expect(check()).resolves.toBe('venue');
  expect(missing.mock.calls.map(([, participant]) => participant)).toEqual(['venue', 'remote']);
  missing.mockResolvedValueOnce([]).mockResolvedValueOnce(needed);
  await expect(check()).rejects.toMatchObject({ status: 409, code: 'PARTY_PACKAGES_MISSING' });
});

it('checks the approved pool factories and exact DAR packages for each active participant', async () => {
  const { dar, packageFor, missing } = setup(
    v30.PartyToParticipant.create({
      participants: [
        createHost('remote', SUBMISSION),
        { ...createHost('joining'), onboarding: {} },
        createHost('observer', OBSERVATION),
      ],
      threshold: 1,
    }),
  );
  await expect(check()).resolves.toBe('remote');
  const { api } = venue.operatorLedger;
  expect(dar).toHaveBeenCalledWith([dexId, registryId]);
  expect(packageFor.mock.calls).toEqual([
    [api, 'allocate', 'dvv'],
    [api, 'settle', 'dvv'],
  ]);
  expect(missing.mock.calls).toEqual(
    ['venue', 'remote', 'observer'].map((participant) => [api, participant, synchronizerId, needed]),
  );
});

it('vets private factories from each issuer using disclosures for the current pool configuration', async () => {
  const baseId = 'a'.repeat(64);
  const quoteId = 'b'.repeat(64);
  const staleId = 'c'.repeat(64);
  const base = { allocationFactory: 'base-allocate', settlementFactory: 'base-settle' };
  const quote = { allocationFactory: 'quote-allocate', settlementFactory: 'quote-settle' };
  const disclosures = [
    { contractId: 'old-base', templateId: `${staleId}:Rules:Factory` },
    ...Object.values(base).map((contractId) => ({ contractId, templateId: `${baseId}:Rules:Factory` })),
    ...Object.values(quote).map((contractId) => ({ contractId, templateId: `${quoteId}:Registry:Factory` })),
  ];
  vi.stubEnv('DEX_REGISTRY_FACTORY_DISCLOSURES', JSON.stringify(disclosures));
  const mapping = v30.PartyToParticipant.create({ participants: [createHost('remote')], threshold: 1 });
  const { dar, packageFor, missing } = setup(mapping, { base, quote, lp: token });
  const { api } = venue.operatorLedger;
  packageFor.mockImplementation((_api, contractId) =>
    Promise.resolve(Object.values(token).includes(contractId) ? registryId : undefined),
  );
  dar.mockResolvedValue([...needed.slice(1), baseId, quoteId]);

  await expect(check()).resolves.toBe('remote');
  expect(dar).toHaveBeenCalledWith([dexId, baseId, quoteId, registryId]);
  expect(packageFor.mock.calls).toEqual([
    [api, token.allocationFactory, 'dvv'],
    [api, token.settlementFactory, 'dvv'],
  ]);
  expect(missing.mock.calls).toEqual(
    ['venue', 'remote'].map((participant) => [api, participant, synchronizerId, [...needed, baseId, quoteId]]),
  );

  vi.stubEnv(
    'DEX_REGISTRY_FACTORY_DISCLOSURES',
    JSON.stringify(disclosures.filter(({ contractId }) => contractId !== base.allocationFactory)),
  );
  await expect(check()).rejects.toMatchObject({ status: 503 });
  expect(missing).toHaveBeenCalledTimes(2);
});

it('rejects a remote party when a registry dependency is missing from its host vetting', async () => {
  const { missing } = setup(v30.PartyToParticipant.create({ participants: [createHost('remote')], threshold: 1 }));
  missing.mockResolvedValueOnce([]).mockResolvedValueOnce([dependencyId]);
  const result = check();
  await expect(result).rejects.toMatchObject({
    status: 409,
    code: 'PARTY_PACKAGES_MISSING',
  });
  await expect(result).rejects.toThrow(dependencyId);
});

const { ACTIVE, FREEZING } = v31.PartyToParticipant_HostingParticipant_HostingState;
it.each([
  ['no mapping', undefined],
  [
    'below the confirmation threshold',
    v30.PartyToParticipant.create({
      participants: [createHost('remote'), createHost('observer', OBSERVATION)],
      threshold: 2,
    }),
  ],
  [
    'the venue observes and a remote host confirms',
    v30.PartyToParticipant.create({
      participants: [createHost('remote'), createHost('venue', OBSERVATION)],
      threshold: 1,
    }),
  ],
  [
    'hosting is freezing',
    v31.PartyToParticipant.create({
      participants: [
        { ...createHost('remote'), state: ACTIVE },
        { ...createHost('joining'), state: FREEZING },
      ],
      threshold: 1,
    }),
  ],
] as const)('rejects incompatible hosting when %s', async (_reason, mapping) => {
  const { catalogue } = setup(mapping);
  await expect(check()).rejects.toMatchObject({ status: 409, code: 'PARTY_UNREACHABLE' });
  expect(catalogue).not.toHaveBeenCalled();
});
