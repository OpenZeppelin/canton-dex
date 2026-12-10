import {
  createSwapRecoveryExercise,
  isPreparationExpired,
  toSwapRecoveryCommandId,
  type LiquidityRequestStatus,
  type LiquidityRequestSubmission,
  type SwapRecovery,
  type SwapRecoveryPreparation,
  type SwapRecoveryQuery,
  type SwapRecoveryStatus,
} from '@canton-dex/shared';
import { getSingleProtocolSigningKey } from '@canton-dex/shared/topology';
import {
  getLedgerErrorStatus,
  isContractEventsNotFound,
  signingWindowMs,
  toDisclosedContract,
} from '../canton/helpers.js';
import { prepareSubmission } from '../canton/interactive-submission.js';
import { createLedgerForCaller, findActiveContractEvent } from '../canton/ledger.js';
import type { Caller } from '../iam/authentication.js';
import { requestLedger } from '../liquidity-requests/request-ledger.js';
import { loadEffectiveParty } from '../onboarding/party-topology.js';
import { ledgerApiUrl } from '../platform/config.js';
import type { Db, StoredSwapRecoveryPreparation } from '../platform/database.js';
import { HttpError, NotFound } from '../platform/errors.js';
import { loadVenueDvv, operatorLedger } from '../venue/pools.js';
import { reconcileSwapRequests } from './discovery.js';
import { findOwnSwapLeg, saveRecoveryPreparation } from './store.js';
import { executeSwapSubmission, loadSwapAllocationInterface } from './swap-ledger.js';
import { verifySwapSignature } from './verify-swap-signature.js';
import { requireOwnerParty } from './workflow.js';

async function requireOwnSwapLeg(db: Db, trader: Caller, query: SwapRecoveryQuery, fresh = false) {
  const partyId = await requireOwnerParty(db, trader);
  const recorded = await findOwnSwapLeg(db, partyId, query);
  if (recorded?.withdrawalUpdateId) return { ...recorded, history: undefined };
  const history = await reconcileSwapRequests(db, fresh).catch((cause: unknown) => ({ cause }));
  const row = await findOwnSwapLeg(db, partyId, query);
  if (row) return { ...row, history: 'cause' in history ? undefined : history };
  if ('cause' in history)
    throw new HttpError(503, 'Swap history unavailable. Cannot verify this allocation.', undefined, history);
  throw new HttpError(404, 'Swap allocation not found for this account');
}

const createAllocationWithdrawnError = () => new HttpError(409, 'This allocation has already been withdrawn');

function findRecoveryAllocation(dvv: string, cid: string, includeDisclosure: boolean) {
  return findActiveContractEvent(operatorLedger.api, cid, dvv, includeDisclosure).catch((cause: unknown) => {
    if (!isContractEventsNotFound(cause)) throw cause;
    return undefined;
  });
}

async function loadRecoveryAllocation(
  row: Awaited<ReturnType<typeof requireOwnSwapLeg>>,
  query: SwapRecoveryQuery,
): Promise<SwapRecovery> {
  if (Date.parse(row.settlementDeadline) >= Date.now())
    throw new HttpError(409, 'You can withdraw this allocation after the settlement deadline');
  if (row.withdrawalUpdateId) throw createAllocationWithdrawnError();
  const [dvv, allocation] = await Promise.all([
    operatorLedger.loadPrimaryParty().then(loadVenueDvv),
    loadSwapAllocationInterface(),
  ]);
  if (!dvv) throw new HttpError(503, 'The venue cannot read the allocation');
  const event = await findRecoveryAllocation(dvv, row.cid, true);
  if (!event?.createdEventBlob) throw new HttpError(409, 'The allocation changed. Refresh swap activity.');
  return {
    ...query,
    synchronizerId: row.synchronizerId,
    allocationInterfaceId: allocation.id,
    disclosedContract: toDisclosedContract(event),
    reportedAtMs: Date.now(),
  };
}

export async function loadSwapRecovery(db: Db, trader: Caller, query: SwapRecoveryQuery): Promise<SwapRecovery> {
  return loadRecoveryAllocation(await requireOwnSwapLeg(db, trader, query), query);
}

