import { isDeepStrictEqual } from 'node:util';
import { HttpError } from '../platform/errors.js';
import { array, create, exercise, object, text, type JsonObject } from './ledger.js';
import { packages, type Packages } from './packages.js';
import { delegatedPools, operatorLedger } from './pools.js';

const grantChoice = 'VenueDelegation_GrantPoolAccess';

export interface Issuance {
  readonly updateId: string;
  readonly attestationId: string;
  readonly grants: { poolId: string; contractId: string; issuer: string }[];
}

export interface OnboardingLedger {
  /** Captures the offset preceding any submission of this command. */
  ledgerEnd(): Promise<number>;
  /** Finds a committed issuance without submitting a command. Undefined means the covered history contains none. */
  recover(commandId: string, beginOffset: number, operator: string, trader: string, poolIds: readonly string[]): Promise<Issuance | undefined>;
  /** Issues the KYC receipt and approved pool grants atomically, retaining the same command ID on retry. */
  issue(commandId: string, beginOffset: number, operator: string, trader: string, poolIds: readonly string[],
    onChecked?: (through: number) => Promise<void>): Promise<Issuance>;
}

function confirmed(tx: JsonObject, p: Packages, operator: string, trader: string, poolIds: readonly string[]): Issuance {
  const creates = array(tx.events).map(object).filter((event) => !event.ExercisedEvent).map((event) => object(event.CreatedEvent));
  const receipts = creates.filter((event) => event.templateId === p.attestation.id);
  const receipt = receipts[0];
  const payload = receipt && object(receipt.createArgument);
  const approved = [...poolIds].sort();
  if (receipts.length !== 1 || !receipt || !payload || payload.venueOperator !== operator || payload.trader !== trader
    || !Array.isArray(payload.pools) || !payload.pools.every((id: unknown) => typeof id === 'string')
    || !isDeepStrictEqual([...payload.pools].sort(), approved)
    || !isDeepStrictEqual(receipt.signatories, [operator]) || !isDeepStrictEqual(receipt.observers, [trader])) {
    // A legacy command may already have granted access without this package's receipt. Never submit those grants again.
    throw new HttpError(409, 'The committed transaction has no matching KYC receipt', 'ISSUANCE_RECEIPT_UNVERIFIED');
  }
  const grants = creates.filter((created) => created !== receipt).map((created) => {
    const grant = object(created.createArgument);
    const issuer = text(grant.dvv);
    if (created.templateId !== p.access.id || grant.trader !== trader || !isDeepStrictEqual(created.signatories, [issuer])
      || !array(created.observers).includes(trader)) throw new Error('Unexpected pool access in issuance transaction');
    return { issuer, poolId: text(grant.poolCid), contractId: text(created.contractId) };
  });
  if (!isDeepStrictEqual(grants.map((g) => g.poolId).sort(), approved)) {
    throw new Error('Committed grants differ from the approved pools');
  }
  return { updateId: text(tx.updateId), attestationId: text(receipt.contractId), grants };
}

function historyUnavailable(): HttpError {
  return new HttpError(503, 'The participant cannot verify the full issuance history', 'ISSUANCE_HISTORY_UNAVAILABLE');
}

