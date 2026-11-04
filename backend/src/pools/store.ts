import { sql, type Kysely, type Selectable } from 'kysely';
import { Value } from 'typebox/value';
import { DEMO_PARTIES } from '../demo/parties.js';
import { accountParty } from '../iam/accounts.js';
import { isUniqueViolation, type Database, type PoolProposalsTable, type PoolsTable } from '../platform/database.js';
import { Conflict, NotFound, PoolPaused } from '../platform/errors.js';
import { stored } from '../platform/stored.js';
import { isoInstant } from '../platform/time.js';
import { sameNumeric } from '../platform/decimal.js';
import {
  pairKey,
  type CreateProposal,
  type LedgerPool,
  type PendingProposal,
  type PendingDecision,
  type PoolDecision,
  type PoolDetail,
  type Proposal,
  type ProposalStatus,
  ProposalTerms,
  Terms,
} from './model.js';
import type { PoolAuthorityProgress, PoolProgress } from './ports.js';

type Executor = Kysely<Database>;
type ProposalRow = Selectable<PoolProposalsTable> & { display_name: string; decision_pending: boolean };

/** Statuses still eligible for command or DVV decision reconciliation. */
const UNDECIDED: readonly ProposalStatus[] = ['SUBMITTING', 'PENDING', 'UNRESOLVED'];
const FINAL: readonly ProposalStatus[] = ['CREATED', 'REJECTED', 'WITHDRAWN', 'FAILED'];
const REFRESH_FAILED = 'Status could not be refreshed. Retrying.';
const OPERATOR_CHANGE_PENDING = 'OPERATOR_CHANGE_PENDING';

function required<T>(value: T | null, field: string): T {
  if (value === null) throw new Error(`Stored pool settings have no ${field}`);
  return value;
}

function toProposal(row: ProposalRow): Proposal {
  return {
    proposalId: row.id,
    name: row.name,
    settings: stored('proposal settings', row.settings, (value) =>
      value === null ? null : Value.Decode(ProposalTerms, value),
    ),
    status: row.status,
    createdAt: isoInstant(row.created_at),
    updatedAt: isoInstant(row.updated_at),
    proposedBy: row.display_name,
    proposalCid: row.proposal_cid,
    factoryId: row.factory_id,
    poolId: row.pool_id,
    updateId: row.update_id,
    error: row.error,
    decisionPending: row.decision_pending,
  };
}

function toDetail(row: Selectable<PoolsTable>): PoolDetail {
  return {
    poolId: row.pool_id,
    name: row.name,
    paused: row.paused_at !== null,
    pausedAt: row.paused_at === null ? null : isoInstant(row.paused_at),
    settings: stored('pool settings', required(row.settings, 'settings'), (value) =>
      value === null ? null : Value.Decode(Terms, value),
    ),
    configId: row.config_id,
    stateId: row.state_id,
    packageId: row.package_id,
    createdAt: row.created_at === null ? null : isoInstant(row.created_at),
    updatedAt: isoInstant(row.updated_at),
  };
}

/**
 * Stores pool proposals, the catalog and unique claims for each instrument pair.
 * Status predicates and row locks guard proposal transitions.
 */
export class PoolStore implements PoolProgress, PoolAuthorityProgress {
  private pendingCheck: Promise<boolean> | undefined;

  constructor(private readonly db: Executor) {}

  async dvv(): Promise<string> {
    const row = await this.db
      .selectFrom('fixture_parties')
      .select('party_id')
      .where('name', '=', DEMO_PARTIES.dvv.name)
      .executeTakeFirstOrThrow();
    return row.party_id;
  }

  party(accountId: string): Promise<string | null> {
    return accountParty(this.db, accountId);
  }

  private proposalQuery(db: Executor, operatorParty?: string) {
    const query = db
      .selectFrom('pool_proposals as p')
      .innerJoin('accounts as a', 'a.id', 'p.proposed_by')
      .leftJoin('pool_proposal_decisions as d', 'd.proposal_id', 'p.id')
      .selectAll('p')
      .select(['a.display_name', sql<boolean>`d.proposal_id IS NOT NULL`.as('decision_pending')]);
    return operatorParty === undefined ? query : query.where('a.party_id', '=', operatorParty);
  }

