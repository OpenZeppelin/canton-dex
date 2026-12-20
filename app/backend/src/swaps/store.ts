import type {
  PoolSummary,
  SnapPreparation,
  SnapSwapPreparation,
  SwapListQuery,
  SwapRecoveryQuery,
  SwapRequest,
  SwapSettlement,
  SwapTerms,
} from '@canton-dex/shared';
import { toSwapSettlementId } from '@canton-dex/shared';
import { sql, type ExpressionBuilder, type InferResult } from 'kysely';
import type { Database, Db, RecordedSkipReason, SkipReason, SwapSettlementResult } from '../platform/database.js';
import type { RequestPageResult } from '../liquidity-requests/store.js';
import { toIsoInstant } from '../platform/helpers.js';

const PAGE_SIZE = 25;

/** PostgreSQL's bytea escape format keeps Daml Text, including NUL, in text and JSONB columns. */
const encodeText = (text: string) => text.replaceAll('\\', '\\\\').replaceAll('\0', '\\000');
const decodeText = (text: string) => text.replace(/\\(\\|000)/g, (escaped) => (escaped === '\\\\' ? '\\' : '\0'));

/** The swap ID and request ID of a stored swap as Canton wrote them. */
export const toDecodedSwap = <T extends { swapId: string; terms: SwapTerms }>({ swapId, terms, ...row }: T) => ({
  ...row,
  swapId: decodeText(swapId),
  terms: { ...terms, requestId: decodeText(terms.requestId) },
});

export type SwapIntentKey = { partyId: string; grantCid: string; requestId: string };
type CommittedSwapRequest = Omit<SwapRequest, 'inputReturned' | 'outputReleased'> & {
  updateId: string;
  ledgerOffset: number;
  nodeId: number;
};

/** Saves a pair once. */
export async function insertSwapRequest(db: Db, swap: CommittedSwapRequest) {
  const { partyId, inputAllocation: input, outputAllocation: output, terms } = swap;
  const storedTerms = JSON.stringify({ ...terms, requestId: encodeText(terms.requestId) });
  await sql`
    INSERT INTO swap_requests (input_allocation, output_allocation, trader_party, pool_id, grant_id, terms, swap_id,
      update_id, ledger_offset, node_id, created_at)
    VALUES (${input}, ${output}, ${partyId}, ${swap.poolId}, ${swap.grantCid}, ${storedTerms}, ${encodeText(swap.swapId)},
      ${swap.updateId}, ${swap.ledgerOffset}, ${swap.nodeId}, ${swap.createdAt})
    ON CONFLICT (update_id, node_id) DO NOTHING
  `.execute(db);
}

/** Marks the trader's withdrawn allocation. The scan indexes its swap first, in ledger order. */
export async function markSwapAllocationWithdrawn(db: Db, partyId: string, allocationId: string, updateId: string) {
  await sql`
    WITH input AS (UPDATE swap_requests SET input_withdrawal_update_id = ${updateId}
        WHERE input_allocation = ${allocationId} AND trader_party = ${partyId})
    UPDATE swap_requests SET output_withdrawal_update_id = ${updateId}
    WHERE output_allocation = ${allocationId} AND trader_party = ${partyId}
  `.execute(db);
}

export async function loadSwapHistoryCursor(db: Db, dvv: string) {
  const cursor = await db.selectFrom('swap_history_cursors').selectAll().where('dvv', '=', dvv).executeTakeFirst();
  return Number(cursor?.ledger_offset ?? 0);
}

/** Saves the page and advances the cursor past it, unless another scan already saved the page. */
export function saveSwapHistoryPage(
  db: Db,
  dvv: string,
  range: { begin: number; end: number },
  save: (trx: Db) => Promise<void>,
) {
  return db.transaction().execute(async (trx) => {
    const { numAffectedRows } = await sql`
      INSERT INTO swap_history_cursors (dvv, ledger_offset) VALUES (${dvv}, ${range.end})
      ON CONFLICT (dvv) DO UPDATE SET ledger_offset = excluded.ledger_offset
      WHERE swap_history_cursors.ledger_offset >= ${range.begin} AND swap_history_cursors.ledger_offset < excluded.ledger_offset
    `.execute(trx);
    if (numAffectedRows) await save(trx);
  });
}

/** Uses the same result for the activity list and for checking whether the owner can withdraw. */
function selectSwapSettlementResult(eb: ExpressionBuilder<Database, 'swap_requests'>) {
  return eb
    .selectFrom('settlements')
    .select(sql<SwapSettlementResult | null>`result->'requestResults'->swap_requests.input_allocation`.as('result'))
    .where('kind', '=', 'swap')
    .whereRef('command_id', '=', 'swap_requests.settlement_id')
    .as('settlementResult');
}

