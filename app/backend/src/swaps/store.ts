import type {
  PoolSummary,
  SwapRecoveryQuery,
  SnapSwapPreparation,
  SwapListQuery,
  SwapRequest,
  SwapRequestPage,
  SwapTerms,
} from '@canton-dex/shared';
import { toSwapSettlementId } from '@canton-dex/shared';
import { sql, type InferResult } from 'kysely';
import type { Db, StoredSwapRecoveryPreparation } from '../platform/database.js';
import { HttpError } from '../platform/errors.js';
import { toIsoInstant } from '../platform/helpers.js';

const PAGE_SIZE = 25;
const UNRESOLVED_RETRY_INTERVAL_MS = 30_000;
const UNRESOLVED_RETRY_BATCH_SIZE = 8;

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
    .with('withdrawals', (qb) =>
      qb
        .deleteFrom('swap_unindexed_withdrawals')
        .where('trader_party', '=', swap.partyId)
        .where('allocation_id', 'in', [swap.inputAllocation, swap.outputAllocation])
        .returning(['allocation_id', 'update_id']),
    )
    .insertInto('swap_requests')
    .values((eb) => ({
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
      input_withdrawal_update_id: eb
        .selectFrom('withdrawals')
        .select('update_id')
        .where('allocation_id', '=', swap.inputAllocation),
      output_withdrawal_update_id: eb
        .selectFrom('withdrawals')
        .select('update_id')
        .where('allocation_id', '=', swap.outputAllocation),
    }))
    .onConflict((c) =>
      c.columns(['update_id', 'node_id']).doUpdateSet((eb) => ({
        input_withdrawal_update_id: eb.fn.coalesce(
          'swap_requests.input_withdrawal_update_id',
          'excluded.input_withdrawal_update_id',
        ),
        output_withdrawal_update_id: eb.fn.coalesce(
          'swap_requests.output_withdrawal_update_id',
          'excluded.output_withdrawal_update_id',
        ),
      })),
    )
    .execute();
}

export async function markSwapAllocationWithdrawn(db: Db, partyId: string, allocationCid: string, updateId: string) {
  let matched = false;
  for (const leg of ['input', 'output'] as const) {
    const result = await db
      .updateTable('swap_requests')
      .set({ [`${leg}_withdrawal_update_id`]: updateId })
      .where(`${leg}_allocation`, '=', allocationCid)
      .where('trader_party', '=', partyId)
      .executeTakeFirst();
    if (result.numUpdatedRows > 0n) matched = true;
  }
  if (matched) return;

  // A withdrawal may be indexed before its swap exercise can be decoded.
  const unresolved = db
    .selectFrom('swap_unresolved_exercises')
    .select('node_id')
    .where((eb) => eb.or([eb('trader_party', '=', partyId), eb('trader_party', 'is', null)]))
    .where((eb) =>
      eb.or([
        eb('input_allocation', '=', allocationCid),
        eb('input_allocation', 'is', null),
        eb('output_allocation', '=', allocationCid),
        eb('output_allocation', 'is', null),
      ]),
    );
  await sql`
    INSERT INTO swap_unindexed_withdrawals (trader_party, allocation_id, update_id)
    SELECT ${partyId}, ${allocationCid}, ${updateId} WHERE EXISTS (${unresolved})
    ON CONFLICT DO NOTHING
  `.execute(db);
}

export async function loadSwapHistoryCursor(db: Db, dvv: string) {
  const cursor = await db
    .selectFrom('swap_history_cursors')
    .select(['ledger_offset', 'pruned_through'])
    .where('dvv', '=', dvv)
    .executeTakeFirst();
  return { offset: Number(cursor?.ledger_offset ?? 0), prunedThrough: Number(cursor?.pruned_through ?? 0) };
}

export async function saveSwapHistoryGap(db: Db, dvv: string, offset: number): Promise<void> {
  const gap = String(offset);
  await db
    .insertInto('swap_history_cursors')
    .values({ dvv, ledger_offset: gap, pruned_through: gap })
    .onConflict((c) =>
      c
        .column('dvv')
        .doUpdateSet({ ledger_offset: gap, pruned_through: gap })
        .where('swap_history_cursors.ledger_offset', '<', gap),
    )
    .execute();
}