  get(id: string, operatorParty?: string): Promise<Proposal> {
    return this.getIn(this.db, id, operatorParty);
  }

  private async getIn(db: Executor, id: string, operatorParty?: string): Promise<Proposal> {
    const row = await this.proposalQuery(db, operatorParty).where('p.id', '=', id).executeTakeFirst();
    if (!row) throw new NotFound();
    return toProposal(row);
  }

  async proposals(operatorParty?: string): Promise<Proposal[]> {
    const rows = await this.proposalQuery(this.db, operatorParty)
      .orderBy('p.created_at', 'desc')
      .orderBy('p.id')
      .execute();
    return rows.map(toProposal);
  }

  hasPending(): Promise<boolean> {
    if (this.pendingCheck) return this.pendingCheck;
    // Operator contexts share this global predicate only while its query is in flight.
    this.pendingCheck = this.db
      .selectFrom('pool_proposals')
      .select('id')
      .where('status', 'in', UNDECIDED)
      .limit(1)
      .executeTakeFirst()
      .then((row) => row !== undefined)
      .finally(() => {
        this.pendingCheck = undefined;
      });
    return this.pendingCheck;
  }

  async pending(operatorParty?: string): Promise<PendingProposal[]> {
    const rows = await this.proposalQuery(this.db, operatorParty)
      .where('p.status', 'in', UNDECIDED)
      .orderBy('p.created_at')
      .execute();
    return rows.map((row) => ({ proposal: toProposal(row), commandId: row.command_id, beginOffset: row.begin_offset }));
  }

  async decisions(): Promise<PendingDecision[]> {
    const rows = await this.proposalQuery(this.db)
      .where('d.proposal_id', 'is not', null)
      .select(['d.action', 'd.initial_ratio', 'd.lp_allocation_factory', 'd.lp_settlement_factory'])
      .orderBy('p.created_at')
      .execute();
    return rows.map((row) => ({
      proposal: toProposal(row),
      beginOffset: row.begin_offset,
      decision:
        row.action === 'accept'
          ? {
              action: 'accept',
              initialRatio: required(row.initial_ratio, 'decision ratio'),
              lpAllocationFactory: required(row.lp_allocation_factory, 'LP allocation factory'),
              lpSettlementFactory: required(row.lp_settlement_factory, 'LP settlement factory'),
            }
          : { action: 'reject' },
    }));
  }

  /**
   * Claims a DVV decision atomically against withdrawal. Repeating acceptance of a CREATED proposal
   * with the same initial ratio can create a missing first grant. Ledger recovery rejects attempts
   * to restore revoked authority.
   */
  async claimDecision(id: string, decision: PoolDecision): Promise<PendingDecision | undefined> {
    return this.db.transaction().execute(async (trx) => {
      const proposal = await trx
        .selectFrom('pool_proposals')
        .selectAll()
        .where('id', '=', id)
        .forUpdate()
        .executeTakeFirstOrThrow();
      const existing = await trx
        .selectFrom('pool_proposal_decisions')
        .select('proposal_id')
        .where('proposal_id', '=', id)
        .executeTakeFirst();
      if (existing || proposal.proposal_cid === null) return undefined;
      if (proposal.status === 'CREATED' && decision.action === 'accept') {
        if (proposal.pool_id === null) throw new Error('Accepted proposal has no pool');
        const pool = await trx
          .selectFrom('pools')
          .selectAll()
          .where('pool_id', '=', proposal.pool_id)
          .executeTakeFirstOrThrow();
        if (!sameNumeric(toDetail(pool).settings.initialRatio, decision.initialRatio)) {
          throw new Conflict('The pool was accepted with another initial ratio');
        }
      } else if (proposal.status !== 'PENDING') return undefined;
      await trx
        .insertInto('pool_proposal_decisions')
        .values({
          proposal_id: id,
          action: decision.action,
          initial_ratio: decision.action === 'accept' ? decision.initialRatio : null,
          lp_allocation_factory: decision.action === 'accept' ? decision.lpAllocationFactory : null,
          lp_settlement_factory: decision.action === 'accept' ? decision.lpSettlementFactory : null,
        })
        .execute();
      await trx
        .updateTable('pool_proposals')
        .set({
          status: proposal.status === 'PENDING' ? 'SUBMITTING' : proposal.status,
          error: 'Decision confirmation pending. Retrying.',
          updated_at: sql`now()`,
        })
        .where('id', '=', id)
        .execute();
      return { proposal: await this.getIn(trx, id), decision, beginOffset: proposal.begin_offset };
    });
  }

