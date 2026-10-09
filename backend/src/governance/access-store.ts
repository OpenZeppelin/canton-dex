import { randomUUID } from 'node:crypto';
import { sql, type Selectable } from 'kysely';
import { accountParty, type Account } from '../iam/accounts.js';
import type { Db, PoolAccessRequestsTable } from '../platform/database.js';
import { Conflict, NotFound } from '../platform/errors.js';
import { isoInstant } from '../platform/time.js';
import type { AccessApproval, AccessProgress, AccessRequest } from './access.js';

type Row = Selectable<PoolAccessRequestsTable> & { display_name: string };

function request(row: Row): AccessRequest {
  return {
    ...(row.error === null ? {} : { error: row.error }),
    id: row.id,
    poolId: row.pool_id,
    trader: row.trader,
    displayName: row.display_name,
    status: row.status,
    createdAt: isoInstant(row.created_at),
    updatedAt: isoInstant(row.updated_at),
  };
}

export class PoolAccessStore implements AccessProgress {
  constructor(
    private readonly db: Db,
    private readonly packageId: string,
  ) {}

  party(accountId: string): Promise<string | null> {
    return accountParty(this.db, accountId);
  }

  async trader(accountId: string): Promise<string | null> {
    const row = await this.db
      .selectFrom('accounts as a')
      .innerJoin('onboardings as o', 'o.account_id', 'a.id')
      .select('a.party_id')
      .where('a.id', '=', accountId)
      .where('o.review_decision', '=', 'APPROVED')
      .where('o.party_confirmed_at', 'is not', null)
      .where((eb) =>
        eb.exists(eb.selectFrom('onboarding_steps').select('onboarding_id').whereRef('onboarding_id', '=', 'o.id')),
      )
      .where((eb) =>
        eb.not(
          eb.exists(
            eb
              .selectFrom('onboarding_steps')
              .select('onboarding_id')
              .whereRef('onboarding_id', '=', 'o.id')
              .where('status', '!=', 'CONFIRMED'),
          ),
        ),
      )
      .executeTakeFirst();
    return row?.party_id ?? null;
  }

  async pools(): Promise<string[]> {
    const rows = await this.db
      .selectFrom('pools')
      .select('pool_id')
      .where('active', '=', true)
      .where('package_id', '=', this.packageId)
      .orderBy('name')
      .execute();
    return rows.map((row) => row.pool_id);
  }

  async list(accountId?: string): Promise<AccessRequest[]> {
    let query = this.rows();
    if (accountId !== undefined) query = query.where('account_id', '=', accountId);
    return (await query.orderBy('r.created_at', 'desc').orderBy('r.id', 'desc').execute()).map(request);
  }

  async get(id: string): Promise<AccessRequest> {
    const row = await this.rows().where('r.id', '=', id).executeTakeFirst();
    if (!row) throw new NotFound();
    return request(row);
  }

  async request(account: Account, poolId: string, trader: string): Promise<AccessRequest> {
    return this.db.transaction().execute(async (trx) => {
      // Lock the account so concurrent requests for the same pool return the same open request.
      await trx.selectFrom('accounts').select('id').where('id', '=', account.id).forUpdate().executeTakeFirstOrThrow();
      const existing = await trx
        .selectFrom('pool_access_requests')
        .select('id')
        .where('account_id', '=', account.id)
        .where('pool_id', '=', poolId)
        .where('status', 'in', ['PENDING', 'APPROVING'])
        .executeTakeFirst();
      if (existing) return new PoolAccessStore(trx, this.packageId).get(existing.id);
      const id = randomUUID();
      await trx
        .insertInto('pool_access_requests')
        .values({
          id,
          account_id: account.id,
          pool_id: poolId,
          trader,
          status: 'PENDING',
          attestation_command_id: randomUUID(),
          access_command_id: randomUUID(),
        })
        .execute();
      return new PoolAccessStore(trx, this.packageId).get(id);
    });
  }

  async decide(id: string, action: 'approve' | 'reject', operator: string, offset: bigint): Promise<AccessRequest> {
    return this.db.transaction().execute(async (trx) => {
      const row = await trx
        .selectFrom('pool_access_requests')
        .selectAll()
        .where('id', '=', id)
        .forUpdate()
        .executeTakeFirst();
      if (!row) throw new NotFound();
      const repeated =
        action === 'approve' ? ['APPROVING', 'APPROVED'].includes(row.status) : row.status === 'REJECTED';
      if (row.status !== 'PENDING' && !repeated) throw new Conflict('This access request already has a decision');
      if (!repeated)
        await trx
          .updateTable('pool_access_requests')
          .set({
            status: action === 'approve' ? 'APPROVING' : 'REJECTED',
            operator,
            begin_offset: offset,
            updated_at: sql`now()`,
          })
          .where('id', '=', id)
          .execute();
      return new PoolAccessStore(trx, this.packageId).get(id);
    });
  }

  async pending(): Promise<AccessApproval[]> {
    return (await this.rows().where('r.status', '=', 'APPROVING').orderBy('r.created_at').execute()).map((row) => {
      if (row.operator === null || row.begin_offset === null)
        throw new Error('Access approval lacks its ledger identity');
      return {
        ...request(row),
        operator: row.operator,
        beginOffset: row.begin_offset,
        attestationCommandId: row.attestation_command_id,
        accessCommandId: row.access_command_id,
      };
    });
  }

  async finish(id: string, status: 'APPROVED' | 'FAILED', error?: string): Promise<void> {
    await this.db
      .updateTable('pool_access_requests')
      .set({ status, error: error ?? null, updated_at: sql`now()` })
      .where('id', '=', id)
      .where('status', '=', 'APPROVING')
      .execute();
  }

  private rows() {
    return this.db
      .selectFrom('pool_access_requests as r')
      .innerJoin('accounts as a', 'a.id', 'r.account_id')
      .selectAll('r')
      .select('a.display_name');
  }
}
