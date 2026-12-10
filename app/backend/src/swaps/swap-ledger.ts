import { ALLOCATION_INTERFACE_ID, type LiquidityWalletCommand, type SwapTerms } from '@canton-dex/shared';
import { Type } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import { loadDarManifest, requireNamedPackage } from '../canton/dar.js';
import {
  createCachedLoader,
  isContractEventsNotFound,
  signingWindowMs,
  toDisclosedContract,
} from '../canton/helpers.js';
import { prepareSubmission } from '../canton/interactive-submission.js';
import { createLedgerForCaller, findActiveContractEvent, type Command } from '../canton/ledger.js';
import type { Caller } from '../iam/authentication.js';
import {
  getFactoryCids,
  requestLedger,
  type RequestPool,
  type SigningParty,
} from '../liquidity-requests/request-ledger.js';
import { contractDarPath, ledgerApiUrl } from '../platform/config.js';
import { HttpError } from '../platform/errors.js';
import { operatorLedger } from '../venue/pools.js';

export const maximumTtlMissingMessage = 'The allocation factory has no usable maximum TTL';

export const loadSwapAllocationInterface = createCachedLoader(async () => {
  const [name = '', ...qualifiedName] = ALLOCATION_INTERFACE_ID.slice(1).split(':');
  return requireNamedPackage(await loadDarManifest(contractDarPath), name).getTemplate(qualifiedName.join(':'));
});

const registryRules = Type.Object({
  config: Type.Object({ maxTTL: Type.Object({ microseconds: Type.String({ pattern: '^[1-9][0-9]{0,18}$' }) }) }),
});

/** Reads the allocation factory and rounds its maximum TTL down from microseconds to whole milliseconds. */
async function requireSwapFactory(dvv: string, factoryCid: string, includeBlob: boolean) {
  const event = await findActiveContractEvent(operatorLedger.api, factoryCid, dvv, includeBlob).catch(
    (error: unknown) => {
      if (!isContractEventsNotFound(error)) throw error;
      throw new HttpError(409, maximumTtlMissingMessage, undefined, { cause: error });
    },
  );
  const rules = event?.createArgument;
  const ttlMs = Value.Check(registryRules, rules) ? Number(BigInt(rules.config.maxTTL.microseconds) / 1000n) : NaN;
  if (!Number.isSafeInteger(ttlMs) || !event) throw new HttpError(409, maximumTtlMissingMessage);
  return { event, ttlMs };
}

/** Each distinct allocation factory the pool's base and quote tokens use. */
function listSwapFactories(pool: RequestPool, includeBlob: boolean) {
  const factoryCids = new Set(getFactoryCids(pool.config, ['base', 'quote'], ['allocationFactory']));
  return Promise.all([...factoryCids].map((id) => requireSwapFactory(pool.dvv, id, includeBlob)));
}

async function listMaximumTtlsMs(pool: RequestPool): Promise<number[]> {
  return (await listSwapFactories(pool, false)).map(({ ttlMs }) => ttlMs);
}

/** The trader's command on their grant, with the pool, configuration, grant and both allocation factories disclosed. */
export async function loadSwapCommand(party: SigningParty, pool: RequestPool) {
  const factories = await listSwapFactories(pool, true);
  const command: LiquidityWalletCommand = {
    partyId: party.partyId,
    synchronizerId: party.synchronizerId,
    grantTemplateId: pool.grant.templateId,
    grantContractId: pool.grant.contractId,
    disclosedContracts: [pool.grant, pool.pool, pool.config, ...factories.map(({ event }) => event)].map(
      toDisclosedContract,
    ),
    configCid: pool.config.contractId,
  };
  return { command, ttlsMs: factories.map(({ ttlMs }) => ttlMs) };
}

/** Prepares the swap for the Snap wallet, signable for the signing window and no later than the deadline. */
export async function prepareSnapSwapSubmission(
  trader: Caller,
  party: SigningParty,
  command: LiquidityWalletCommand,
  exercise: Command,
  { requestId, settlementDeadline }: SwapTerms,
) {
  const api = createLedgerForCaller(ledgerApiUrl, trader.accessToken);
  const expiresAt = new Date(Math.min(Date.now() + signingWindowMs, Date.parse(settlementDeadline))).toISOString();
  return {
    ...(await prepareSubmission(api, party, [exercise], command.disclosedContracts, expiresAt, requestId)),
    expiresAt,
  };
}

export const swapLedger = { findRequestPool: requestLedger.findRequestPool, listMaximumTtlsMs };