  completeDecision(id: string): Promise<void> {
    return this.endDecision(id, null);
  }

  failedDecision(id: string): Promise<void> {
    return this.endDecision(id, 'The decision could not be completed. Check the proposal before retrying.');
  }

  private async endDecision(id: string, error: string | null): Promise<void> {
    await this.db.transaction().execute(async (trx) => {
      await trx
        .updateTable('pool_proposals')
        .set({
          status: sql`CASE WHEN status IN ('SUBMITTING','UNRESOLVED') THEN 'PENDING' ELSE status END`,
          error,
          updated_at: sql`now()`,
        })
        .where('id', '=', id)
        .where(sql<boolean>`EXISTS (SELECT 1 FROM pool_proposal_decisions WHERE proposal_id=pool_proposals.id)`)
        .execute();
      await trx.deleteFrom('pool_proposal_decisions').where('proposal_id', '=', id).execute();
    });
  }

  async decisionError(id: string): Promise<void> {
    await this.db
      .updateTable('pool_proposals')
      .set({
        error: sql`CASE WHEN status='CREATED' THEN 'Settlement authorization pending. Retrying.'
          ELSE 'Decision confirmation pending. Retrying.' END`,
      })
      .where('id', '=', id)
      .where(sql<boolean>`EXISTS (SELECT 1 FROM pool_proposal_decisions WHERE proposal_id=pool_proposals.id)`)
      .execute();
  }

  /** Records the proposal and claims its pair in one transaction; the proposal id is its command id. */
  async reserve(
    id: string,
    input: CreateProposal,
    settings: ProposalTerms,
    factoryId: string,
    accountId: string,
    offset: bigint,
  ): Promise<Proposal> {
    try {
      return await this.db.transaction().execute(async (trx) => {
        await trx
          .insertInto('pool_proposals')
          .values({
            id,
            name: input.name,
            settings: JSON.stringify(settings),
            factory_id: factoryId,
            proposed_by: accountId,
            status: 'SUBMITTING',
            command_id: id,
            begin_offset: offset,
          })
          .execute();
        await trx
          .insertInto('pool_pair_claims')
          .values({ pair_key: pairKey(settings.baseInstrumentId, settings.quoteInstrumentId), proposal_id: id })
          .execute();
        return this.getIn(trx, id);
      });
    } catch (error) {
      if (isUniqueViolation(error)) throw new Conflict('A pool or pending proposal already exists for this pair');
      throw error;
    }
  }

  async proposed(id: string, proposalCid: string, updateId: string): Promise<void> {
    await this.db
      .updateTable('pool_proposals')
      .set({ proposal_cid: proposalCid, update_id: updateId, status: 'PENDING', error: null, updated_at: sql`now()` })
      .where('id', '=', id)
      .where('proposal_cid', 'is', null)
      .where('status', 'in', ['SUBMITTING', 'UNRESOLVED'])
      .execute();
  }

  async unresolved(id: string): Promise<void> {
    await this.db
      .updateTable('pool_proposals')
      .set({ status: 'UNRESOLVED', error: 'Confirmation pending', updated_at: sql`now()` })
      .where('id', '=', id)
      .where('status', '=', 'SUBMITTING')
      .execute();
  }

