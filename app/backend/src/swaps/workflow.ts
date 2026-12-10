import type { SwapSnapshot } from '@canton-dex/shared';
import { ledgerTimeToleranceMs, requireText, signingWindowMs, toDisclosedContract } from '../canton/helpers.js';
import type { Caller } from '../iam/authentication.js';
import { requireSigningParty } from '../liquidity-requests/workflow.js';
import type { Db } from '../platform/database.js';
import { AccessDenied, HttpError } from '../platform/errors.js';
import type { swapLedger } from './swap-ledger.js';

export type SwapServices = { readonly db: Db; readonly ledger: typeof swapLedger };

/** Checks the trader's grant and reads the reserves from the same ledger snapshot. Swap terms stay on the client. */
export async function loadSwapSnapshot(
  { db, ledger }: SwapServices,
  trader: Caller,
  poolId: string,
): Promise<SwapSnapshot> {
  const party = await requireSigningParty(db, trader);
  const pool = await ledger.findRequestPool(party.partyId, poolId);
  if (!pool) throw new AccessDenied();
  const ttlsMs = await ledger.listMaximumTtlsMs(pool);
  const minDeadlineMs = signingWindowMs + ledgerTimeToleranceMs;
  const maxDeadlineMs = Math.min(...ttlsMs) - ledgerTimeToleranceMs;
  if (maxDeadlineMs < minDeadlineMs) throw new HttpError(409, 'The allocation factories leave no time to settle');
  return {
    poolId,
    stateCid: pool.stateCid,
    disclosedState: toDisclosedContract(pool.state),
    baseReserve: pool.baseReserve,
    quoteReserve: pool.quoteReserve,
    baseDecimals: pool.baseDecimals,
    quoteDecimals: pool.quoteDecimals,
    feeBps: Number(requireText(pool.config.value.feeBps)),
    minDeadlineMs,
    maxDeadlineMs,
    reportedAtMs: Date.now(),
  };
}