export async function findOwnSwapLeg(db: Db, partyId: string, { inputAllocation, leg }: SwapRecoveryQuery) {
  const row = await db
    .selectFrom('swap_requests')
    .select([
      'trader_party as partyId',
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
  preparation: SnapPreparation,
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
    .returning(sql<SnapPreparation>`${prior}`.as('preparation'))
    .executeTakeFirst();
}

/** The pool's skip reasons that a later pool state can clear, so the venue retries the swap. */
export const DEFERRED_SWAP_SKIPS: ReadonlySet<RecordedSkipReason> = new Set<SkipReason>([
  'BelowMinOut',
  'OutputNotPositive',
]);

export const isSwapSettlementDeferred = (reason: RecordedSkipReason) => DEFERRED_SWAP_SKIPS.has(reason);

function toSwapSettlement(
  commandId: string | null,
  cancelReason: string | null,
  result: SwapSettlementResult | null,
  deferralReason: string | null,
): SwapSettlement | undefined {
  if (!commandId) {
    if (cancelReason) return { outcome: 'returning' };
    return deferralReason ? { outcome: 'deferred', reason: deferralReason } : undefined;
  }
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
): Promise<RequestPageResult<SwapRequest>> {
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
    if (!boundary) return { outcome: 'invalid-cursor' };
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
      sql<string | null>`case when deferred_until > now() then deferral_reason end`.as('reason'),
      sql<boolean>`input_withdrawal_update_id IS NOT NULL`.as('inputReturned'),
      sql<boolean>`output_withdrawal_update_id IS NOT NULL`.as('outputReleased'),
    ])
    .select(selectSwapSettlementResult)
    .orderBy('ledger_offset', 'desc')
    .orderBy('node_id', 'desc')
    .limit(PAGE_SIZE + 1)
    .execute();
  const items = rows.slice(0, PAGE_SIZE).map(({ commandId, cancelReason, settlementResult, reason, ...row }) => {
    const settlement = toSwapSettlement(commandId, cancelReason, settlementResult, reason);
    const returned = settlement?.outcome === 'returned';
    return {
      ...toDecodedSwap(row),
      createdAt: toIsoInstant(row.createdAt),
      ...(settlement && { settlement }),
      inputReturned: row.inputReturned || returned,
      outputReleased: row.outputReleased || returned,
    };
  });
  return {
    outcome: 'page',
    items,
    nextCursor: rows.length > PAGE_SIZE ? (items.at(-1)?.inputAllocation ?? null) : null,
  };
}

export function selectCommittedSwap(db: Db, { partyId, grantCid, requestId }: SwapIntentKey) {
  return db
    .selectFrom('swap_requests')
    .select('input_allocation')
    .where('trader_party', '=', partyId)
    .where('grant_id', '=', grantCid)
    .where(sql<boolean>`lower(terms->>'requestId') = ${requestId.toLowerCase()}`);
}

/** External wallets can reuse an ID, so any pair with the reviewed terms takes precedence. */
export function loadSwapEvidence(db: Db, intent: SwapIntentKey, terms?: SwapTerms | null) {
  const matches = terms ? sql<boolean>`swap_id = ${toSwapSettlementId(terms)}` : sql<boolean>`true`;
  return selectCommittedSwap(db, intent)
    .clearSelect()
    .select(
      sql<'matching' | 'different' | 'absent'>`case bool_or(${matches})
        when true then 'matching' when false then 'different' else 'absent' end`.as('pair'),
    )
    .executeTakeFirstOrThrow();
}

/** Polling needs the reviewed terms and expiry, but not the serialized Canton transaction. */
function selectSwapPreparation(db: Db, { partyId, grantCid, requestId }: SwapIntentKey) {
  return db
    .selectFrom('swap_snap_preparations')
    .select([
      sql<string>`preparation->'snap'->>'expiresAt'`.as('expiresAt'),
      sql<SwapTerms>`preparation->'terms'`.as('terms'),
    ])
    .where('trader_party', '=', partyId)
    .where('grant_cid', '=', grantCid)
    .where('request_id', '=', requestId);
}

export type SwapPreparationRow = InferResult<ReturnType<typeof selectSwapPreparation>>[number];

export const findSwapPreparationStatus = (db: Db, intent: SwapIntentKey) =>
  selectSwapPreparation(db, intent).executeTakeFirst();

export const findSwapPreparation = (db: Db, intent: SwapIntentKey) =>
  selectSwapPreparation(db, intent).select('preparation').executeTakeFirst();

/** Saves the first preparation of the intent, unless Canton already recorded a pair for it. */
export async function insertSwapPreparation(db: Db, intent: SwapIntentKey, preparation: SnapSwapPreparation) {
  const { partyId, grantCid, requestId } = intent;
  const { numAffectedRows } = await sql`
    INSERT INTO swap_snap_preparations (trader_party, grant_cid, request_id, preparation)
    SELECT ${partyId}, ${grantCid}, ${requestId}::uuid, ${JSON.stringify(preparation)}::jsonb
    WHERE NOT EXISTS (${selectCommittedSwap(db, intent)})
    ON CONFLICT DO NOTHING
  `.execute(db);
  return numAffectedRows === 1n;
}