/** The delegation exercise is visible to its controller even after a handover. DVV readers supply the grant projection. */
async function history(commandId: string, begin: number, operator: string, trader: string, pools: readonly string[], p: Packages) {
  const end = await operatorLedger.ledgerEnd();
  if (!Number.isSafeInteger(begin) || begin < 0 || begin > end) throw historyUnavailable();
  if (begin === end) return { end };
  const [pruning, readers] = await Promise.all([
    operatorLedger.provider.request({ method: 'ledgerApi', params: { requestMethod: 'get', resource: '/v2/state/latest-pruned-offsets' } }),
    (await operatorLedger.sdk()).party.list(),
  ]);
  const pruned: unknown = object(pruning).participantPrunedUpToInclusive ?? 0;
  if (typeof pruned !== 'number' || !Number.isSafeInteger(pruned) || pruned < 0) throw historyUnavailable();
  const cumulative = [p.attestation, p.delegation, p.access].map((template) => ({
    identifierFilter: { TemplateFilter: { value: { templateId: template.query } } },
  }));
  const filtersByParty = Object.fromEntries([operator, ...readers].map((party) => [party, { cumulative }]));
  let cursor = Math.max(begin, pruned);
  while (cursor < end) {
    const page = object(await operatorLedger.provider.request({ method: 'ledgerApi', params: {
      requestMethod: 'post', resource: '/v2/updates/get-updates-page', body: {
        beginOffsetExclusive: cursor, endOffsetInclusive: end, maxPageSize: 100,
        updateFormat: { includeTransactions: {
          eventFormat: { filtersByParty, verbose: true }, transactionShape: 'TRANSACTION_SHAPE_LEDGER_EFFECTS',
        } },
      },
    } }));
    const upper = page.highestPageOffsetInclusive;
    if (page.lowestPageOffsetExclusive !== cursor || typeof upper !== 'number' || !Number.isSafeInteger(upper)
      || upper <= cursor || upper > end || (!page.nextPageToken && upper !== end)) throw historyUnavailable();
    for (const entry of array(page.updates ?? [])) {
      const update = object(object(entry).update);
      if (!update.Transaction) continue;
      const tx = object(object(update.Transaction).value);
      if (tx.commandId !== commandId) continue;
      const result = confirmed(tx, p, operator, trader, pools);
      const effects = array(tx.events).map(object).filter((e) => e.ExercisedEvent).map((e) => object(e.ExercisedEvent));
      const granted = effects.map((e) => {
        if (e.templateId !== p.delegation.id || e.choice !== grantChoice || !isDeepStrictEqual(e.actingParties, [operator])
          || object(e.choiceArgument).trader !== trader) throw new Error('Unexpected delegation exercise in issuance history');
        return text(e.exerciseResult);
      });
      if (!isDeepStrictEqual(granted.sort(), result.grants.map((grant) => grant.contractId).sort())) {
        throw new Error('Grant contracts differ from the delegation exercise results');
      }
      return { end, result };
    }
    cursor = upper;
  }
  // A surviving update proves success. Missing events in a pruned range cannot prove non-execution.
  if (pruned > begin) throw historyUnavailable();
  return { end };
}

export const onboardingLedger: OnboardingLedger = {
  ledgerEnd: () => operatorLedger.ledgerEnd(),
  async recover(commandId, begin, operator, trader, poolIds) {
    return (await history(commandId, begin, operator, trader, poolIds, await packages())).result;
  },
  async issue(commandId, begin, operator, trader, poolIds, onChecked) {
    if (poolIds.length === 0 || new Set(poolIds).size !== poolIds.length) throw new Error('Expected distinct approved pools');
    const p = await packages();
    const recover = () => history(commandId, begin, operator, trader, poolIds, p);
    const previous = await recover();
    if (previous.result) return previous.result;
    const selected = (await delegatedPools(operator))?.filter((pool) => poolIds.includes(pool.poolId)) ?? [];
    if (new Set(selected.map((pool) => pool.poolId)).size !== selected.length) {
      throw new HttpError(503, 'The participant has multiple active authorities for an approved pool');
    }
    if (selected.length !== poolIds.length) {
      // The old delegation can have committed the grant immediately before the handover archived it.
      const { result } = await recover();
      if (result) return result;
      throw new HttpError(409, 'The venue operator must review the selected pools again', 'REVIEW_AUTHORITY_CHANGED');
    }
    if (await operatorLedger.primaryParty() !== operator) throw new HttpError(503, 'The reviewing operator is unavailable');
    const commands = [
      create(p.attestation, { venueOperator: operator, trader, pools: poolIds }),
      ...selected.map((pool) => exercise(p.delegation, pool.delegationCid, grantChoice, { configCid: pool.configCid, trader })),
    ];
    const dvvs = [...new Set(selected.map((pool) => pool.dvv))];
    // No matching command committed through this offset. Canton deduplicates anything still in flight after it.
    if (previous.end > begin) await onChecked?.(previous.end);
    const tx = await operatorLedger.submit([operator], dvvs, commands, { commandId, deduplicationOffset: previous.end });
    if (tx.commandId !== commandId) throw new Error('Unexpected command in issuance response');
    const result = confirmed(tx, p, operator, trader, poolIds);
    if (!result.grants.every((grant) => selected.some((pool) => pool.poolId === grant.poolId && pool.dvv === grant.issuer))) {
      throw new Error('The pool grant was signed by a different DVV');
    }
    return result;
  },
};