type UnresolvedSwap = {
  dvv: string;
  offset: number;
  nodeId: number;
  partyId?: string | undefined;
  grantCid?: string | undefined;
  requestId?: string | undefined;
  inputAllocation?: string | undefined;
  outputAllocation?: string | undefined;
};

const unresolvedRetryAt = sql<string>`clock_timestamp() + ${UNRESOLVED_RETRY_INTERVAL_MS} * interval '1 millisecond'`;

export function saveUnresolvedSwap(db: Db, swap: UnresolvedSwap) {
  return db
    .insertInto('swap_unresolved_exercises')
    .values({
      dvv: swap.dvv,
      ledger_offset: String(swap.offset),
      node_id: swap.nodeId,
      trader_party: swap.partyId,
      grant_id: swap.grantCid,
      request_id: swap.requestId && encodeSwapIdentifier(swap.requestId.toLowerCase()),
      input_allocation: swap.inputAllocation,
      output_allocation: swap.outputAllocation,
      retry_at: unresolvedRetryAt,
    })
    .onConflict((c) => c.columns(['dvv', 'ledger_offset', 'node_id']).doUpdateSet({ retry_at: unresolvedRetryAt }))
    .execute();
}

export function clearUnresolvedSwap(db: Db, dvv: string, offset: number, nodeId: number) {
  return db
    .deleteFrom('swap_unresolved_exercises')
    .where('dvv', '=', dvv)
    .where('ledger_offset', '=', String(offset))
    .where('node_id', '=', nodeId)
    .execute();
}

export async function listUnresolvedSwapOffsets(db: Db, dvv: string, prunedThrough: number) {
  const rows = await db
    .selectFrom('swap_unresolved_exercises')
    .select('ledger_offset')
    .distinct()
    .where('dvv', '=', dvv)
    .where('ledger_offset', '>', String(prunedThrough))
    .where('retry_at', '<=', sql<string>`clock_timestamp()`)
    .orderBy('ledger_offset')
    .limit(UNRESOLVED_RETRY_BATCH_SIZE)
    .execute();
  return rows.map(({ ledger_offset }) => Number(ledger_offset));
}

export function deferUnresolvedSwapOffset(db: Db, dvv: string, offset: number) {
  return db
    .updateTable('swap_unresolved_exercises')
    .set('retry_at', unresolvedRetryAt)
    .where('dvv', '=', dvv)
    .where('ledger_offset', '=', String(offset))
    .execute();
}

/** Pruned evidence can still make an attempt uncertain, even though it cannot be read again. */
export function suspendPrunedSwapRetries(db: Db, dvv: string, prunedOffset: number) {
  return db
    .updateTable('swap_unresolved_exercises')
    .set('retry_at', sql<string>`'infinity'::timestamptz`)
    .where('dvv', '=', dvv)
    .where('ledger_offset', '<=', String(prunedOffset))
    .execute();
}

function selectUnresolvedSwap(db: Db, intent: SwapIntentKey, exact: boolean) {
  const pending = db.selectFrom('swap_unresolved_exercises').select('node_id');
  const { partyId, grantCid, requestId } = intent;
  if (exact)
    return pending
      .where('trader_party', '=', partyId)
      .where('grant_id', '=', grantCid)
      .where('request_id', '=', requestId.toLowerCase());
  return pending
    .where((eb) => eb.or([eb('trader_party', '=', partyId), eb('trader_party', 'is', null)]))
    .where((eb) => eb.or([eb('grant_id', '=', grantCid), eb('grant_id', 'is', null)]))
    .where((eb) => eb.or([eb('request_id', '=', requestId.toLowerCase()), eb('request_id', 'is', null)]));
}

export async function hasUnresolvedSwapAfter(
  db: Db,
  dvv: string,
  intent: SwapIntentKey,
  beginOffset: number,
  exact = false,
) {
  return Boolean(
    await selectUnresolvedSwap(db, intent, exact)
      .where('dvv', '=', dvv)
      .where('ledger_offset', '>', String(beginOffset))
      .limit(1)
      .executeTakeFirst(),
  );
}

