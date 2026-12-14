import type { SwapRequest } from '@canton-dex/shared';
import { sql } from 'kysely';
import type { Db } from '../platform/database.js';

/** PostgreSQL's bytea escape format keeps Daml Text, including NUL, in text and JSONB columns. */
const encodeText = (text: string) => text.replaceAll('\\', '\\\\').replaceAll('\0', '\\000');

type CommittedSwapRequest = Omit<SwapRequest, 'inputReturned' | 'outputReleased'> & {
  updateId: string;
  ledgerOffset: number;
  nodeId: number;
  synchronizerId: string;
};

/** Saves a pair once. */
export async function insertSwapRequest(db: Db, swap: CommittedSwapRequest) {
  const { partyId, inputAllocation: input, outputAllocation: output, terms } = swap;
  const storedTerms = JSON.stringify({ ...terms, requestId: encodeText(terms.requestId) });
  await sql`
    INSERT INTO swap_requests (input_allocation, output_allocation, trader_party, pool_id, grant_id, terms, swap_id,
      update_id, ledger_offset, node_id, synchronizer_id, created_at)
    VALUES (${input}, ${output}, ${partyId}, ${swap.poolId}, ${swap.grantCid}, ${storedTerms}, ${encodeText(swap.swapId)},
      ${swap.updateId}, ${swap.ledgerOffset}, ${swap.nodeId}, ${swap.synchronizerId}, ${swap.createdAt})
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