  /** A rejected proposal fails and releases its pair; a rejected withdrawal stays pending. */
  async failedSubmission(id: string, withdrawal: boolean): Promise<void> {
    await this.db.transaction().execute(async (trx) => {
      const result = await trx
        .updateTable('pool_proposals')
        .set({
          status: withdrawal ? 'PENDING' : 'FAILED',
          error: withdrawal
            ? 'Withdrawal was rejected. Try again.'
            : 'Canton rejected the proposal. Create a new proposal.',
          updated_at: sql`now()`,
        })
        .where('id', '=', id)
        .where('status', '=', 'SUBMITTING')
        .executeTakeFirst();
      if (result.numUpdatedRows === 1n && !withdrawal) {
        await trx.deleteFrom('pool_pair_claims').where('proposal_id', '=', id).execute();
      }
    });
  }

  async reconciliationError(id: string, failed: boolean): Promise<void> {
    if (failed) {
      await this.db
        .updateTable('pool_proposals')
        .set({ error: REFRESH_FAILED })
        .where('id', '=', id)
        .where('status', 'in', UNDECIDED)
        .where(sql<boolean>`error IS DISTINCT FROM ${REFRESH_FAILED}`)
        .execute();
    } else {
      await this.db
        .updateTable('pool_proposals')
        .set({ error: null })
        .where('id', '=', id)
        .where('error', '=', REFRESH_FAILED)
        .execute();
    }
  }

  /** Records the final ledger outcome once; a created pool retains its pair claim, other outcomes release it. */
  async finish(id: string, status: ProposalStatus, updateId: string, pool: LedgerPool | null): Promise<void> {
    await this.db.transaction().execute(async (trx) => {
      const current = await trx
        .selectFrom('pool_proposals')
        .select('status')
        .where('id', '=', id)
        .forUpdate()
        .executeTakeFirstOrThrow();
      if (FINAL.includes(current.status)) return;
      if (pool) {
        await this.save(pool, trx);
        await trx
          .updateTable('pools')
          .set({ name: pool.name, created_at: sql`COALESCE(created_at, ${pool.createdAt}::timestamptz)` })
          .where('pool_id', '=', pool.poolId)
          .execute();
      }
      await trx
        .updateTable('pool_proposals')
        .set({
          status,
          pool_id: pool?.poolId ?? null,
          update_id: updateId,
          error:
            status === 'CREATED'
              ? sql`CASE WHEN EXISTS (SELECT 1 FROM pool_proposal_decisions WHERE proposal_id=pool_proposals.id AND action='accept')
                  THEN 'Settlement authorization pending. Retrying.' ELSE NULL END`
              : null,
          updated_at: sql`now()`,
        })
        .where('id', '=', id)
        .execute();
      if (pool) {
        await trx.updateTable('pool_pair_claims').set({ pool_id: pool.poolId }).where('proposal_id', '=', id).execute();
      } else {
        await trx.deleteFrom('pool_pair_claims').where('proposal_id', '=', id).execute();
      }
    });
  }

  async claimWithdrawal(id: string, commandId: string): Promise<boolean> {
    const result = await this.db
      .updateTable('pool_proposals')
      .set({ status: 'SUBMITTING', command_id: commandId, error: null, updated_at: sql`now()` })
      .where('id', '=', id)
      .where('status', '=', 'PENDING')
      .where(sql<boolean>`NOT EXISTS (SELECT 1 FROM pool_proposal_decisions WHERE proposal_id=pool_proposals.id)`)
      .executeTakeFirst();
    return result.numUpdatedRows === 1n;
  }

