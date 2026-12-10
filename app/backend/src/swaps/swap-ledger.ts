import { Type } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import { isContractEventsNotFound } from '../canton/helpers.js';
import { findActiveContractEvent } from '../canton/ledger.js';
import { getFactoryCids, requestLedger, type RequestPool } from '../liquidity-requests/request-ledger.js';
import { HttpError } from '../platform/errors.js';
import { operatorLedger } from '../venue/pools.js';

export const maximumTtlMissingMessage = 'The allocation factory has no usable maximum TTL';

const registryRules = Type.Object({
  config: Type.Object({ maxTTL: Type.Object({ microseconds: Type.String({ pattern: '^[1-9][0-9]{0,18}$' }) }) }),
});

/** Rounds the allocation factory's maximum TTL down from microseconds to whole milliseconds. */
async function requireSwapFactory(dvv: string, factoryCid: string, includeBlob: boolean) {
  const event = await findActiveContractEvent(operatorLedger.api, factoryCid, dvv, includeBlob).catch(
    (error: unknown) => {
      if (!isContractEventsNotFound(error)) throw error;
      throw new HttpError(409, maximumTtlMissingMessage, undefined, { cause: error });
    },
  );
  const rules = event?.createArgument;
  const ttlMs = Value.Check(registryRules, rules) ? Number(BigInt(rules.config.maxTTL.microseconds) / 1000n) : NaN;
  if (!event || !Number.isSafeInteger(ttlMs)) throw new HttpError(409, maximumTtlMissingMessage);
  return { event, ttlMs };
}

export async function listSwapFactories(pool: RequestPool, includeBlob: boolean) {
  const factoryCids = new Set(getFactoryCids(pool.config, ['base', 'quote'], ['allocationFactory']));
  return Promise.all([...factoryCids].map((id) => requireSwapFactory(pool.dvv, id, includeBlob)));
}

async function listMaximumTtlsMs(pool: RequestPool): Promise<number[]> {
  return (await listSwapFactories(pool, false)).map(({ ttlMs }) => ttlMs);
}

export const swapLedger = { findRequestPool: requestLedger.findRequestPool, listMaximumTtlsMs };
