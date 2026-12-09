import type { SwapSnapshot } from '@canton-dex/shared';
import { Type } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import {
  ledgerTimeToleranceMs,
  parseCantonError,
  requireObject,
  requireText,
  signingWindowMs,
  toDisclosedContract,
} from '../canton/helpers.js';
import { findActiveContractEvent } from '../canton/ledger.js';
import type { Caller } from '../iam/authentication.js';
import { requestLedger } from '../liquidity-requests/request-ledger.js';
import { requireSigningParty } from '../liquidity-requests/workflow.js';
import type { Db } from '../platform/database.js';
import { AccessDenied, HttpError } from '../platform/errors.js';
import { operatorLedger } from '../venue/pools.js';

const registryRules = Type.Object({
  config: Type.Object({ maxTTL: Type.Object({ microseconds: Type.String({ pattern: '^[1-9][0-9]{0,18}$' }) }) }),
});

/** Rounds the allocation factory's maximum TTL down from microseconds to whole milliseconds. */
async function loadMaximumTtlMs(dvv: string, factoryCid: string): Promise<number> {
  const event = await findActiveContractEvent(operatorLedger.api, factoryCid, dvv).catch((error: unknown) => {
    if (parseCantonError(error).code !== 'CONTRACT_EVENTS_NOT_FOUND') throw error;
    return undefined;
  });
  const rules = event?.createArgument;
  const ttlMs = Value.Check(registryRules, rules) ? Number(BigInt(rules.config.maxTTL.microseconds) / 1000n) : NaN;
  if (!Number.isSafeInteger(ttlMs)) throw new HttpError(409, 'The allocation factory has no usable maximum TTL');
  return ttlMs;
}

/** Checks the trader's grant and reads the reserves from the same ledger snapshot. Swap terms stay on the client. */
export async function loadSwapSnapshot(db: Db, trader: Caller, poolId: string): Promise<SwapSnapshot> {
  const party = await requireSigningParty(db, trader);
  const pool = await requestLedger.findRequestPool(party.partyId, poolId);
  if (!pool) throw new AccessDenied();
  const factories = requireObject(pool.config.value.factories);
  const factoryCids = [factories.base, factories.quote].map((leg) => requireText(requireObject(leg).allocationFactory));
  const ttls = await Promise.all([...new Set(factoryCids)].map((id) => loadMaximumTtlMs(pool.dvv, id)));
  const minDeadlineMs = signingWindowMs + ledgerTimeToleranceMs;
  const maxDeadlineMs = Math.min(...ttls) - ledgerTimeToleranceMs;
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
  };
}
