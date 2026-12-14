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

/** PostgreSQL's bytea escape format keeps Daml Text, including NUL, in text and JSONB columns. */
const encodeText = (text: string) => text.replaceAll('\\', '\\\\').replaceAll('\0', '\\000');
const decodeText = (text: string) => text.replace(/\\(\\|000)/g, (escaped) => (escaped === '\\\\' ? '\\' : '\0'));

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

export function findOwnSwapLeg(db: Db, partyId: string, { inputAllocation, leg }: SwapRecoveryQuery) {
  return db
    .selectFrom('swap_requests')
    .select([
      'trader_party as partyId',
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
function selectSwapDispatch(db: Db, { partyId, grantCid, requestId }: SwapIntentKey) {
  return db
    .selectFrom('swap_dispatches')
    .select([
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

/** Claims the intent unless it committed: an external wallet may not claim it. */
export async function insertSwapDispatch(
  db: Db,
  intent: SwapIntentKey & { settlementDeadline: string; beginOffset?: number },
  snap?: SnapSwapPreparation,
) {
  const { partyId, grantCid, requestId, settlementDeadline, beginOffset = 0 } = intent;
  const { numAffectedRows } = await sql`
    INSERT INTO swap_dispatches (trader_party, grant_cid, request_id, begin_offset,
      settlement_deadline, snap_preparation)
    SELECT ${partyId}, ${grantCid}, ${requestId}::uuid, ${beginOffset},
      ${settlementDeadline}::timestamptz, ${snap ? JSON.stringify(snap) : null}::jsonb
    WHERE NOT EXISTS (${selectCommittedSwap(db, intent)})
    ON CONFLICT DO NOTHING
  `.execute(db);
  return numAffectedRows === 1n;
}
