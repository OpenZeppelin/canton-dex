import { Mutex } from 'async-mutex';
import type { FastifyBaseLogger } from 'fastify';
import { requireRole, type Account } from '../iam/accounts.js';
import { plainAmount, sameNumeric } from '../platform/decimal.js';
import { AccessDenied, Conflict } from '../platform/errors.js';
import type { PendingDecision, PoolAcceptanceOptions, PoolDecision, Proposal } from './model.js';
import { PoolDecisionObsolete, PoolRejected, type PoolAuthorityLedger, type PoolAuthorityProgress } from './ports.js';

function sameDecision(left: PoolDecision, right: PoolDecision): boolean {
  if (left.action !== right.action) return false;
  return (
    left.action === 'reject' ||
    (right.action === 'accept' &&
      sameNumeric(left.initialRatio, right.initialRatio) &&
      left.lpAllocationFactory === right.lpAllocationFactory &&
      left.lpSettlementFactory === right.lpSettlementFactory)
  );
}

function finalOutcome(proposal: Proposal): boolean {
  return ['CREATED', 'REJECTED', 'WITHDRAWN', 'FAILED'].includes(proposal.status);
}

function matches(proposal: Proposal, decision: PoolDecision): boolean {
  return proposal.status === (decision.action === 'accept' ? 'CREATED' : 'REJECTED');
}

/**
 * Approves or rejects pool proposals for the configured DVV account and Canton party.
 * Submits decisions with the DVV service identity. Persisted decisions recover pool creation and
 * the operator's initial settlement grant after a lost response or backend restart.
 */
export class PoolAuthorityWorkflow {
  private readonly lock = new Mutex();

  constructor(
    private readonly store: PoolAuthorityProgress,
    private readonly ledger: PoolAuthorityLedger,
    private readonly log: Pick<FastifyBaseLogger, 'warn'>,
  ) {}

  async options(account: Account): Promise<PoolAcceptanceOptions> {
    await this.authorize(account);
    return this.ledger.options();
  }

  async proposals(account: Account): Promise<Proposal[]> {
    const dvv = await this.authorize(account);
    return (await this.store.proposals()).filter((proposal) => proposal.settings.dvv === dvv);
  }

  async decide(
    account: Account,
    id: string,
    decision: PoolDecision,
  ): Promise<{ proposal: Proposal; pending: boolean }> {
    return this.lock.runExclusive(async () => {
      const dvv = await this.authorize(account);
      if (decision.action === 'accept') plainAmount(decision.initialRatio, false);
      const proposal = await this.store.get(id);
      if (proposal.settings.dvv !== dvv) throw new AccessDenied('The proposal belongs to another pool authority');
      if (proposal.status === 'REJECTED' && decision.action === 'reject') return { proposal, pending: false };
      if (finalOutcome(proposal) && !matches(proposal, decision)) throw new Conflict('The proposal is already decided');
      const existing = (await this.store.decisions()).find((pending) => pending.proposal.proposalId === id);
      if (existing && !sameDecision(existing.decision, decision)) {
        throw new Conflict('Another decision is awaiting confirmation');
      }
      const pending = existing ?? (await this.store.claimDecision(id, decision));
      if (!pending) {
        throw new Conflict('Only a confirmed pending proposal can be decided');
      }
      return this.attempt(pending, existing !== undefined);
    });
  }

  async reconcile(): Promise<void> {
    await this.lock.runExclusive(async () => {
      for (const pending of await this.store.decisions()) {
        try {
          await this.attempt(pending, true);
        } catch (error) {
          this.log.warn({ err: error, proposal: pending.proposal.proposalId }, 'Pool authority recovery failed');
        }
      }
    });
  }

  private async authorize(account: Account): Promise<string> {
    requireRole(account, 'DVV');
    const dvv = await this.store.dvv();
    if ((await this.store.party(account.id)) !== dvv) throw new AccessDenied('The account has no pool authority');
    return dvv;
  }

  private async attempt(pending: PendingDecision, retry: boolean): Promise<{ proposal: Proposal; pending: boolean }> {
    const { proposal, decision } = pending;
    const id = proposal.proposalId;
    let failure: unknown;
    try {
      await this.ledger.decide(pending);
    } catch (error) {
      failure = error;
    }
    let confirmationRead = false;
    try {
      const confirmed = await this.ledger.recover(pending);
      if (confirmed) await this.store.finish(id, confirmed.status, confirmed.updateId, confirmed.pool);
      confirmationRead = true;
    } catch (error) {
      this.log.warn({ err: error, proposal: id }, 'Pool decision confirmation could not be read');
    }
    const current = await this.store.get(id);
    if (finalOutcome(current) && !matches(current, decision)) {
      await this.store.completeDecision(id);
      throw new Conflict('The proposal was already decided by another action');
    }
    if (current.status === 'REJECTED' && decision.action === 'reject') {
      await this.store.completeDecision(id);
      return { proposal: await this.store.get(id), pending: false };
    }
    const obsolete = failure instanceof PoolDecisionObsolete;
    const decisionRefused = current.status !== 'CREATED' && (obsolete || (!retry && failure instanceof PoolRejected));
    const blocked = failure instanceof Conflict && !obsolete && (!retry || current.status === 'CREATED');
    if (confirmationRead && (decisionRefused || blocked)) {
      await this.store.failedDecision(id);
      throw failure instanceof Conflict ? failure : new Conflict('Canton rejected the pool decision.');
    }
    if (failure === undefined && matches(current, decision)) {
      await this.store.completeDecision(id);
      return { proposal: await this.store.get(id), pending: false };
    }
    await this.store.decisionError(id);
    if (failure !== undefined) {
      this.log.warn({ err: failure, proposal: id }, 'Pool decision awaits confirmation');
    }
    return { proposal: await this.store.get(id), pending: true };
  }
}
