import type {
  PoolSummary,
  SnapSwapPreparation,
  SwapListQuery,
  SwapRecoveryQuery,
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
const retryAt = sql<string>`clock_timestamp() + ${UNRESOLVED_RETRY_INTERVAL_MS} * interval '1 millisecond'`;

/** PostgreSQL's bytea escape format keeps Daml Text, including NUL, in text and JSONB columns. */
const encodeText = (text: string) => text.replaceAll('\\', '\\\\').replaceAll('\0', '\\000');
const decodeText = (text: string) => text.replace(/\\(\\|000)/g, (escaped) => (escaped === '\\\\' ? '\\' : '\0'));

export type SwapIntentKey = { partyId: string; grantCid: string; requestId: string };
type CommittedSwapRequest = Omit<SwapRequest, 'inputReturned' | 'outputReleased'> & {
  updateId: string;
  ledgerOffset: number;
  nodeId: number;
  synchronizerId: string;
};

/** Saves a pair once, with the withdrawals of its allocations that were indexed before the pair could be decoded. */
export async function insertSwapRequest(db: Db, swap: CommittedSwapRequest) {
  const { partyId, inputAllocation: input, outputAllocation: output, terms } = swap;
  const storedTerms = JSON.stringify({ ...terms, requestId: encodeText(terms.requestId) });
  await sql`
    WITH withdrawals AS (
      DELETE FROM swap_unindexed_withdrawals WHERE trader_party = ${partyId} AND allocation_id IN (${input}, ${output})
      RETURNING allocation_id, update_id)
    INSERT INTO swap_requests (input_allocation, output_allocation, trader_party, pool_id, grant_id, terms, swap_id,
      update_id, ledger_offset, node_id, synchronizer_id, created_at, input_withdrawal_update_id, output_withdrawal_update_id)
    VALUES (${input}, ${output}, ${partyId}, ${swap.poolId}, ${swap.grantCid}, ${storedTerms}, ${encodeText(swap.swapId)},
      ${swap.updateId}, ${swap.ledgerOffset}, ${swap.nodeId}, ${swap.synchronizerId}, ${swap.createdAt},
      (SELECT update_id FROM withdrawals WHERE allocation_id = ${input}),
      (SELECT update_id FROM withdrawals WHERE allocation_id = ${output}))
    ON CONFLICT (update_id, node_id) DO UPDATE SET
      input_withdrawal_update_id = coalesce(swap_requests.input_withdrawal_update_id, excluded.input_withdrawal_update_id),
      output_withdrawal_update_id = coalesce(swap_requests.output_withdrawal_update_id, excluded.output_withdrawal_update_id)
  `.execute(db);
}

/** Marks the trader's withdrawn allocation. A withdrawal may be indexed before its swap exercise can be decoded. */
export async function markSwapAllocationWithdrawn(db: Db, partyId: string, allocationId: string, updateId: string) {
  await sql`
    WITH input AS (UPDATE swap_requests SET input_withdrawal_update_id = ${updateId}
        WHERE input_allocation = ${allocationId} AND trader_party = ${partyId} RETURNING 1),
      output AS (UPDATE swap_requests SET output_withdrawal_update_id = ${updateId}
        WHERE output_allocation = ${allocationId} AND trader_party = ${partyId} RETURNING 1)
    INSERT INTO swap_unindexed_withdrawals (trader_party, allocation_id, update_id)
    SELECT ${partyId}, ${allocationId}, ${updateId}
    WHERE NOT EXISTS (SELECT FROM input) AND NOT EXISTS (SELECT FROM output) AND EXISTS (
      SELECT FROM swap_unresolved_exercises WHERE coalesce(trader_party, ${partyId}) = ${partyId} AND (
        coalesce(input_allocation, ${allocationId}) = ${allocationId} OR
        coalesce(output_allocation, ${allocationId}) = ${allocationId}))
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

/** Moves the cursor past a pruned prefix, which no scan can read again. */
export async function saveSwapHistoryGap(db: Db, dvv: string, offset: number) {
  await sql`
    INSERT INTO swap_history_cursors (dvv, ledger_offset, pruned_through) VALUES (${dvv}, ${offset}, ${offset})
    ON CONFLICT (dvv) DO UPDATE SET ledger_offset = excluded.ledger_offset, pruned_through = excluded.pruned_through
    WHERE swap_history_cursors.ledger_offset < excluded.ledger_offset
  `.execute(db);
}

/** Saves a page's pairs and moves the cursor to its end, unless another scan already saved the page. */
export function saveSwapHistoryPage(db: Db, dvv: string, begin: number, end: number, save: (trx: Db) => Promise<void>) {
  return db.transaction().execute(async (trx) => {
    const { numAffectedRows } = await sql`
      INSERT INTO swap_history_cursors (dvv, ledger_offset) VALUES (${dvv}, ${end})
      ON CONFLICT (dvv) DO UPDATE SET ledger_offset = excluded.ledger_offset
      WHERE swap_history_cursors.ledger_offset >= ${begin} AND swap_history_cursors.ledger_offset < excluded.ledger_offset
    `.execute(trx);
    if (numAffectedRows === 1n) await save(trx);
  });
}

/** Runs `save` while it holds the venue's cursor, so a retry and a page never save the same pair at once. */
export function withSwapHistoryCursorLock<T>(db: Db, dvv: string, save: (trx: Db) => Promise<T>) {
  return db.transaction().execute(async (trx) => {
    await sql`SELECT FROM swap_history_cursors WHERE dvv = ${dvv} FOR UPDATE`.execute(trx);
    return save(trx);
  });
}

type UnresolvedSwap = { dvv: string; offset: number; nodeId: number } & Partial<
  SwapIntentKey & Pick<SwapRequest, 'inputAllocation' | 'outputAllocation'>
>;

/** Keeps the evidence of a swap exercise that could not be decoded, to retry it and to keep its intent uncertain. */
export async function saveUnresolvedSwap(db: Db, swap: UnresolvedSwap) {
  const requestId = swap.requestId && encodeText(swap.requestId.toLowerCase());
  await sql`
    INSERT INTO swap_unresolved_exercises (dvv, ledger_offset, node_id, trader_party, grant_id, request_id,
      input_allocation, output_allocation, retry_at)
    VALUES (${swap.dvv}, ${swap.offset}, ${swap.nodeId}, ${swap.partyId ?? null}, ${swap.grantCid ?? null},
      ${requestId ?? null}, ${swap.inputAllocation ?? null}, ${swap.outputAllocation ?? null}, ${retryAt})
    ON CONFLICT (dvv, ledger_offset, node_id) DO UPDATE SET retry_at = excluded.retry_at
  `.execute(db);
}

export async function clearUnresolvedSwap(db: Db, dvv: string, offset: number, nodeId: number) {
  await sql`
    DELETE FROM swap_unresolved_exercises WHERE dvv = ${dvv} AND ledger_offset = ${offset} AND node_id = ${nodeId}
  `.execute(db);
}

export async function listUnresolvedSwapOffsets(db: Db, dvv: string, prunedThrough: number) {
  const { rows } = await sql<{ ledger_offset: string }>`
    SELECT DISTINCT ledger_offset FROM swap_unresolved_exercises
    WHERE dvv = ${dvv} AND ledger_offset > ${prunedThrough} AND retry_at <= clock_timestamp()
    ORDER BY ledger_offset LIMIT ${UNRESOLVED_RETRY_BATCH_SIZE}
  `.execute(db);
  return rows.map(({ ledger_offset }) => Number(ledger_offset));
}

export async function deferUnresolvedSwapOffset(db: Db, dvv: string, offset: number) {
  await sql`
    UPDATE swap_unresolved_exercises SET retry_at = ${retryAt} WHERE dvv = ${dvv} AND ledger_offset = ${offset}
  `.execute(db);
}

/** Pruned evidence can still make an attempt uncertain, even though it cannot be read again. */
export async function suspendPrunedSwapRetries(db: Db, dvv: string, prunedOffset: number) {
  await sql`
    UPDATE swap_unresolved_exercises SET retry_at = 'infinity' WHERE dvv = ${dvv} AND ledger_offset <= ${prunedOffset}
  `.execute(db);
}

/** Unresolved exercises of the intent. Unless `exact`, a missing key cannot rule an exercise out. */
function selectUnresolvedSwap(db: Db, { partyId, grantCid, requestId }: SwapIntentKey, exact: boolean) {
  const matches = (column: string, value: string) =>
    exact
      ? sql<boolean>`${sql.ref(column)} = ${value}`
      : sql<boolean>`coalesce(${sql.ref(column)}, ${value}) = ${value}`;
  return db
    .selectFrom('swap_unresolved_exercises')
    .select('node_id')
    .where(matches('trader_party', partyId))
    .where(matches('grant_id', grantCid))
    .where(matches('request_id', requestId.toLowerCase()));
}

export async function hasUnresolvedSwapAfter(db: Db, dvv: string, intent: SwapIntentKey, beginOffset: number) {
  const query = selectUnresolvedSwap(db, intent, false).where('dvv', '=', dvv);
  return Boolean(await query.where('ledger_offset', '>', String(beginOffset)).limit(1).executeTakeFirst());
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
  { inputAllocation, leg }: SwapRecoveryQuery,
  preparation: StoredSwapRecoveryPreparation,
) {
  const prior = sql.ref(`${leg}_recovery_preparation`);
  return db
    .updateTable('swap_requests')
    .where('trader_party', '=', partyId)
    .where('input_allocation', '=', inputAllocation)
    .where(`${leg}_withdrawal_update_id`, 'is', null)
    .set({
      [`${leg}_recovery_preparation`]: sql`case when (${prior}->>'expiresAt')::timestamptz > clock_timestamp()
      then ${prior} else ${JSON.stringify(preparation)}::jsonb end`,
    })
    .returning(sql<StoredSwapRecoveryPreparation>`${prior}`.as('preparation'))
    .executeTakeFirst();
}

/** The scope's pairs, newest ledger position first, filtered by a case-insensitive literal search. */
export async function loadSwapRequestPage(
  db: Db,
  scope: { partyId: string } | { pools: readonly PoolSummary[] },
  { cursor, search }: SwapListQuery,
): Promise<SwapRequestPage> {
  const pools = 'pools' in scope ? scope.pools : undefined;
  const visible =
    'pools' in scope
      ? sql<boolean>`pool_id = any(${scope.pools.map(({ poolId }) => poolId)}::text[])`
      : sql<boolean>`trader_party = ${scope.partyId}`;
  let requests = db.selectFrom('swap_requests').where(visible);
  const term = search?.trim();
  if (term) {
    const lower = term.toLowerCase();
    const poolIds = pools?.filter(({ name }) => name.toLowerCase().includes(lower)).map(({ poolId }) => poolId) ?? [];
    requests = requests.where((eb) =>
      eb.or([
        sql<boolean>`strpos(lower(pool_id), ${lower}) > 0`,
        sql<boolean>`position(convert_to(lower(${term}::text), 'UTF8') in decode(lower(swap_id), 'escape')) > 0`,
        ...(pools ? [sql<boolean>`strpos(lower(trader_party), ${lower}) > 0`] : []),
        ...(poolIds.length ? [eb('pool_id', 'in', poolIds)] : []),
      ]),
    );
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
    swapId: decodeText(row.swapId),
    terms: { ...row.terms, requestId: decodeText(row.terms.requestId) },
    createdAt: toIsoInstant(row.createdAt),
  }));
  return { items, nextCursor: rows.length > PAGE_SIZE ? (items.at(-1)?.inputAllocation ?? null) : null };
}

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

/** Claims the intent unless it committed or an unresolved exercise may be it: an external wallet may not claim it. */
export async function insertSwapDispatch(
  db: Db,
  intent: SwapIntentKey & { settlementDeadline: string; synchronizerId: string; beginOffset?: number },
  snap?: SnapSwapPreparation,
) {
  const { partyId, grantCid, requestId, settlementDeadline, synchronizerId, beginOffset = 0 } = intent;
  const { numAffectedRows } = await sql`
    INSERT INTO swap_dispatches (trader_party, grant_cid, request_id, synchronizer_id, begin_offset,
      settlement_deadline, snap_preparation)
    SELECT ${partyId}, ${grantCid}, ${requestId}::uuid, ${synchronizerId}, ${beginOffset},
      ${settlementDeadline}::timestamptz, ${snap ? JSON.stringify(snap) : null}::jsonb
    WHERE NOT EXISTS (${selectCommittedSwap(db, intent)}) AND NOT EXISTS (${selectUnresolvedSwap(db, intent, true)})
    ON CONFLICT DO NOTHING
  `.execute(db);
  return numAffectedRows === 1n;
}
