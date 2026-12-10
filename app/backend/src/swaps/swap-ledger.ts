import type { DisclosedContract, LiquidityWalletCommand, PartyTopology, SwapTerms } from '@canton-dex/shared';
import { Type } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import { isContractEventsNotFound, signingWindowMs, toDisclosedContract } from '../canton/helpers.js';
import { executeSubmission, prepareSubmission } from '../canton/interactive-submission.js';
import { createLedgerForCaller, findActiveContractEvent, type Command } from '../canton/ledger.js';
import type { Caller } from '../iam/authentication.js';
import { getFactoryCids, requestLedger, type RequestPool } from '../liquidity-requests/request-ledger.js';
import { ledgerApiUrl } from '../platform/config.js';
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

export function createSwapCommand(
  party: Pick<PartyTopology, 'partyId' | 'synchronizerId'>,
  pool: RequestPool,
  factories: readonly DisclosedContract[],
): LiquidityWalletCommand {
  return {
    partyId: party.partyId,
    synchronizerId: party.synchronizerId,
    grantTemplateId: pool.grant.templateId,
    grantContractId: pool.grant.contractId,
    disclosedContracts: [...[pool.grant, pool.pool, pool.config].map(toDisclosedContract), ...factories],
    configCid: pool.config.contractId,
  };
}

export async function prepareSwapSubmission(
  trader: Caller,
  party: Pick<PartyTopology, 'partyId' | 'synchronizerId'>,
  command: LiquidityWalletCommand,
  exercise: Command,
  { requestId, settlementDeadline }: Pick<SwapTerms, 'requestId' | 'settlementDeadline'>,
) {
  const api = createLedgerForCaller(ledgerApiUrl, trader.accessToken);
  const expiresAt = new Date(Math.min(Date.now() + signingWindowMs, Date.parse(settlementDeadline))).toISOString();
  const snap = await prepareSubmission(api, party, [exercise], command.disclosedContracts, expiresAt, requestId);
  return { ...snap, expiresAt };
}

export function executeSwapSubmission(
  trader: Caller,
  party: Pick<PartyTopology, 'partyId' | 'publicKey'>,
  prepared: string,
  signature: string,
) {
  return executeSubmission(createLedgerForCaller(ledgerApiUrl, trader.accessToken), party, prepared, signature);
}

async function listMaximumTtlsMs(pool: RequestPool): Promise<number[]> {
  return (await listSwapFactories(pool, false)).map(({ ttlMs }) => ttlMs);
}

export const swapLedger = { findRequestPool: requestLedger.findRequestPool, listMaximumTtlsMs };
