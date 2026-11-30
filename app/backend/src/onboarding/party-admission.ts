import { isHostActive } from '@canton-dex/shared/topology';
import { v30_topology as v30, v31_topology as v31 } from '@canton-network/core-ledger-proto';
import { missingVettedPackages, participantId } from '../canton/external-parties.js';
import { requireObject, requireText } from '../canton/ledger.js';
import { pingPackageId } from '../canton/ping.js';
import { HttpError } from '../platform/errors.js';
import { deployedDarPackages, packages } from '../venue/packages.js';
import { delegatedPools, operatorLedger } from '../venue/pools.js';
import { effectiveParty } from './party-topology.js';

async function factoryPackage(contractId: string, reader: string): Promise<string> {
  const { created, archived } = await operatorLedger.api.post('/v2/events/events-by-contract-id', {
    body: {
      contractId,
      eventFormat: {
        filtersByParty: { [reader]: { cumulative: [{ identifierFilter: { WildcardFilter: { value: {} } } }] } },
      },
    },
  });
  const event = created?.createdEvent;
  const packageId = event?.templateId.split(':')[0];
  if (archived || event?.contractId !== contractId || !packageId) {
    throw new HttpError(503, `The venue could not find an active registry factory for ${contractId}`);
  }
  return packageId;
}

async function remotePartyPackages(operator: string, poolIds: readonly string[]): Promise<string[]> {
  const [catalogue, { dexId }] = await Promise.all([delegatedPools(operator), packages()]);
  if (!catalogue) throw new HttpError(503, 'The venue cannot read the approved pool configuration');
  const byPool = Map.groupBy(catalogue, (pool) => pool.poolId);
  const factoryReaders = new Map<string, string>();
  for (const poolId of poolIds) {
    const [pool, ...duplicates] = byPool.get(poolId) ?? [];
    if (!pool) {
      throw new HttpError(409, 'The venue operator must review the selected pools again', 'REVIEW_AUTHORITY_CHANGED');
    }
    if (duplicates.length) {
      throw new HttpError(503, 'The participant has multiple active authorities for an approved pool');
    }
    const factories = requireObject(pool.factories);
    for (const token of [factories.base, factories.quote, factories.lp]) {
      const { allocationFactory, settlementFactory } = requireObject(token);
      factoryReaders.set(requireText(allocationFactory), pool.dvv);
      factoryReaders.set(requireText(settlementFactory), pool.dvv);
    }
  }
  const registries = await Promise.all([...factoryReaders].map(([id, reader]) => factoryPackage(id, reader)));
  const applicationPackages = await deployedDarPackages([...new Set([dexId, ...registries])]);
  return [...new Set([pingPackageId, ...applicationPackages])];
}

/** Classifies hosting and checks the required packages when another participant hosts the party. */
export async function admitParty(
  partyId: string,
  operator: string,
  synchronizerId: string,
  poolIds: readonly string[],
): Promise<'venue' | 'remote'> {
  const [venue, mapping] = await Promise.all([
    participantId(operatorLedger.api),
    effectiveParty(partyId, synchronizerId),
  ]);
  const active = mapping?.participants.filter(isHostActive) ?? [];
  const { CONFIRMATION, SUBMISSION } = v30.Enums_ParticipantPermission;
  const confirming = active.filter(({ permission }) => permission === CONFIRMATION || permission === SUBMISSION);
  const { FREEZING } = v31.PartyToParticipant_HostingParticipant_HostingState;
  const venueConfirms = confirming.some(({ participantUid }) => participantUid === venue);
  const remoteHosts = active.filter(({ participantUid }) => participantUid !== venue);
  const freezing = mapping?.participants.some((host) => 'state' in host && host.state === FREEZING);
  if (venueConfirms && !remoteHosts.length && !freezing) return 'venue';

  if (
    !mapping ||
    mapping.threshold < 1 ||
    confirming.length < mapping.threshold ||
    (!venueConfirms && active.length !== remoteHosts.length) ||
    freezing
  ) {
    throw new HttpError(
      409,
      'The party has no compatible active hosting on the venue synchronizer',
      'PARTY_UNREACHABLE',
    );
  }

  const required = await remotePartyPackages(operator, poolIds);
  const participants = [venue, ...new Set(remoteHosts.map(({ participantUid }) => participantUid))];
  await Promise.all(
    participants.map(async (host) => {
      const missing = await missingVettedPackages(operatorLedger.api, host, synchronizerId, required);
      if (missing.length) {
        throw new HttpError(
          409,
          `Participant ${host} must vet these required packages: ${missing.join(', ')}`,
          'PARTY_PACKAGES_MISSING',
        );
      }
    }),
  );
  return venueConfirms ? 'venue' : 'remote';
}
