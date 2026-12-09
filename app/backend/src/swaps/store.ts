import type {
  PoolSummary,
  SnapPreparation,
  SwapRecoveryQuery,
  SnapSwapPreparation,
  SwapListQuery,
  SwapRequest,
  SwapRequestPage,
  SwapTerms,
} from '@canton-dex/shared';
import { toSwapSettlementId } from '@canton-dex/shared';
import { sql, type InferResult } from 'kysely';
import { PAGE_SIZE, getRequestSearchMatches } from '../liquidity-requests/store.js';
import type { Db } from '../platform/database.js';
import { createInvalidRequestCursorError } from '../platform/errors.js';
import { toIsoInstant } from '../platform/helpers.js';

/** PostgreSQL's bytea escape format keeps Daml Text, including NUL, in text and JSONB columns. */
function encodeSwapIdentifier(id: string): string {
  return id.replaceAll('\\', '\\\\').replaceAll('\0', '\\000');
}

function decodeSwapIdentifier(id: string): string {
  return id.replace(/\\(\\|000)/g, (escaped) => (escaped === '\\\\' ? '\\' : '\0'));
}

type CommittedSwapRequest = Omit<SwapRequest, 'inputReturned' | 'outputReleased'> & {
  updateId: string;
  ledgerOffset: number;
  nodeId: number;
  synchronizerId: string;
};

export function insertSwapRequest(db: Db, swap: CommittedSwapRequest) {
  return db
    .insertInto('swap_requests')
    .values({
      input_allocation: swap.inputAllocation,
      output_allocation: swap.outputAllocation,
      trader_party: swap.partyId,
      pool_id: swap.poolId,
      grant_id: swap.grantCid,
      terms: JSON.stringify({ ...swap.terms, requestId: encodeSwapIdentifier(swap.terms.requestId) }),
      swap_id: encodeSwapIdentifier(swap.swapId),
      update_id: swap.updateId,
      ledger_offset: String(swap.ledgerOffset),
      node_id: swap.nodeId,
      synchronizer_id: swap.synchronizerId,
      created_at: swap.createdAt,
    })
    .onConflict((c) => c.columns(['update_id', 'node_id']).doNothing())
    .execute();
}

export async function markSwapAllocationWithdrawn(db: Db, partyId: string, allocationCid: string, updateId: string) {
  for (const leg of ['input', 'output'] as const) {
    await db
      .updateTable('swap_requests')
      .set({ [`${leg}_withdrawal_update_id`]: updateId })
      .where(`${leg}_allocation`, '=', allocationCid)
      .where('trader_party', '=', partyId)
      .execute();
  }
}

export async function loadSwapHistoryOffset(db: Db, dvv: string) {
  const cursor = await db
    .selectFrom('swap_history_cursors')
    .select('ledger_offset')
    .where('dvv', '=', dvv)
    .executeTakeFirst();
  return Number(cursor?.ledger_offset ?? 0);
}

export function saveSwapHistoryPage(
  db: Db,
  dvv: string,
  begin: number,
  end: number,
  saveTransactions: (trx: Db) => Promise<void>,
) {
  return db.transaction().execute(async (trx) => {
    const checkpoint = await trx
      .insertInto('swap_history_cursors')
      .values({ dvv, ledger_offset: String(end) })
      .onConflict((c) =>
        c
          .column('dvv')
          .doUpdateSet({ ledger_offset: String(end) })
          .where('swap_history_cursors.ledger_offset', '>=', String(begin))
          .where('swap_history_cursors.ledger_offset', '<', String(end)),
      )
      .executeTakeFirst();
    if (checkpoint.numInsertedOrUpdatedRows === 1n) await saveTransactions(trx);
  });
}

export type RecoveryPreparationField = 'transaction' | 'hash';

export function findOwnSwapLeg(
  db: Db,
  partyId: string,
  { inputAllocation, leg }: SwapRecoveryQuery,
  preparation?: RecoveryPreparationField,
) {
  const snap = `${leg}_recovery_preparation` as const;
  return db
    .selectFrom('swap_requests')
    .select([
      'trader_party as partyId',
      'synchronizer_id as synchronizerId',
      `${leg}_allocation as cid`,
      `${leg}_withdrawal_update_id as withdrawalUpdateId`,
      sql<string>`terms->>'settlementDeadline'`.as('settlementDeadline'),
    ])
    .$if(preparation === 'transaction', (query) => query.select(`${snap} as snap`))
    .$if(preparation === 'hash', (query) => query.select(sql<string | null>`${sql.ref(snap)}->>'hash'`.as('hash')))
    .where('trader_party', '=', partyId)
    .where('input_allocation', '=', inputAllocation)
    .executeTakeFirst();
}

/** Concurrent prepares for a leg receive the same signable hash until its record time expires. */
export function saveRecoveryPreparation(db: Db, partyId: string, query: SwapRecoveryQuery, snap: SnapPreparation) {
  const column = `${query.leg}_recovery_preparation` as const;
  const prior = sql.ref(column);
  return db
    .updateTable('swap_requests')
    .where('trader_party', '=', partyId)
    .where('input_allocation', '=', query.inputAllocation)
    .where(`${query.leg}_withdrawal_update_id`, 'is', null)
    .set({
      [column]: sql`case when (${prior}->>'expiresAt')::timestamptz > clock_timestamp()
      then ${prior} else ${JSON.stringify(snap)}::jsonb end`,
    })
    .returning(sql<SnapPreparation>`${prior}`.as('snap'))
    .executeTakeFirst();
}

