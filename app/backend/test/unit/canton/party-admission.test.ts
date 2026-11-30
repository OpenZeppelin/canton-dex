import { v30_topology as v30, v31_topology as v31 } from '@canton-network/core-ledger-proto';
import { afterEach, expect, it, vi } from 'vitest';
import { pingPackageId } from '../../../src/canton/ping.js';
import { admitParty } from '../../../src/onboarding/party-admission.js';
import * as topology from '../../../src/onboarding/party-topology.js';
import * as manifests from '../../../src/venue/packages.js';
import * as venue from '../../../src/venue/pools.js';
import { templates, type ProviderRequest } from '../../integration/harness.js';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

const { CONFIRMATION, OBSERVATION, SUBMISSION } = v30.Enums_ParticipantPermission;
const host = (participantUid: string, permission = CONFIRMATION) => ({ participantUid, permission });
const trader = 'trader::test';
const synchronizerId = 'venue-sync';
const check = () => admitParty(trader, 'operator', synchronizerId, ['approved']);
const registryId = 'registry';
const dependencyId = 'registry-dependency';
const needed = [pingPackageId, templates.dexId, registryId, dependencyId];
const token = { allocationFactory: 'allocate', settlementFactory: 'settle' };

function setup(
  mapping: Awaited<ReturnType<typeof topology.effectiveParty>>,
  options: {
    factories?: Record<'base' | 'quote' | 'lp', typeof token>;
    requiredPackages?: string[];
    visible?: string[];
  } = {},
) {
  const { factories = { base: token, quote: token, lp: token }, requiredPackages = needed, visible } = options;
  const lookup = vi.spyOn(topology, 'effectiveParty').mockResolvedValue(mapping);
  const pool = {
    poolId: 'approved',
    pool: {},
    factories,
    dvv: 'dvv',
    configCid: 'config',
    delegationCid: 'delegation',
  };
  const catalogue = vi
    .spyOn(venue, 'delegatedPools')
    .mockResolvedValue([pool, { ...pool, poolId: 'other', factories: undefined }]);
  const dar = vi.spyOn(manifests, 'deployedDarPackages').mockResolvedValue(requiredPackages.slice(1));
  vi.spyOn(manifests, 'packages').mockResolvedValue(templates);
  const vet = vi.fn((participant: string) => ({
    vettedPackages: [
      { participantId: participant, synchronizerId, packages: requiredPackages.map((packageId) => ({ packageId })) },
    ],
  }));
  const request = vi
    .spyOn(venue.operatorLedger.provider, 'request')
    .mockImplementation(({ params }: ProviderRequest) => {
      switch (params.resource) {
        case '/v2/parties/participant-id':
          return Promise.resolve({ participantId: 'venue' });
        case '/v2/events/events-by-contract-id':
          expect(Object.keys(params.body.eventFormat.filtersByParty ?? {})).toEqual(['dvv']);
          if (visible && !visible.includes(params.body.contractId)) return Promise.resolve({});
          return Promise.resolve({
            created: {
              createdEvent: { contractId: params.body.contractId, templateId: `${registryId}:Registry:Factory` },
            },
          });
        case '/v2/package-vetting/list': {
          expect(params.body.packageMetadataFilter?.packageIds).toEqual(requiredPackages);
          const [participant] = params.body.topologyStateFilter?.participantIds ?? [];
          if (!participant) throw new Error('Expected one specified host');
          expect(params.body.topologyStateFilter).toEqual({
            synchronizerIds: [synchronizerId],
            participantIds: [participant],
          });
          return Promise.resolve(vet(participant));
        }
        default:
          throw new Error(`Unexpected ${params.resource}`);
      }
    });
  return { lookup, catalogue, dar, request, vet };
}

it('keeps a party hosted only at the venue on the local path', async () => {
  const { lookup, catalogue } = setup(v30.PartyToParticipant.create({ participants: [host('venue')], threshold: 1 }));
  await expect(check()).resolves.toBe('venue');
  expect(lookup).toHaveBeenCalledWith(trader, synchronizerId);
  expect(catalogue).not.toHaveBeenCalled();
});

