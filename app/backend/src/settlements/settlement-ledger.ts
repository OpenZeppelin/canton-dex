import { isContractEventsNotFound, requireText, toDisclosedContract } from '../canton/helpers.js';
import { findArchivedContractOffset, isContractAbsentAtOffset, type Contract } from '../canton/ledger.js';
import { SKIP_REASONS, type RecordedSkipReason, type RequestRejection } from '../platform/database.js';
import { loadPackages } from '../venue/packages.js';
import {
  getFactoryCids,
  listTokenDisclosures,
  listVenueContracts,
  loadVenueDvv,
  operatorLedger,
} from '../venue/pools.js';

export const CANCEL_REQUEST_CHOICE = 'VenueDelegation_CancelRequest';

/**
 * Reads the pool's reason for a skipped request. A reason from a newer pool package is recorded as `Unknown` and logged,
 * so the attempt still closes and the pool keeps settling while the backend catches up.
 */
export function parseSkipReason(value: unknown): RecordedSkipReason {
  const reason = SKIP_REASONS.find((known) => known === value);
  if (reason) return reason;
  console.error(`Unknown skip reason in settlement: ${String(value)}. Its funds return as a missed limit.`);
  return 'Unknown';
}

/** Requires exactly one match for a settlement dependency in the venue's active contracts. */
function requireSingleContract([contract, duplicate]: readonly Contract[]) {
  if (!contract || duplicate) throw new Error('Cannot identify a unique active contract for settlement');
  return contract;
}

/** Loads the operator's current delegation and the pool with its current configuration and pool state. */
export async function loadSettlementPool(operator: string, poolId: string) {
  const [dvv, { delegation, pool, config, state }] = await Promise.all([loadVenueDvv(operator), loadPackages()]);
  if (!dvv) throw new Error('The settlement operator lacks venue rights');
  const contracts = await listVenueContracts(dvv, [delegation, pool, config, state]);
  const delegated = contracts.filter(({ value }) => value.venueOperator === operator);
  const current = delegated.filter(({ value }) => value.poolCid === poolId);
  return {
    dvv,
    delegation,
    delegationCid: requireSingleContract(delegated.filter(({ templateId }) => templateId === delegation.id)).contractId,
    poolContract: requireSingleContract(contracts.filter((c) => c.templateId === pool.id && c.contractId === poolId)),
    configuration: requireSingleContract(current.filter(({ templateId }) => templateId === config.id)),
    poolState: requireSingleContract(current.filter(({ templateId }) => templateId === state.id)),
  };
}

export type SettlementPool = Awaited<ReturnType<typeof loadSettlementPool>>;

/**
 * Discloses the pool, its configuration, the allocation and settlement factories of the tokens the settlement moves
 * and the reserve holdings it spends.
 */
export async function listSettlementDisclosures(
  { dvv, poolContract, configuration, poolState }: SettlementPool,
  tokens: readonly ('base' | 'quote' | 'lp')[],
) {
  const disclosures = await listTokenDisclosures(
    dvv,
    [
      ...getFactoryCids(configuration.value, tokens, ['allocationFactory', 'settlementFactory']),
      requireText(poolState.value.baseHoldingCid),
      requireText(poolState.value.quoteHoldingCid),
    ],
    'The venue cannot disclose a token contract for settlement',
  );
  return [toDisclosedContract(poolContract), toDisclosedContract(configuration), ...disclosures];
}

/**
 * Returns the contract's archive offset or, if its events are unavailable, the offset of a stakeholder snapshot after
 * `beginOffset` that lacks it. The snapshot reads the template query, or every template without one. The engine must
 * check settlement history through that offset before recording a rejection.
 */
export async function findInactiveContract(
  dvv: string,
  beginOffset: number,
  contractId: string,
  loadTemplateQuery?: () => Promise<string | undefined>,
) {
  try {
    const ledgerOffset = await findArchivedContractOffset(operatorLedger.api, contractId, dvv);
    if (ledgerOffset !== undefined) return { ledgerOffset, archived: true };
  } catch (error) {
    if (!isContractEventsNotFound(error)) throw error;
    const ledgerOffset = await operatorLedger.loadLedgerEnd();
    if (
      ledgerOffset >= beginOffset &&
      (await isContractAbsentAtOffset(operatorLedger.api, dvv, contractId, ledgerOffset, await loadTemplateQuery?.()))
    )
      return { ledgerOffset, archived: false };
  }
}

/**
 * Returns the end of a request's grant: its archive, or its absence from a snapshot after `beginOffset` once its events
 * are pruned. A grant of an older package than the given template's is checked across every template.
 */
export async function findGrantRejection(
  dvv: string,
  beginOffset: number,
  contractId: string,
  grantTemplateId?: string,
): Promise<(RequestRejection & { outcome: 'grant-archived' | 'grant-inactive' }) | undefined> {
  const proof = await findInactiveContract(dvv, beginOffset, contractId, async () => {
    const { access } = await loadPackages();
    return grantTemplateId === undefined || grantTemplateId === access.id ? access.query : undefined;
  });
  if (proof)
    return {
      outcome: proof.archived ? 'grant-archived' : 'grant-inactive',
      contractId,
      ledgerOffset: proof.ledgerOffset,
    };
}
