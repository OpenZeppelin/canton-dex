import { isDeepStrictEqual } from 'node:util';
import { HttpError } from '../platform/errors.js';
import { array, create, exercise, object, text, type JsonObject } from './ledger.js';
import { packages, type Packages } from './packages.js';
import { delegatedPools, operatorLedger } from './pools.js';

export interface Issuance {
  readonly updateId: string;
  readonly attestationId: string;
  readonly grants: { poolId: string; contractId: string; issuer: string }[];
}

export interface OnboardingLedger {
  /** Captures the offset used for command deduplication and recovery. */
  ledgerEnd(): Promise<number>;
  /** Recovers or issues one receipt and all approved pool grants in a single transaction. */
  issue(commandId: string, beginOffset: number, operator: string, trader: string, poolIds: readonly string[]): Promise<Issuance>;
}

function confirmed(tx: JsonObject, p: Packages, operator: string, trader: string, poolIds: readonly string[]): Issuance {
  const events = array(tx.events).map((event) => object(object(event).CreatedEvent));
  const receipt = events.find((event) => event.templateId === p.attestation.id);
  if (!receipt || !isDeepStrictEqual(receipt.signatories, [operator]) || !array(receipt.observers).includes(trader)
    || !isDeepStrictEqual(receipt.createArgument, { venueOperator: operator, trader, pools: poolIds })) {
    throw new Error('Unexpected KYC attestation in issuance transaction');
  }
  const grants = events.filter((event) => event !== receipt).map((event) => {
    const grant = object(event.createArgument);
    const issuer = text(grant.dvv);
    if (event.templateId !== p.access.id || grant.trader !== trader || !isDeepStrictEqual(event.signatories, [issuer])
      || !array(event.observers).includes(trader)) throw new Error('Unexpected pool access in issuance transaction');
    return { issuer, poolId: text(grant.poolCid), contractId: text(event.contractId) };
  });
  if (!isDeepStrictEqual(grants.map((g) => g.poolId).sort(), [...poolIds].sort())) {
    throw new Error('Committed grants differ from the approved pools');
  }
  return { updateId: text(tx.updateId), attestationId: text(receipt.contractId), grants };
}

/** Reads a bounded ACS-delta history, including the DVV's view of the grant events. */
async function previousIssuance(commandId: string, beginOffset: number, p: Packages): Promise<JsonObject | undefined> {
  const end = await operatorLedger.ledgerEnd();
  if (beginOffset === end) return;
  const readers = await (await operatorLedger.sdk()).party.list();
  const cumulative = [p.attestation, p.access].map((template) => ({
    identifierFilter: { TemplateFilter: { value: { templateId: template.id } } },
  }));
  const filtersByParty = Object.fromEntries(readers.map((party) => [party, { cumulative }]));
  let cursor = beginOffset;
  while (cursor < end) {
    const page = object(await operatorLedger.provider.request({ method: 'ledgerApi', params: {
      requestMethod: 'post', resource: '/v2/updates/get-updates-page', body: {
        beginOffsetExclusive: cursor, endOffsetInclusive: end, maxPageSize: 100,
        updateFormat: { includeTransactions: {
          eventFormat: { filtersByParty, verbose: true }, transactionShape: 'TRANSACTION_SHAPE_ACS_DELTA',
        } },
      },
    } }));
    for (const entry of array(page.updates ?? [])) {
      const update = object(object(entry).update);
      if (!update.Transaction) continue;
      const tx = object(object(update.Transaction).value);
      if (tx.commandId === commandId) return tx;
    }
    if (!page.nextPageToken) return;
    const next = page.highestPageOffsetInclusive;
    if (typeof next !== 'number' || !Number.isSafeInteger(next) || next <= cursor || next > end) {
      throw new Error('Invalid issuance history page boundary');
    }
    cursor = next;
  }
}

export const onboardingLedger: OnboardingLedger = {
  ledgerEnd: () => operatorLedger.ledgerEnd(),
  async issue(commandId, beginOffset, operator, trader, poolIds) {
    if (poolIds.length === 0 || new Set(poolIds).size !== poolIds.length) throw new Error('Expected distinct approved pools');
    const p = await packages();
    const recover = () => previousIssuance(commandId, beginOffset, p);
    const previous = await recover();
    if (previous) return confirmed(previous, p, operator, trader, poolIds);

    const available = operator === await operatorLedger.primaryParty() ? await delegatedPools(operator) : [];
    const selected = available.filter((pool) => poolIds.includes(pool.poolId));
    if (!isDeepStrictEqual(selected.map((pool) => pool.poolId).sort(), [...poolIds].sort())) {
      // A handover can follow a committed submission whose HTTP response was lost.
      const committed = await recover();
      if (committed) return confirmed(committed, p, operator, trader, poolIds);
      throw new HttpError(409, 'The venue operator must review the selected pools again', 'REVIEW_AUTHORITY_CHANGED');
    }
    const commands = [create(p.attestation, { venueOperator: operator, trader, pools: poolIds }), ...selected.map((pool) =>
      exercise(p.delegation, pool.delegationCid, 'VenueDelegation_GrantPoolAccess', { configCid: pool.configCid, trader }))];
    const dvvs = [...new Set(selected.map((pool) => pool.dvv))];
    const tx = await operatorLedger.submit([operator], dvvs, commands, { commandId, deduplicationOffset: beginOffset });
    if (tx.commandId !== commandId) throw new Error('Unexpected command in issuance response');
    return confirmed(tx, p, operator, trader, poolIds);
  },
};