export async function loadSwapRecoveryStatus(
  db: Db,
  trader: Caller,
  query: SwapRecoveryQuery,
): Promise<SwapRecoveryStatus> {
  const { cid, withdrawalUpdateId } = await requireOwnSwapLeg(db, trader, query);
  return { ...query, allocationCid: cid, outcome: withdrawalUpdateId ? 'confirmed' : 'pending' };
}

export async function prepareSwapRecovery(
  db: Db,
  trader: Caller,
  query: SwapRecoveryQuery,
): Promise<SwapRecoveryPreparation> {
  const leg = await requireOwnSwapLeg(db, trader, query);
  const recovery = await loadRecoveryAllocation(leg, query);
  const { cid, preparation, partyId, synchronizerId } = leg;
  const commandId = await toSwapRecoveryCommandId(cid);
  function toPreparation({
    preparedTransaction,
    hash,
    expiresAt,
  }: StoredSwapRecoveryPreparation): SwapRecoveryPreparation {
    return { ...recovery, commandId, snap: { preparedTransaction, hash, expiresAt }, reportedAtMs: Date.now() };
  }
  if (preparation && !isPreparationExpired(preparation.expiresAt)) return toPreparation(preparation);
  const beginOffset = await operatorLedger.loadLedgerEnd().catch(() => undefined);
  const expiresAt = new Date(Date.now() + signingWindowMs).toISOString();
  const prepared = await prepareSubmission(
    createLedgerForCaller(ledgerApiUrl, trader.accessToken),
    { partyId, synchronizerId },
    [createSwapRecoveryExercise(recovery.allocationInterfaceId, cid, partyId)],
    [recovery.disclosedContract],
    expiresAt,
    commandId,
  );
  const saved = await saveRecoveryPreparation(db, partyId, query, {
    ...prepared,
    expiresAt,
    ...(beginOffset !== undefined && { beginOffset }),
  });
  if (!saved) throw createAllocationWithdrawnError();
  return toPreparation(saved.preparation);
}

/** A verified party keeps its exit after pool access or onboarding approval is revoked. */
async function loadRecoverySigner(partyId: string, synchronizerId: string) {
  const mapping = await loadEffectiveParty(partyId, synchronizerId).catch((cause: unknown) => {
    throw new HttpError(503, 'The venue cannot verify the allocation owner’s active signing key', undefined, { cause });
  });
  const key = mapping && getSingleProtocolSigningKey(mapping);
  if (!key) throw new HttpError(409, 'The allocation owner has no single active protocol signing key');
  return { partyId, publicKey: Buffer.from(key).toString('base64') };
}

export async function submitSwapRecovery(
  db: Db,
  trader: Caller,
  query: SwapRecoveryQuery,
  { signature }: LiquidityRequestSubmission,
): Promise<LiquidityRequestStatus> {
  const { cid, withdrawalUpdateId, preparation, partyId, synchronizerId } = await requireOwnSwapLeg(db, trader, query);
  const requestId = await toSwapRecoveryCommandId(cid);
  if (withdrawalUpdateId) return { requestId, outcome: 'confirmed' };
  if (!preparation) throw new NotFound();
  let expired = false;
  let failure: unknown;
  if (isPreparationExpired(preparation.expiresAt)) {
    expired = await requestLedger.isRecordTimePast(synchronizerId, preparation.expiresAt).catch(() => false);
  } else {
    const party = await loadRecoverySigner(partyId, synchronizerId);
    verifySwapSignature(party.publicKey, preparation.hash, signature);
    failure = await executeSwapSubmission(trader, party, preparation.preparedTransaction, signature).catch(
      (cause: unknown) => cause,
    );
  }
  const latest = await requireOwnSwapLeg(db, trader, query, expired);
  if (latest.withdrawalUpdateId) return { requestId, outcome: 'confirmed' };
  if (getLedgerErrorStatus(failure) === 'INVALID_ARGUMENT')
    throw new HttpError(409, 'Canton rejected this withdrawal. Refresh swap activity.', undefined, { cause: failure });
  const expiryConfirmed =
    expired &&
    latest.history !== undefined &&
    preparation.beginOffset !== undefined &&
    latest.history.prunedThrough <= preparation.beginOffset &&
    latest.preparation?.hash === preparation.hash &&
    (await findRecoveryAllocation(latest.history.dvv, cid, false).then(Boolean, () => false));
  return { requestId, outcome: expiryConfirmed ? 'expired' : 'pending' };
}
