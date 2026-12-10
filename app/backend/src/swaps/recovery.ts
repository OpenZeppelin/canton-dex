import * as api from '@canton-dex/shared';
import { toDisclosedContract } from '../canton/helpers.js';
import type { Caller } from '../iam/authentication.js';
import type { Db, StoredSwapRecoveryPreparation } from '../platform/database.js';
import { HttpError, NotFound } from '../platform/errors.js';
import { operatorLedger } from '../venue/pools.js';
import { reconcileSwapRequests } from './discovery.js';
import { findOwnSwapLeg, saveRecoveryPreparation } from './store.js';
import * as ledger from './swap-ledger.js';
import { requireOwnerParty } from './workflow.js';

/** The owner's leg, read again after a scan unless its withdrawal is known. Recovery needs no grant or onboarding. */
async function requireOwnSwapLeg(db: Db, trader: Caller, query: api.SwapRecoveryQuery, fresh = false) {
  const partyId = await requireOwnerParty(db, trader);
  const recorded = await findOwnSwapLeg(db, partyId, query);
  if (recorded?.settlementResult?.outcome === 'settled') throw new HttpError(409, 'This swap has already settled');
  if (recorded?.withdrawalUpdateId) return { ...recorded, history: undefined };
  const history = await reconcileSwapRequests(db, fresh).catch((cause: unknown) => ({ cause }));
  const row = await findOwnSwapLeg(db, partyId, query);
  if (row?.settlementResult?.outcome === 'settled') throw new HttpError(409, 'This swap has already settled');
  if (row) return { ...row, history: 'cause' in history ? undefined : history };
  if ('cause' in history)
    throw new HttpError(503, 'Swap history unavailable. Cannot verify this allocation.', undefined, history);
  throw new HttpError(404, 'Swap allocation not found for this account');
}

const createAllocationWithdrawnError = () => new HttpError(409, 'This allocation has already been withdrawn');

async function loadRecoveryAllocation(
  row: Awaited<ReturnType<typeof requireOwnSwapLeg>>,
  query: api.SwapRecoveryQuery,
): Promise<api.SwapRecovery> {
  if (Date.parse(row.settlementDeadline) >= Date.now())
    throw new HttpError(409, 'You can withdraw this allocation after the settlement deadline');
  if (row.withdrawalUpdateId) throw createAllocationWithdrawnError();
  const [allocation, event] = await Promise.all([
    ledger.loadSwapAllocationInterface(),
    ledger.findRecoveryAllocation(row.cid, true, row.history?.dvv),
  ]);
  if (!event?.createdEventBlob) throw new HttpError(409, 'The allocation changed. Refresh swap activity.');
  return {
    ...query,
    synchronizerId: row.synchronizerId,
    allocationInterfaceId: allocation.id,
    disclosedContract: toDisclosedContract(event),
    reportedAtMs: Date.now(),
  };
}

export async function loadSwapRecovery(
  db: Db,
  trader: Caller,
  query: api.SwapRecoveryQuery,
): Promise<api.SwapRecovery> {
  return loadRecoveryAllocation(await requireOwnSwapLeg(db, trader, query), query);
}

export async function loadSwapRecoveryStatus(
  db: Db,
  trader: Caller,
  query: api.SwapRecoveryQuery,
): Promise<api.SwapRecoveryStatus> {
  const { cid, withdrawalUpdateId } = await requireOwnSwapLeg(db, trader, query);
  return { ...query, allocationCid: cid, outcome: withdrawalUpdateId ? 'confirmed' : 'pending' };
}

/** Prepares the withdrawal of the leg once per signing window, from the ledger end the venue observed before it. */
export async function prepareSwapRecovery(
  db: Db,
  trader: Caller,
  query: api.SwapRecoveryQuery,
): Promise<api.SwapRecoveryPreparation> {
  const leg = await requireOwnSwapLeg(db, trader, query);
  const recovery = await loadRecoveryAllocation(leg, query);
  const { cid, preparation, partyId, synchronizerId } = leg;
  const commandId = await api.toSwapRecoveryCommandId(cid);
  const toPreparation = ({ preparedTransaction, hash, expiresAt }: StoredSwapRecoveryPreparation) => ({
    ...recovery,
    commandId,
    snap: { preparedTransaction, hash, expiresAt },
    reportedAtMs: Date.now(),
  });
  if (preparation && !api.isPreparationExpired(preparation.expiresAt)) return toPreparation(preparation);
  const beginOffset = await operatorLedger.loadLedgerEnd().catch(() => undefined);
  const exercise = api.createSwapRecoveryExercise(recovery.allocationInterfaceId, cid, partyId);
  const command = { partyId, synchronizerId, disclosedContracts: [recovery.disclosedContract] };
  const snap = await ledger.prepareSwapSubmission(trader, command, exercise, commandId);
  const saved = await saveRecoveryPreparation(
    db,
    partyId,
    query,
    beginOffset === undefined ? snap : { ...snap, beginOffset },
  );
  if (!saved) throw createAllocationWithdrawnError();
  return toPreparation(saved.preparation);
}

/**
 * Executes the signed withdrawal once its key is verified. Expired only after the synchronizer passed the signing window
 * and a complete scan from before the preparation still shows the allocation.
 */
export async function submitSwapRecovery(
  db: Db,
  trader: Caller,
  query: api.SwapRecoveryQuery,
  { signature }: api.LiquidityRequestSubmission,
): Promise<api.LiquidityRequestStatus> {
  const { cid, withdrawalUpdateId, preparation, partyId, synchronizerId } = await requireOwnSwapLeg(db, trader, query);
  const requestId = await api.toSwapRecoveryCommandId(cid);
  if (withdrawalUpdateId) return { requestId, outcome: 'confirmed' };
  if (!preparation) throw new NotFound();
  let expired = false;
  let rejection;
  if (api.isPreparationExpired(preparation.expiresAt)) {
    expired = await ledger.isSwapRecordTimePast(synchronizerId, preparation.expiresAt);
  } else {
    const signer = await ledger.loadRecoverySigner(partyId, synchronizerId);
    ledger.verifySwapSignature(signer.publicKey, preparation.hash, signature);
    rejection = await ledger.executeSignedSwap(trader, signer, preparation, signature);
  }
  const latest = await requireOwnSwapLeg(db, trader, query, expired);
  if (latest.withdrawalUpdateId) return { requestId, outcome: 'confirmed' };
  if (rejection)
    throw new HttpError(409, 'Canton rejected this withdrawal. Refresh swap activity.', undefined, rejection);
  const expiryConfirmed =
    expired &&
    latest.history !== undefined &&
    preparation.beginOffset !== undefined &&
    latest.history.prunedThrough <= preparation.beginOffset &&
    latest.preparation?.hash === preparation.hash &&
    (await ledger.findRecoveryAllocation(cid, false, latest.history.dvv).then(Boolean, () => false));
  return { requestId, outcome: expiryConfirmed ? 'expired' : 'pending' };
}
