import {
  createSwapRecoveryExercise,
  isPreparationExpired,
  toSwapRecoveryCommandId,
  type LiquidityRequestStatus,
  type LiquidityRequestSubmission,
  type SnapSwapRecoveryPreparation,
  type SwapRecoveryQuery,
} from '@canton-dex/shared';
import { getSingleProtocolSigningKey } from '@canton-dex/shared/topology';
import { getLedgerErrorStatus, signingWindowMs } from '../canton/helpers.js';
import { prepareSubmission } from '../canton/interactive-submission.js';
import { createLedgerForCaller } from '../canton/ledger.js';
import type { Caller } from '../iam/authentication.js';
import { requestLedger } from '../liquidity-requests/request-ledger.js';
import { loadEffectiveParty, verifyPreparationSignature } from '../onboarding/party-topology.js';
import { ledgerApiUrl } from '../platform/config.js';
import type { Db } from '../platform/database.js';
import { HttpError, NotFound } from '../platform/errors.js';
import { saveRecoveryPreparation } from './store.js';
import { createAllocationWithdrawnError, loadRecoveryAllocation, requireOwnSwapLeg } from './workflow.js';

export async function prepareSnapSwapRecovery(
  db: Db,
  trader: Caller,
  query: SwapRecoveryQuery,
): Promise<SnapSwapRecoveryPreparation> {
  const leg = await requireOwnSwapLeg(db, trader, query, 'transaction');
  const recovery = await loadRecoveryAllocation(leg, query);
  const { cid, snap, partyId, synchronizerId } = leg;
  const commandId = await toSwapRecoveryCommandId(cid);
  if (snap && !isPreparationExpired(snap.expiresAt)) return { ...recovery, commandId, snap };
  const expiresAt = new Date(Date.now() + signingWindowMs).toISOString();
  const prepared = await prepareSubmission(
    createLedgerForCaller(ledgerApiUrl, trader.accessToken),
    { partyId, synchronizerId },
    [createSwapRecoveryExercise(recovery.allocationInterfaceId, cid, partyId)],
    [recovery.disclosedContract],
    expiresAt,
    commandId,
  );
  const saved = await saveRecoveryPreparation(db, partyId, query, { ...prepared, expiresAt });
  if (!saved) throw createAllocationWithdrawnError();
  return { ...recovery, commandId, snap: saved.snap };
}

/** A verified party keeps its exit after pool access or onboarding approval is revoked. */
async function loadRecoverySigner(partyId: string, synchronizerId: string) {
  const mapping = await loadEffectiveParty(partyId, synchronizerId).catch((cause: unknown) => {
    throw new HttpError(503, 'The venue cannot verify the allocation owner’s active signing key', undefined, { cause });
  });
  const key = mapping && getSingleProtocolSigningKey(mapping);
  if (!key) throw new HttpError(409, 'The allocation owner has no single active protocol signing key');
  return { wallet: 'snap' as const, partyId, synchronizerId, publicKey: Buffer.from(key).toString('base64') };
}

export async function submitSnapSwapRecovery(
  db: Db,
  trader: Caller,
  query: SwapRecoveryQuery,
  { signature }: LiquidityRequestSubmission,
): Promise<LiquidityRequestStatus> {
  const { cid, withdrawalUpdateId, snap, partyId, synchronizerId } = await requireOwnSwapLeg(
    db,
    trader,
    query,
    'transaction',
  );
  const requestId = await toSwapRecoveryCommandId(cid);
  if (withdrawalUpdateId) return { requestId, outcome: 'confirmed' };
  if (!snap) throw new NotFound();
  let expired = false;
  let failure: unknown;
  if (isPreparationExpired(snap.expiresAt)) {
    expired = await requestLedger.hasRecordedAfter(synchronizerId, snap.expiresAt).catch(() => false);
  } else {
    const party = await loadRecoverySigner(partyId, synchronizerId);
    verifyPreparationSignature(party.publicKey, snap.hash, signature);
    failure = await requestLedger
      .executeRequest(trader, party, snap.preparedTransaction, signature)
      .catch((cause: unknown) => cause);
  }
  const latest = await requireOwnSwapLeg(db, trader, query, expired ? 'hash' : undefined);
  if (latest.withdrawalUpdateId) return { requestId, outcome: 'confirmed' };
  if (getLedgerErrorStatus(failure) === 'INVALID_ARGUMENT')
    throw new HttpError(409, 'Canton rejected this withdrawal. Refresh swap activity.', undefined, { cause: failure });
  return { requestId, outcome: expired && latest.hash === snap.hash ? 'expired' : 'pending' };
}