it('checks remote co-hosts while classifying a confirming venue-hosted party as local', async () => {
  const { vet } = setup(v30.PartyToParticipant.create({ participants: [host('venue'), host('remote')], threshold: 2 }));
  await expect(check()).resolves.toBe('venue');
  expect(vet.mock.calls.map(([participant]) => participant)).toEqual(['venue', 'remote']);
  vet.mockImplementationOnce((participant) => ({
    vettedPackages: [
      { participantId: participant, synchronizerId, packages: needed.map((packageId) => ({ packageId })) },
    ],
  }));
  vet.mockReturnValueOnce({ vettedPackages: [] });
  await expect(check()).rejects.toMatchObject({ status: 409, code: 'PARTY_PACKAGES_MISSING' });
});

it('checks the approved pool factories and exact DAR packages for each active participant', async () => {
  const { dar, request, vet } = setup(
    v30.PartyToParticipant.create({
      participants: [host('remote', SUBMISSION), { ...host('joining'), onboarding: {} }, host('observer', OBSERVATION)],
      threshold: 1,
    }),
  );
  await expect(check()).resolves.toBe('remote');
  expect(dar).toHaveBeenCalledWith([templates.dexId, registryId]);
  expect(
    request.mock.calls.flatMap(([{ params }]) =>
      params.resource === '/v2/events/events-by-contract-id' ? [params.body.contractId] : [],
    ),
  ).toEqual(['allocate', 'settle']);
  expect(vet.mock.calls.map(([participant]) => participant)).toEqual(['venue', 'remote', 'observer']);
});

it('vets both issuers’ private factories using the disclosures for the current pool configuration', async () => {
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
  const mapping = v30.PartyToParticipant.create({ participants: [host('remote')], threshold: 1 });
  const requiredPackages = [...needed, baseId, quoteId];
  const { dar, request, vet } = setup(mapping, {
    factories: { base, quote, lp: token },
    requiredPackages,
    visible: Object.values(token),
  });

  await expect(check()).resolves.toBe('remote');
  expect(dar).toHaveBeenCalledWith([templates.dexId, baseId, quoteId, registryId]);
  expect(
    request.mock.calls.flatMap(([{ params }]) =>
      params.resource === '/v2/events/events-by-contract-id' ? [params.body.contractId] : [],
    ),
  ).toEqual(Object.values(token));
  expect(vet.mock.calls.map(([participant]) => participant)).toEqual(['venue', 'remote']);

  vi.stubEnv(
    'DEX_REGISTRY_FACTORY_DISCLOSURES',
    JSON.stringify(disclosures.filter(({ contractId }) => contractId !== base.allocationFactory)),
  );
  await expect(check()).rejects.toMatchObject({ status: 503 });
  expect(vet).toHaveBeenCalledTimes(2);
});

it('rejects a remote party when a registry dependency is no longer vetted on its host', async () => {
  const { vet } = setup(v30.PartyToParticipant.create({ participants: [host('remote')], threshold: 1 }));
  vet.mockImplementationOnce(() => ({
    vettedPackages: [{ participantId: 'venue', synchronizerId, packages: needed.map((packageId) => ({ packageId })) }],
  }));
  vet.mockImplementationOnce(() => ({
    vettedPackages: [
      {
        participantId: 'remote',
        synchronizerId,
        packages: needed.map((packageId) => ({
          packageId,
          ...(packageId === dependencyId ? { validUntilExclusive: '2000-01-01T00:00:00Z' } : {}),
        })),
      },
    ],
  }));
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
    v30.PartyToParticipant.create({ participants: [host('remote'), host('observer', OBSERVATION)], threshold: 2 }),
  ],
  [
    'the venue observes and a remote host confirms',
    v30.PartyToParticipant.create({ participants: [host('remote'), host('venue', OBSERVATION)], threshold: 1 }),
  ],
  [
    'hosting is freezing',
    v31.PartyToParticipant.create({
      participants: [
        { ...host('remote'), state: ACTIVE },
        { ...host('joining'), state: FREEZING },
      ],
      threshold: 1,
    }),
  ],
] as const)('rejects incompatible hosting when %s', async (_reason, mapping) => {
  const { catalogue } = setup(mapping);
  await expect(check()).rejects.toMatchObject({ status: 409, code: 'PARTY_UNREACHABLE' });
  expect(catalogue).not.toHaveBeenCalled();
});
