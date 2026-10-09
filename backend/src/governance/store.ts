import type { Kysely } from 'kysely';
import { accountParty } from '../iam/accounts.js';
import type { Database } from '../platform/database.js';
import { Conflict } from '../platform/errors.js';
import { PoolStore } from '../pools/store.js';
import type { GovernancePool, GovernancePoolStatus } from './ports.js';

/** Reads local accounts and manages pool admission controls; operator appointments come from the ledger. */
export class GovernanceStore {
  constructor(private readonly db: Kysely<Database>) {}

  party(accountId: string): Promise<string | null> {
    return accountParty(this.db, accountId);
  }

  async people(role: 'OPERATOR' | 'TRADER') {
    const rows = await this.db
      .selectFrom('accounts')
      .select(['party_id', 'display_name'])
      .where('role', '=', role)
      .where('party_id', 'is not', null)
      .orderBy('display_name')
      .execute();
    return rows.flatMap((row) =>
      row.party_id === null ? [] : [{ partyId: row.party_id, displayName: row.display_name }],
    );
  }

  async catalog(pools: readonly GovernancePoolStatus[]) {
    if (pools.length === 0) return [];
    const rows = await this.db
      .selectFrom('pools')
      .select(['pool_id', 'name', 'paused_at', 'operator_change_from'])
      .where(
        'pool_id',
        'in',
        pools.map((pool) => pool.poolId),
      )
      .where('active', '=', true)
      .execute();
    return pools.map((pool) => {
      const row = rows.find((candidate) => candidate.pool_id === pool.poolId);
      if (!row) throw new Conflict('The pool catalog is still synchronizing. Try again.');
      return {
        ...pool,
        name: row.name,
        paused: row.paused_at !== null,
        operatorChangePending: row.operator_change_from !== null,
      };
    });
  }

  async pause(pools: readonly GovernancePool[]): Promise<void> {
    await this.db.transaction().execute(async (trx) => {
      const store = new PoolStore(trx);
      for (const pool of pools) await store.beginOperatorChange(pool.poolId, pool.currentOperator);
    });
  }
}