  /** Persists ledger changes while preserving the name, creation time and unchanged rows. */
  async save(pool: LedgerPool, db: Executor = this.db): Promise<void> {
    await db
      .insertInto('pools')
      .values({
        pool_id: pool.poolId,
        config_id: pool.configId,
        state_id: pool.stateId,
        package_id: pool.packageId,
        name: pool.name,
        active: true,
        settings: JSON.stringify(pool.settings),
        created_at: pool.createdAt,
        updated_at: sql`now()`,
      })
      .onConflict((conflict) =>
        conflict.column('pool_id').doUpdateSet((excluded) => ({
          config_id: excluded.ref('excluded.config_id'),
          state_id: excluded.ref('excluded.state_id'),
          settings: excluded.ref('excluded.settings'),
          active: true,
          created_at: sql`COALESCE(pools.created_at, excluded.created_at)`,
          updated_at: excluded.ref('excluded.updated_at'),
        })).where(sql<boolean>`pools.config_id IS DISTINCT FROM excluded.config_id
            OR pools.state_id IS DISTINCT FROM excluded.state_id
            OR pools.settings IS DISTINCT FROM excluded.settings
            OR NOT pools.active
            OR (pools.created_at IS NULL AND excluded.created_at IS NOT NULL)`),
      )
      .execute();
    await db
      .insertInto('pool_pair_claims')
      .values({
        pair_key: pairKey(pool.settings.baseInstrumentId, pool.settings.quoteInstrumentId),
        pool_id: pool.poolId,
      })
      .onConflict((conflict) => conflict.column('pair_key').doNothing())
      .execute();
  }

  async names(): Promise<Map<string, string>> {
    const rows = await this.db.selectFrom('pools').select(['pool_id', 'name']).execute();
    return new Map(rows.map((row) => [row.pool_id, row.name]));
  }

  async pools(packageId: string): Promise<PoolDetail[]> {
    const rows = await this.db
      .selectFrom('pools')
      .selectAll()
      .where('active', '=', true)
      .where('package_id', '=', packageId)
      .where('settings', 'is not', null)
      .orderBy('name')
      .orderBy('pool_id')
      .execute();
    return rows.map(toDetail);
  }

  async pool(id: string, packageId: string): Promise<PoolDetail> {
    const row = await this.db
      .selectFrom('pools')
      .selectAll()
      .where('pool_id', '=', id)
      .where('package_id', '=', packageId)
      .where('active', '=', true)
      .where('settings', 'is not', null)
      .executeTakeFirst();
    if (!row) throw new NotFound();
    return toDetail(row);
  }

  async setPaused(id: string, paused: boolean, packageId: string): Promise<PoolDetail> {
    const row = await this.db
      .updateTable('pools')
      .set({ paused_at: paused ? sql`COALESCE(paused_at, clock_timestamp())` : null })
      .where('pool_id', '=', id)
      .where('package_id', '=', packageId)
      .where('active', '=', true)
      .where('settings', 'is not', null)
      .$if(!paused, (query) => query.where('operator_change_from', 'is', null))
      .returningAll()
      .executeTakeFirst();
    if (!row) {
      await this.pool(id, packageId);
      throw new Conflict('Operator change must finish before trading resumes', OPERATOR_CHANGE_PENDING);
    }
    return toDetail(row);
  }

  /**
   * Call before the ledger proposal to pause admission and persist the previous operator for
   * cancellation recovery. Unpausing is blocked until the sweep clears the operator-change record.
   */
  async beginOperatorChange(poolId: string, previousOperator: string): Promise<void> {
    const result = await this.db
      .updateTable('pools')
      .set({
        paused_at: sql`COALESCE(paused_at, clock_timestamp())`,
        operator_change_from: previousOperator,
      })
      .where('pool_id', '=', poolId)
      .where('active', '=', true)
      .where((eb) => eb.or([eb('operator_change_from', 'is', null), eb('operator_change_from', '=', previousOperator)]))
      .executeTakeFirst();
    if (result.numUpdatedRows === 1n) return;
    const row = await this.db
      .selectFrom('pools')
      .select('pool_id')
      .where('pool_id', '=', poolId)
      .where('active', '=', true)
      .executeTakeFirst();
    if (!row) throw new NotFound();
    throw new Conflict('Another operator change is still pending', OPERATOR_CHANGE_PENDING);
  }

  async requireTrading(poolId: string): Promise<void> {
    const row = await this.db.selectFrom('pools').select('paused_at').where('pool_id', '=', poolId).executeTakeFirst();
    if (!row) throw new NotFound();
    if (row.paused_at !== null) throw new PoolPaused();
  }
}
