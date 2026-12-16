import * as api from '@canton-dex/shared';
import { getSingleProtocolSigningKey } from '@canton-dex/shared/topology';
import { Type } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import { loadDarManifest, requireNamedPackage } from '../canton/dar.js';
import {
  createCachedLoader,
  isContractEventsNotFound,
  ledgerTimeToleranceMs,
  signingWindowMs,
  toDisclosedContract,
  toLedgerRejection,
} from '../canton/helpers.js';
import { findActiveContractEvent } from '../canton/ledger.js';
import { computeSigningIdentity } from '../canton/party-topology.js';
import type { Caller } from '../iam/authentication.js';
import { requestLedger, type RequestPool } from '../liquidity-requests/request-ledger.js';
import type { VerifiedParty } from '../onboarding/workflow.js';
import { loadEffectiveParty, verifySignedHash } from '../onboarding/party-topology.js';
import { contractDarPath } from '../platform/config.js';
import { HttpError } from '../platform/errors.js';
import { getFactoryCids, loadSynchronizerId, loadVenueDvv, operatorLedger } from '../venue/pools.js';

export const maximumTtlMissingMessage = 'The allocation factory has no usable maximum TTL';

export const loadSwapAllocationInterface = createCachedLoader(async () => {
  const [name = '', ...qualifiedName] = api.ALLOCATION_INTERFACE_ID.slice(1).split(':');
  return requireNamedPackage(await loadDarManifest(contractDarPath), name).getTemplate(qualifiedName.join(':'));
});

const registryRules = Type.Object({
  config: Type.Object({ maxTTL: Type.Object({ microseconds: Type.String({ pattern: '^[1-9][0-9]{0,18}$' }) }) }),
});

/** Rounds the allocation factory's maximum TTL down from microseconds to whole milliseconds. */
async function loadSwapFactory(dvv: string, factoryCid: string, disclose: boolean) {
  const event = await findActiveContractEvent(operatorLedger.api, factoryCid, dvv, disclose).catch((error: unknown) => {
    if (!isContractEventsNotFound(error)) throw error;
    throw new HttpError(409, maximumTtlMissingMessage, undefined, { cause: error });
  });
  const rules = event?.createArgument;
  const ttlMs = Value.Check(registryRules, rules) ? Number(BigInt(rules.config.maxTTL.microseconds) / 1000n) : NaN;
  if (!event || !Number.isSafeInteger(ttlMs)) throw new HttpError(409, maximumTtlMissingMessage);
  return { event, ttlMs };
}

/** Read each registry once, even when both tokens use the same allocation factory. */
async function loadSwapFactories(pool: RequestPool, disclose: boolean) {
  const factoryCids = new Set(getFactoryCids(pool.config, ['base', 'quote'], ['allocationFactory']));
  const factories = await Promise.all([...factoryCids].map((id) => loadSwapFactory(pool.dvv, id, disclose)));
  const minDeadlineMs = signingWindowMs + ledgerTimeToleranceMs;
  const maxDeadlineMs = Math.min(...factories.map(({ ttlMs }) => ttlMs)) - ledgerTimeToleranceMs;
  if (maxDeadlineMs < minDeadlineMs) throw new HttpError(409, 'The allocation factories leave no time to settle');
  return { range: { minDeadlineMs, maxDeadlineMs }, events: factories.map(({ event }) => event) };
}

export async function loadSwapDeadlineRange(pool: RequestPool) {
  return (await loadSwapFactories(pool, false)).range;
}

export async function loadSwapSigningInputs(party: VerifiedParty, pool: RequestPool) {
  const { range, events } = await loadSwapFactories(pool, true);
  const command: api.LiquidityWalletCommand = {
    partyId: party.partyId,
    synchronizerId: await loadSynchronizerId(),
    grantTemplateId: pool.grant.templateId,
    grantContractId: pool.grant.contractId,
    configCid: pool.config.contractId,
    disclosedContracts: [pool.grant, pool.pool, pool.config, ...events].map(toDisclosedContract),
  };
  return { command, poolId: pool.pool.contractId, ...range };
}

export async function prepareSwap(
  trader: Caller,
  command: api.LiquidityWalletCommand,
  pool: RequestPool,
  terms: api.SwapTerms,
) {
  const instrument = api.getSwapInputInstrument(pool, terms.direction);
  const holdings = await requestLedger.listTraderHoldings(trader, command.partyId);
  const inputHoldingCid = api.findHolding(holdings, command.partyId, instrument, terms.amountIn);
  if (!inputHoldingCid)
    throw new HttpError(409, `This swap needs one available holding of at least ${terms.amountIn} ${instrument.id}`);
  const exercise = api.createSwapExercise(command, terms, inputHoldingCid);
  const snap = await requestLedger.prepareSnapRequest(trader, command, exercise, terms);
  return { inputHoldingCid, snap };
}

/** A verified party keeps its exit after pool access or onboarding approval is revoked. */
export async function loadRecoverySigner(partyId: string) {
  const mapping = await loadEffectiveParty(partyId, await loadSynchronizerId()).catch((cause: unknown) => {
    throw new HttpError(503, 'The venue cannot verify the allocation owner’s active signing key', undefined, { cause });
  });
  const key = mapping && getSingleProtocolSigningKey(mapping);
  if (!key) throw new HttpError(409, 'The allocation owner has no single active protocol signing key');
  const publicKey = Buffer.from(key).toString('base64');
  return { partyId, publicKey, fingerprint: (await computeSigningIdentity(publicKey)).fingerprint };
}

export async function findRecoveryAllocation(cid: string, disclose: boolean, knownDvv?: string) {
  const dvv = knownDvv ?? (await operatorLedger.loadPrimaryParty().then(loadVenueDvv));
  if (!dvv) throw new HttpError(503, 'The venue cannot read the allocation');
  return findActiveContractEvent(operatorLedger.api, cid, dvv, disclose).catch((cause: unknown) => {
    if (!isContractEventsNotFound(cause)) throw cause;
    return undefined;
  });
}

/**
 * Verifies the Snap signature and executes the transaction once. A lost reply is inconclusive, so only an explicit
 * rejection comes back, and it must be reconciled with the history before it reaches the trader.
 */
export async function executeSignedSwap(
  trader: Caller,
  signer: Pick<api.PartyTopology, 'partyId' | 'publicKey'>,
  snap: api.SnapPreparation,
  signature: string,
) {
  verifySignedHash(signer.publicKey, snap.hash, signature);
  return requestLedger.executeRequest(trader, signer, snap.preparedTransaction, signature).catch(toLedgerRejection);
}
