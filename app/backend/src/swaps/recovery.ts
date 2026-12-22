import * as api from '@canton-dex/shared';
import { toDisclosedContract } from '../canton/helpers.js';
import type { Caller } from '../iam/authentication.js';
import { requestLedger } from '../liquidity-requests/request-ledger.js';
import type { Db } from '../platform/database.js';
import { HttpError, NotFound } from '../platform/errors.js';
import { loadSynchronizerId } from '../venue/pools.js';
import { syncSwapHistory, type SwapHistory } from './discovery.js';
import { findOwnSwapLeg, saveRecoveryPreparation } from './store.js';
import * as ledger from './swap-ledger.js';
import { requireAccountParty } from '../onboarding/workflow.js';
import { isPastSwapDeadline } from './workflow.js';

/** How the leg was read: without a scan once its withdrawal is known, or after a scan that ran or failed. */
type SwapHistoryCheck =
  | { outcome: 'withdrawn' }
  | ({ outcome: 'scanned' } & SwapHistory)
  | { outcome: 'scan-failed'; cause: unknown };

/** The owner's leg, read again after a scan unless its withdrawal is known. Recovery needs no grant or onboarding. */
async function requireOwnSwapLeg(db: Db, trader: Caller, query: api.SwapRecoveryQuery, fresh = false) {
  const partyId = await requireAccountParty(db, trader);
  const recorded = await findOwnSwapLeg(db, partyId, query);
  if (recorded?.settlementResult?.outcome === 'settled') throw new HttpError(409, 'This swap has already settled');
  if (recorded?.withdrawalUpdateId) return { ...recorded, history: { outcome: 'withdrawn' } as const };
  const history: SwapHistoryCheck = await syncSwapHistory(db, fresh).then(
    (scan) => ({ outcome: 'scanned', ...scan }) as const,
    (cause: unknown) => ({ outcome: 'scan-failed', cause }) as const,
  );
  const row = await findOwnSwapLeg(db, partyId, query);
  if (row?.settlementResult?.outcome === 'settled') throw new HttpError(409, 'This swap has already settled');
  if (row) return { ...row, history };
  if (history.outcome === 'scan-failed')
    throw new HttpError(503, 'Swap history unavailable. Cannot verify this allocation.', undefined, history);
  throw new HttpError(404, 'Swap allocation not found for this account');
}

/** The DVV a scan of the leg's history read as, if one ran. */
const getScannedDvv = (history: SwapHistoryCheck) => (history.outcome === 'scanned' ? history.dvv : undefined);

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
    ledger.findRecoveryAllocation(row.cid, true, getScannedDvv(row.history)),
  ]);
  if (!event?.createdEventBlob) throw new HttpError(409, 'The allocation changed. Refresh swap activity.');
  return {
    ...query,
    synchronizerId: await loadSynchronizerId(),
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

/** Prepares the withdrawal of the leg once per signing window. */
export async function prepareSwapRecovery(
  db: Db,
  trader: Caller,
  query: api.SwapRecoveryQuery,
): Promise<api.SwapRecoveryPreparation> {
  const leg = await requireOwnSwapLeg(db, trader, query);
  const recovery = await loadRecoveryAllocation(leg, query);
  const { cid, preparation, partyId } = leg;
  const [commandId, signer] = await Promise.all([api.toSwapRecoveryCommandId(cid), ledger.loadRecoverySigner(partyId)]);
  const toPreparation = ({ preparedTransaction, hash, expiresAt }: api.SnapPreparation) => ({
    ...recovery,
    commandId,
    snap: { preparedTransaction, hash, expiresAt },
    signerFingerprint: signer.fingerprint,
    reportedAtMs: Date.now(),
  });
  if (preparation && !api.isPreparationExpired(preparation.expiresAt)) return toPreparation(preparation);
  const exercise = api.createAllocationWithdrawalExercise(recovery.allocationInterfaceId, cid, partyId);
  const command = {
    partyId,
    synchronizerId: recovery.synchronizerId,
    disclosedContracts: [recovery.disclosedContract],
  };
  const snap = await requestLedger.prepareSnapRequest(trader, command, exercise, { requestId: commandId });
  const saved = await saveRecoveryPreparation(db, partyId, query, snap);
  if (!saved) throw createAllocationWithdrawnError();
  return toPreparation(saved.preparation);
}

/**
 * Executes the signed withdrawal once its key is verified. Expired only after the synchronizer passed the signing window
 * and a scan that started afterwards still shows the allocation.
 */
export async function submitSwapRecovery(
  db: Db,
  trader: Caller,
  query: api.SwapRecoveryQuery,
  { signature }: api.LiquidityRequestSubmission,
): Promise<api.SwapRequestStatus> {
  const { cid, withdrawalUpdateId, preparation, partyId } = await requireOwnSwapLeg(db, trader, query);
  const requestId = await api.toSwapRecoveryCommandId(cid);
  if (withdrawalUpdateId) return { requestId, outcome: 'confirmed' };
  if (!preparation) throw new NotFound();
  let expired = false;
  let rejection;
  if (api.isPreparationExpired(preparation.expiresAt)) {
    expired = await isPastSwapDeadline(preparation.expiresAt);
  } else {
    const signer = await ledger.loadRecoverySigner(partyId);
    rejection = await ledger.executeSignedSwap(trader, signer, preparation, signature);
  }
  const latest = await requireOwnSwapLeg(db, trader, query, expired);
  if (latest.withdrawalUpdateId) return { requestId, outcome: 'confirmed' };
  if (rejection)
    throw new HttpError(409, 'Canton rejected this withdrawal. Refresh swap activity.', undefined, rejection);
  const { history } = latest;
  const expiryConfirmed =
    expired &&
    history.outcome === 'scanned' &&
    latest.preparation?.hash === preparation.hash &&
    (await ledger.findRecoveryAllocation(cid, false, history.dvv).then(Boolean, () => false));
  return { requestId, outcome: expiryConfirmed ? 'expired' : 'pending' };
}
