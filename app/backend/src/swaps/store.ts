import type {
  PoolSummary,
  SnapSwapPreparation,
  SwapListQuery,
  SwapRecoveryQuery,
  SwapRequest,
  SwapRequestPage,
  SwapTerms,
  SwapSettlement,
} from '@canton-dex/shared';
import { toSwapSettlementId } from '@canton-dex/shared';
import { sql, type ExpressionBuilder, type InferResult } from 'kysely';
import type { Database, Db, StoredSettlementResult, StoredSwapRecoveryPreparation } from '../platform/database.js';
import { HttpError } from '../platform/errors.js';
import { toIsoInstant } from '../platform/helpers.js';

const PAGE_SIZE = 25;
const UNRESOLVED_RETRY_INTERVAL_MS = 30_000;
const UNRESOLVED_RETRY_BATCH_SIZE = 8;
const retryAt = sql<string>`clock_timestamp() + ${UNRESOLVED_RETRY_INTERVAL_MS} * interval '1 millisecond'`;

/** PostgreSQL's bytea escape format keeps Daml Text, including NUL, in text and JSONB columns. */
const encodeText = (text: string) => text.replaceAll('\\', '\\\\').replaceAll('\0', '\\000');
export const decodeText = (text: string) =>
  text.replace(/\\(\\|000)/g, (escaped) => (escaped === '\\\\' ? '\\' : '\0'));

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
  const cursor = await db.selectFrom('swap_history_cursors').selectAll().where('dvv', '=', dvv).executeTakeFirst();
  return { offset: Number(cursor?.ledger_offset ?? 0), prunedThrough: Number(cursor?.pruned_through ?? 0) };
}

/** The cursor serializes page writes, repairs and pruning. Only a forward scan may advance it. */
export function saveSwapHistoryPage(
  db: Db,
  dvv: string,
  range: { begin: number; end: number } | 'retry',
  save: (trx: Db) => Promise<void>,
) {
  return db.transaction().execute(async (trx) => {
    if (range === 'retry') {
      await sql`SELECT FROM swap_history_cursors WHERE dvv = ${dvv} FOR UPDATE`.execute(trx);
    } else {
      const { numAffectedRows } = await sql`
        INSERT INTO swap_history_cursors (dvv, ledger_offset) VALUES (${dvv}, ${range.end})
        ON CONFLICT (dvv) DO UPDATE SET ledger_offset = excluded.ledger_offset
        WHERE swap_history_cursors.ledger_offset >= ${range.begin} AND swap_history_cursors.ledger_offset < excluded.ledger_offset
      `.execute(trx);
      if (!numAffectedRows) return;
    }
    await save(trx);
  });
}

export async function saveSwapHistoryGap(db: Db, dvv: string, offset: number) {
  await sql`
    INSERT INTO swap_history_cursors (dvv, ledger_offset, pruned_through) VALUES (${dvv}, ${offset}, ${offset})
    ON CONFLICT (dvv) DO UPDATE SET ledger_offset = excluded.ledger_offset, pruned_through = excluded.pruned_through
    WHERE swap_history_cursors.ledger_offset < excluded.ledger_offset
  `.execute(db);
}

type UnresolvedSwap = { dvv: string; offset: number; nodeId: number } & Partial<
  Record<keyof SwapIntentKey | 'inputAllocation' | 'outputAllocation', string | null>
>;

/** Keeps the evidence of a swap exercise that could not be decoded, to retry it and to keep its intent uncertain. */
export async function saveUnresolvedSwap(db: Db, swap: UnresolvedSwap) {
  const requestId = swap.requestId && encodeText(swap.requestId.toLowerCase());
  await sql`
    INSERT INTO swap_unresolved_exercises AS prior (dvv, ledger_offset, node_id, trader_party, grant_id, request_id,
      input_allocation, output_allocation, retry_at)
    VALUES (${swap.dvv}, ${swap.offset}, ${swap.nodeId}, ${swap.partyId ?? null}, ${swap.grantCid ?? null},
      ${requestId ?? null}, ${swap.inputAllocation ?? null}, ${swap.outputAllocation ?? null}, ${retryAt})
    ON CONFLICT (dvv, ledger_offset, node_id) DO UPDATE SET
      trader_party = coalesce(prior.trader_party, excluded.trader_party),
      grant_id = coalesce(prior.grant_id, excluded.grant_id),
      request_id = coalesce(prior.request_id, excluded.request_id),
      input_allocation = coalesce(prior.input_allocation, excluded.input_allocation),
      output_allocation = coalesce(prior.output_allocation, excluded.output_allocation),
      retry_at = excluded.retry_at
  `.execute(db);
}