export async function loadSwapRequestPage(
  db: Db,
  scope: { partyId: string } | { pools: readonly PoolSummary[] },
  { cursor, search }: SwapListQuery,
): Promise<SwapRequestPage> {
  const pools = 'pools' in scope ? scope.pools : [];
  const visibility =
    'partyId' in scope
      ? sql<boolean>`trader_party = ${scope.partyId}`
      : sql<boolean>`pool_id = any(${pools.map(({ poolId }) => poolId)}::text[])`;
  let requests = db.selectFrom('swap_requests').where(visibility);
  const term = search?.trim();
  if (term) {
    const columns = 'partyId' in scope ? ['pool_id'] : ['pool_id', 'trader_party'];
    const matches = getRequestSearchMatches(term.toLowerCase(), pools, columns);
    matches.push(
      sql<boolean>`position(convert_to(lower(${term}::text), 'UTF8') in decode(lower(swap_id), 'escape')) > 0`,
    );
    requests = requests.where((eb) => eb.or(matches));
  }
  if (cursor) {
    const boundary = await requests
      .select(['ledger_offset', 'node_id'])
      .where('input_allocation', '=', cursor)
      .executeTakeFirst();
    if (!boundary) throw createInvalidRequestCursorError();
    requests = requests.where(
      sql<boolean>`(ledger_offset, node_id) < (${boundary.ledger_offset}, ${boundary.node_id})`,
    );
  }
  const rows = await requests
    .select([
      'input_allocation as inputAllocation',
      'output_allocation as outputAllocation',
      'trader_party as partyId',
      'pool_id as poolId',
      'grant_id as grantCid',
      'swap_id as swapId',
      'terms',
      'created_at as createdAt',
      sql<boolean>`input_withdrawal_update_id IS NOT NULL`.as('inputReturned'),
      sql<boolean>`output_withdrawal_update_id IS NOT NULL`.as('outputReleased'),
    ])
    .orderBy('ledger_offset', 'desc')
    .orderBy('node_id', 'desc')
    .limit(PAGE_SIZE + 1)
    .execute();
  const items = rows.slice(0, PAGE_SIZE).map((row) => ({
    ...row,
    swapId: decodeSwapIdentifier(row.swapId),
    terms: { ...row.terms, requestId: decodeSwapIdentifier(row.terms.requestId) },
    createdAt: toIsoInstant(row.createdAt),
  }));
  return { items, nextCursor: rows.length > PAGE_SIZE ? (items.at(-1)?.inputAllocation ?? null) : null };
}

export type SwapIntentKey = { partyId: string; grantCid: string; requestId: string };

export function selectCommittedSwap(db: Db, { partyId, grantCid, requestId }: SwapIntentKey) {
  return db
    .selectFrom('swap_requests')
    .select('input_allocation')
    .where('trader_party', '=', partyId)
    .where('grant_id', '=', grantCid)
    .where(sql<boolean>`lower(terms->>'requestId') = ${requestId.toLowerCase()}`);
}

/** Several external pairs can share a request ID. Prefer the one with the Snap wallet's signed terms. */
export function selectSwapConfirmation(db: Db, intent: SwapIntentKey, terms?: SwapTerms | null) {
  const matches = terms ? sql<boolean>`swap_id = ${toSwapSettlementId(terms)}` : sql<boolean>`true`;
  return selectCommittedSwap(db, intent).select(matches.as('matches')).orderBy('matches', 'desc').limit(1);
}

export function selectSwapDispatch(db: Db, { partyId, grantCid, requestId }: SwapIntentKey) {
  return db
    .selectFrom('swap_dispatches')
    .select([
      'synchronizer_id',
      sql<string | null>`snap_preparation->'snap'->>'expiresAt'`.as('snap_expires_at'),
      sql<SwapTerms | null>`snap_preparation->'terms'`.as('snap_terms'),
      sql<string>`ceil(extract(epoch from settlement_deadline) * 1000)`.as('settlement_deadline_ms'),
    ])
    .where('trader_party', '=', partyId)
    .where('grant_cid', '=', grantCid)
    .where('request_id', '=', requestId);
}

export type SwapDispatchRow = InferResult<ReturnType<typeof selectSwapDispatch>>[number];

/** An external wallet may have committed the intent without claiming it here. */
export async function insertSwapDispatch(
  db: Db,
  intent: SwapIntentKey & { settlementDeadline: string; synchronizerId: string },
  snap?: SnapSwapPreparation,
) {
  const { partyId, grantCid, requestId, settlementDeadline, synchronizerId } = intent;
  const result = await sql`
    INSERT INTO swap_dispatches (trader_party, grant_cid, request_id, synchronizer_id, settlement_deadline, snap_preparation)
    SELECT ${partyId}, ${grantCid}, ${requestId}::uuid, ${synchronizerId}, ${settlementDeadline}::timestamptz, ${snap ? JSON.stringify(snap) : null}::jsonb
    WHERE NOT EXISTS (${selectCommittedSwap(db, intent)})
    ON CONFLICT DO NOTHING
  `.execute(db);
  return result.numAffectedRows === 1n;
}
