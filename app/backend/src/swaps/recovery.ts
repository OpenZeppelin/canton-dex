import {
  createSwapRecoveryExercise,
  isPreparationExpired,
  toSwapRecoveryCommandId,
  type LiquidityRequestStatus,
  type LiquidityRequestSubmission,
  type SwapRecoveryPreparation,
  type SwapRecoveryQuery,
} from '@canton-dex/shared';
import { getSingleProtocolSigningKey } from '@canton-dex/shared/topology';
import { getLedgerErrorStatus, signingWindowMs } from '../canton/helpers.js';
import { prepareSubmission } from '../canton/interactive-submission.js';
import { createLedgerForCaller } from '../canton/ledger.js';
import type { Caller } from '../iam/authentication.js';
import { requestLedger } from '../liquidity-requests/request-ledger.js';
import { loadEffectiveParty } from '../onboarding/party-topology.js';
import { ledgerApiUrl } from '../platform/config.js';
import type { Db } from '../platform/database.js';
import { HttpError, NotFound } from '../platform/errors.js';
import { saveRecoveryPreparation } from './store.js';
import { executeSwapSubmission } from './swap-ledger.js';
import { verifySwapSignature } from './verify-swap-signature.js';
import { createAllocationWithdrawnError, loadRecoveryAllocation, requireOwnSwapLeg } from './workflow.js';

export async function prepareSwapRecovery(
  db: Db,
  trader: Caller,
  query: SwapRecoveryQuery,
): Promise<SwapRecoveryPreparation> {
  const leg = await requireOwnSwapLeg(db, trader, query);
  const recovery = await loadRecoveryAllocation(leg, query);
  const { cid, preparation, partyId, synchronizerId } = leg;
  const commandId = await toSwapRecoveryCommandId(cid);
  if (preparation && !isPreparationExpired(preparation.expiresAt)) return { ...recovery, commandId, snap: preparation };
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
  return { ...recovery, commandId, snap: saved.preparation };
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
  const latest = await requireOwnSwapLeg(db, trader, query);
  if (latest.withdrawalUpdateId) return { requestId, outcome: 'confirmed' };
  if (getLedgerErrorStatus(failure) === 'INVALID_ARGUMENT')
    throw new HttpError(409, 'Canton rejected this withdrawal. Refresh swap activity.', undefined, { cause: failure });
  const expiryConfirmed = expired && latest.historyComplete && latest.preparation?.hash === preparation.hash;
  return { requestId, outcome: expiryConfirmed ? 'expired' : 'pending' };
}