export async function clearUnresolvedSwap(db: Db, dvv: string, offset: number, nodeId: number) {
  await sql`
    DELETE FROM swap_unresolved_exercises WHERE dvv = ${dvv} AND ledger_offset = ${offset} AND node_id = ${nodeId}
  `.execute(db);
}

export async function listUnresolvedSwapOffsets(db: Db, dvv: string, prunedThrough: number) {
  const { rows } = await sql<{ ledger_offset: string }>`
    SELECT ledger_offset FROM swap_unresolved_exercises
    WHERE dvv = ${dvv} AND ledger_offset > ${prunedThrough} AND retry_at <= clock_timestamp()
    GROUP BY ledger_offset ORDER BY min(retry_at), ledger_offset LIMIT ${UNRESOLVED_RETRY_BATCH_SIZE}
  `.execute(db);
  return rows.map(({ ledger_offset }) => Number(ledger_offset));
}

/** Claim only the offset about to be read. A slow participant must not exhaust later retries' time windows. */
export async function claimSwapRetry(db: Db, dvv: string, offset: number) {
  const { numAffectedRows } = await sql`
    UPDATE swap_unresolved_exercises SET retry_at = ${retryAt}
    WHERE dvv = ${dvv} AND ledger_offset = ${offset} AND retry_at <= clock_timestamp()
  `.execute(db);
  return Boolean(numAffectedRows);
}

/** Pruned evidence can still make an attempt uncertain, even though it cannot be read again. */
export async function suspendPrunedSwapRetries(db: Db, dvv: string, prunedOffset: number) {
  await sql`
    UPDATE swap_unresolved_exercises SET retry_at = 'infinity' WHERE dvv = ${dvv} AND ledger_offset <= ${prunedOffset}
  `.execute(db);
}

/** SQL row equality is unknown when a key is missing but none of the known keys conflict. */
function selectUnresolvedSwap(db: Db, { partyId, grantCid, requestId }: SwapIntentKey, exact: boolean) {
  const matches = sql<boolean>`(trader_party, grant_id, request_id) = (${partyId}, ${grantCid}, ${requestId.toLowerCase()})`;
  return db
    .selectFrom('swap_unresolved_exercises')
    .select('node_id')
    .where(exact ? matches : sql<boolean>`${matches} IS NOT FALSE`);
}

/** Uses the same result for the activity list and for checking whether the owner can withdraw. */
function selectSwapSettlementResult(eb: ExpressionBuilder<Database, 'swap_requests'>) {
  return eb
    .selectFrom('settlements')
    .select('result')
    .where('kind', '=', 'swap')
    .whereRef('command_id', '=', 'swap_requests.settlement_id')
    .as('settlementResult');
}