export function withSwapHistoryCursorLock<T>(db: Db, dvv: string, run: (trx: Db) => Promise<T>) {
  return db.transaction().execute(async (trx) => {
    await trx.selectFrom('swap_history_cursors').select('dvv').where('dvv', '=', dvv).forUpdate().executeTakeFirst();
    return run(trx);
  });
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

export function findOwnSwapLeg(db: Db, partyId: string, { inputAllocation, leg }: SwapRecoveryQuery) {
  return db
    .selectFrom('swap_requests')
    .select([
      'trader_party as partyId',
      'synchronizer_id as synchronizerId',
      `${leg}_allocation as cid`,
      `${leg}_withdrawal_update_id as withdrawalUpdateId`,
      `${leg}_recovery_preparation as preparation`,
      sql<string>`terms->>'settlementDeadline'`.as('settlementDeadline'),
    ])
    .where('trader_party', '=', partyId)
    .where('input_allocation', '=', inputAllocation)
    .executeTakeFirst();
}

/** Concurrent prepares for a leg receive the same signable hash until its record time expires. */
export function saveRecoveryPreparation(
  db: Db,
  partyId: string,
  query: SwapRecoveryQuery,
  preparation: StoredSwapRecoveryPreparation,
) {
  const column = `${query.leg}_recovery_preparation` as const;
  const prior = sql.ref(column);
  return db
    .updateTable('swap_requests')
    .where('trader_party', '=', partyId)
    .where('input_allocation', '=', query.inputAllocation)
    .where(`${query.leg}_withdrawal_update_id`, 'is', null)
    .set({
      [column]: sql`case when (${prior}->>'expiresAt')::timestamptz > clock_timestamp()
      then ${prior} else ${JSON.stringify(preparation)}::jsonb end`,
    })
    .returning(sql<StoredSwapRecoveryPreparation>`${prior}`.as('preparation'))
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
    const lowerTerm = term.toLowerCase();
    const poolIds = pools.filter(({ name }) => name.toLowerCase().includes(lowerTerm)).map(({ poolId }) => poolId);
    requests = requests.where((eb) => {
      const matches = [
        sql<boolean>`strpos(lower(pool_id), ${lowerTerm}) > 0`,
        sql<boolean>`position(convert_to(lower(${term}::text), 'UTF8') in decode(lower(swap_id), 'escape')) > 0`,
      ];
      if ('pools' in scope) matches.push(sql<boolean>`strpos(lower(trader_party), ${lowerTerm}) > 0`);
      return eb.or(poolIds.length ? [...matches, eb('pool_id', 'in', poolIds)] : matches);
    });
  }
  if (cursor) {
    const boundary = await requests
      .select(['ledger_offset', 'node_id'])
      .where('input_allocation', '=', cursor)
      .executeTakeFirst();
    if (!boundary) throw new HttpError(400, 'Invalid request cursor', 'INVALID_REQUEST');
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
      'begin_offset',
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
  intent: SwapIntentKey & { settlementDeadline: string; synchronizerId: string; beginOffset?: number },
  snap?: SnapSwapPreparation,
) {
  const { partyId, grantCid, requestId, settlementDeadline, synchronizerId, beginOffset = 0 } = intent;
  const unresolved = selectUnresolvedSwap(db, intent, true);
  const result = await sql`
    INSERT INTO swap_dispatches (trader_party, grant_cid, request_id, synchronizer_id, begin_offset, settlement_deadline, snap_preparation)
    SELECT ${partyId}, ${grantCid}, ${requestId}::uuid, ${synchronizerId}, ${beginOffset}, ${settlementDeadline}::timestamptz, ${snap ? JSON.stringify(snap) : null}::jsonb
    WHERE NOT EXISTS (${selectCommittedSwap(db, intent)}) AND NOT EXISTS (${unresolved})
    ON CONFLICT DO NOTHING
  `.execute(db);
  return result.numAffectedRows === 1n;
}