export async function findOwnSwapLeg(db: Db, partyId: string, { inputAllocation, leg }: SwapRecoveryQuery) {
  const row = await db
    .selectFrom('swap_requests')
    .select([
      'trader_party as partyId',
      'synchronizer_id as synchronizerId',
      `${leg}_allocation as cid`,
      `${leg}_withdrawal_update_id as withdrawalUpdateId`,
      `${leg}_recovery_preparation as preparation`,
      sql<string>`terms->>'settlementDeadline'`.as('settlementDeadline'),
    ])
    .select(selectSwapSettlementResult)
    .where('trader_party', '=', partyId)
    .where('input_allocation', '=', inputAllocation)
    .executeTakeFirst();
  return row?.settlementResult?.outcome === 'returned'
    ? { ...row, withdrawalUpdateId: row.settlementResult.updateId }
    : row;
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

export function isSwapSettlementDeferred(reason: string) {
  return ['BelowMinOut', 'OutputNotPositive', 'OutputOffCurve'].includes(reason);
}

function toSwapSettlement(
  commandId: string | null,
  cancelReason: string | null,
  result: StoredSettlementResult | null,
): SwapSettlement | undefined {
  if (!commandId) return undefined;
  if (!result) return { outcome: cancelReason ? 'returning' : 'settling' };
  if (result.outcome === 'settled') return result;
  if (result.outcome === 'returned') return { outcome: 'returned' };
  if (result.outcome === 'skipped')
    return { outcome: isSwapSettlementDeferred(result.reason) ? 'deferred' : 'skipped', reason: result.reason };
  return { outcome: 'skipped', reason: result.outcome };
}

/** The scope's pairs, newest ledger position first, filtered by a case-insensitive literal search. */
export async function loadSwapRequestPage(
  db: Db,
  scope: { partyId: string } | { pools: readonly PoolSummary[] },
  { cursor, search }: SwapListQuery,
): Promise<SwapRequestPage> {
  const visible =
    'pools' in scope
      ? sql<boolean>`pool_id = any(${scope.pools.map(({ poolId }) => poolId)}::text[])`
      : sql<boolean>`trader_party = ${scope.partyId}`;
  let requests = db.selectFrom('swap_requests').where(visible);
  const term = search?.trim();
  if (term) {
    const lower = term.toLowerCase();
    const pools = 'pools' in scope ? scope.pools : [];
    const poolIds = pools.filter(({ name }) => name.toLowerCase().includes(lower)).map(({ poolId }) => poolId);
    requests = requests.where((eb) =>
      eb.or([
        sql<boolean>`strpos(lower(pool_id), ${lower}) > 0`,
        sql<boolean>`position(convert_to(lower(${term}::text), 'UTF8') in decode(lower(swap_id), 'escape')) > 0`,
        ...(pools.length ? [sql<boolean>`strpos(lower(trader_party), ${lower}) > 0`] : []),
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
      'settlement_id as commandId',
      'cancel_reason as cancelReason',
      sql<boolean>`input_withdrawal_update_id IS NOT NULL`.as('inputReturned'),
      sql<boolean>`output_withdrawal_update_id IS NOT NULL`.as('outputReleased'),
    ])
    .select(selectSwapSettlementResult)
    .orderBy('ledger_offset', 'desc')
    .orderBy('node_id', 'desc')
    .limit(PAGE_SIZE + 1)
    .execute();
  const items = rows.slice(0, PAGE_SIZE).map(({ commandId, cancelReason, settlementResult, ...row }) => {
    const settlement = toSwapSettlement(commandId, cancelReason, settlementResult);
    const returned = settlement?.outcome === 'returned';
    return {
      ...row,
      swapId: decodeText(row.swapId),
      terms: { ...row.terms, requestId: decodeText(row.terms.requestId) },
      createdAt: toIsoInstant(row.createdAt),
      ...(settlement && { settlement }),
      inputReturned: row.inputReturned || returned,
      outputReleased: row.outputReleased || returned,
    };
  });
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

/**
 * Read the pair and any unresolved exercise in the same snapshot. A repair can replace one with the other.
 * External wallets can reuse an ID, so any pair with the reviewed terms takes precedence.
 */
export function loadSwapEvidence(
  db: Db,
  intent: SwapIntentKey,
  terms?: SwapTerms | null,
  range?: { dvv: string; beginOffset: string },
) {
  const matches = terms ? sql<boolean>`swap_id = ${toSwapSettlementId(terms)}` : sql<boolean>`true`;
  const unresolved =
    range &&
    selectUnresolvedSwap(db, intent, false).where('dvv', '=', range.dvv).where('ledger_offset', '>', range.beginOffset);
  return selectCommittedSwap(db, intent)
    .clearSelect()
    .select([
      sql<'matching' | 'different' | 'absent'>`case bool_or(${matches})
        when true then 'matching' when false then 'different' else 'absent' end`.as('pair'),
      (unresolved ? sql<boolean>`exists (${unresolved})` : sql<boolean>`false`).as('unresolved'),
    ])
    .executeTakeFirstOrThrow();
}

/** Polling needs the reviewed terms and expiry, but not the serialized Canton transaction. */
function selectSwapDispatch(db: Db, { partyId, grantCid, requestId }: SwapIntentKey) {
  return db
    .selectFrom('swap_dispatches')
    .select([
      'synchronizer_id as synchronizerId',
      'begin_offset as beginOffset',
      sql<string | null>`snap_preparation->'snap'->>'expiresAt'`.as('expiresAt'),
      sql<SwapTerms | null>`snap_preparation->'terms'`.as('terms'),
      sql<string>`ceil(extract(epoch from settlement_deadline) * 1000)`.as('deadlineMs'),
    ])
    .where('trader_party', '=', partyId)
    .where('grant_cid', '=', grantCid)
    .where('request_id', '=', requestId);
}

export type SwapDispatchRow = InferResult<ReturnType<typeof selectSwapDispatch>>[number];

export function findSwapDispatch(db: Db, intent: SwapIntentKey, purpose: 'sign' | 'status') {
  return selectSwapDispatch(db, intent)
    .$if(purpose === 'sign', (q) => q.select('snap_preparation as preparation'))
    .executeTakeFirst();
}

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
