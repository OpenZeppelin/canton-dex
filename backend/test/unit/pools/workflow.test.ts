import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import type { Account } from '../../../src/iam/accounts.js';
import { AccessDenied, Conflict } from '../../../src/platform/errors.js';
import { PoolAuthorityWorkflow } from '../../../src/pools/authority.js';
import type {
  CreateProposal,
  LedgerPool,
  PendingProposal,
  PendingDecision,
  PoolAcceptanceOptions,
  PoolDecision,
  Proposal,
  ProposalStatus,
  ProposalTerms,
} from '../../../src/pools/model.js';
import {
  PoolRejected,
  PoolDecisionObsolete,
  type PoolAuthorityLedger,
  type PoolAuthorityProgress,
  type PoolConfirmation,
  type PoolLedger,
  type PoolProgress,
} from '../../../src/pools/ports.js';
import { PoolWorkflow } from '../../../src/pools/workflow.js';
import type { InstrumentCatalog } from '../../../src/tokens/model.js';

const SILENT_LOG = { info: () => undefined, warn: () => undefined };
const LP_FACTORIES = { lpAllocationFactory: 'lp-allocation', lpSettlementFactory: 'lp-settlement' };
const OPERATOR: Account = {
  id: randomUUID(),
  issuer: 'issuer',
  subject: 'operator',
  displayName: 'Operator',
  role: 'OPERATOR',
};
const INPUT: CreateProposal = {
  name: 'A/B',
  baseInstrumentId: { admin: 'admin', id: 'A' },
  quoteInstrumentId: { admin: 'admin', id: 'B' },
  feeBps: '30',
};
const CATALOG: InstrumentCatalog = {
  instruments: () =>
    Promise.resolve([
      { admin: 'admin', id: 'A', symbol: 'A', decimals: 6 },
      { admin: 'admin', id: 'B', symbol: 'B', decimals: 6 },
    ]),
};

class Ledger implements PoolLedger {
  readonly packageId = 'package';
  failure: Error | undefined;
  recoveryFailure = false;
  submissions = 0;
  evidence: PoolConfirmation[] = [];

  operator(): Promise<string> {
    return Promise.resolve('operator');
  }

  offset(): Promise<bigint> {
    return Promise.resolve(42n);
  }

  factory(): Promise<string> {
    return Promise.resolve('factory');
  }

  pools(): Promise<LedgerPool[]> {
    return Promise.resolve([]);
  }

  propose(): Promise<PoolConfirmation> {
    this.submissions += 1;
    if (this.failure) return Promise.reject(this.failure);
    return Promise.resolve({ proposalCid: 'proposal-cid', status: 'PENDING', updateId: 'update', pool: null });
  }

  withdraw(proposal: Proposal): Promise<PoolConfirmation> {
    this.submissions += 1;
    if (this.failure) return Promise.reject(this.failure);
    return Promise.resolve({
      proposalCid: proposal.proposalCid ?? '',
      status: 'WITHDRAWN',
      updateId: 'withdraw',
      pool: null,
    });
  }

  recover(pending: PendingProposal): Promise<PoolConfirmation[]> {
    expect(pending.beginOffset).toBe(42n);
    if (this.recoveryFailure) return Promise.reject(new Error('ledger unavailable'));
    return Promise.resolve(this.evidence);
  }
}

function unexpected(method: string): () => Promise<never> {
  return () => Promise.reject(new Error(`Unexpected ${method}`));
}

/** Keeps a proposal's progress and pair claim in memory. */
class Progress implements PoolProgress, PoolAuthorityProgress {
  proposal: Proposal | undefined;
  claimed = false;
  decision: PoolDecision | undefined;
  partyId: string | null = 'dvv';

  private current(): Proposal {
    if (!this.proposal) throw new Error('No proposal');
    return this.proposal;
  }

  private phase(status: ProposalStatus, proposalCid: string | null, error: string | null): void {
    this.proposal = { ...this.current(), status, proposalCid, poolId: null, updateId: null, error };
  }

  dvv(): Promise<string> {
    return Promise.resolve('dvv');
  }

  party(): Promise<string | null> {
    return Promise.resolve(this.partyId);
  }

  proposals(): Promise<Proposal[]> {
    return Promise.resolve([this.current()]);
  }

  decisions(): Promise<PendingDecision[]> {
    return Promise.resolve(
      this.decision ? [{ proposal: this.current(), decision: this.decision, beginOffset: 42n }] : [],
    );
  }

  claimDecision(_id: string, decision: PoolDecision): Promise<PendingDecision | undefined> {
    const proposal = this.current();
    if (
      this.decision ||
      (proposal.status !== 'PENDING' && !(proposal.status === 'CREATED' && decision.action === 'accept'))
    )
      return Promise.resolve(undefined);
    this.decision = decision;
    this.proposal = {
      ...proposal,
      status: proposal.status === 'PENDING' ? 'SUBMITTING' : proposal.status,
      error: 'Confirmation pending',
      decisionPending: true,
    };
    return Promise.resolve({ proposal: this.current(), decision, beginOffset: 42n });
  }

  completeDecision(): Promise<void> {
    this.decision = undefined;
    this.proposal = { ...this.current(), error: null, decisionPending: false };
    return Promise.resolve();
  }

  failedDecision(): Promise<void> {
    this.decision = undefined;
    this.proposal = {
      ...this.current(),
      status: this.current().status === 'CREATED' ? 'CREATED' : 'PENDING',
      error: 'Decision failed',
      decisionPending: false,
    };
    return Promise.resolve();
  }

  decisionError(): Promise<void> {
    this.proposal = { ...this.current(), error: 'Decision confirmation pending. Retrying.' };
    return Promise.resolve();
  }

  names(): Promise<ReadonlyMap<string, string>> {
    return Promise.resolve(new Map());
  }

  reserve(id: string, input: CreateProposal, settings: ProposalTerms, factoryId: string): Promise<Proposal> {
    if (this.claimed) return Promise.reject(new Conflict('Pair claimed'));
    this.claimed = true;
    this.proposal = {
      proposalId: id,
      name: input.name,
      settings,
      status: 'SUBMITTING',
      createdAt: '1970-01-01T00:00:00Z',
      updatedAt: '1970-01-01T00:00:00Z',
      proposedBy: 'Operator',
      proposalCid: null,
      factoryId,
      poolId: null,
      updateId: null,
      error: null,
      decisionPending: false,
    };
    return Promise.resolve(this.proposal);
  }

  get(): Promise<Proposal> {
    return Promise.resolve(this.current());
  }

  hasPending(): Promise<boolean> {
    return Promise.resolve(
      this.proposal !== undefined && ['SUBMITTING', 'PENDING', 'UNRESOLVED'].includes(this.proposal.status),
    );
  }

  pending(_operatorParty?: string): Promise<readonly PendingProposal[]> {
    const proposal = this.current();
    return Promise.resolve([{ proposal, commandId: proposal.proposalId, beginOffset: 42n }]);
  }

  proposed(_id: string, proposalCid: string): Promise<void> {
    this.phase('PENDING', proposalCid, null);
    return Promise.resolve();
  }

  unresolved(): Promise<void> {
    this.phase('UNRESOLVED', this.current().proposalCid, 'Confirmation pending');
    return Promise.resolve();
  }

  failedSubmission(_id: string, withdrawal: boolean): Promise<void> {
    this.phase(withdrawal ? 'PENDING' : 'FAILED', this.current().proposalCid, 'Command rejected');
    if (!withdrawal) this.claimed = false;
    return Promise.resolve();
  }

  claimWithdrawal(): Promise<boolean> {
    if (this.current().status !== 'PENDING' || this.decision) return Promise.resolve(false);
    this.phase('SUBMITTING', this.current().proposalCid, null);
    return Promise.resolve(true);
  }

  finish(_id: string, status: ProposalStatus, _updateId: string, pool: LedgerPool | null): Promise<void> {
    this.proposal = { ...this.current(), status, poolId: pool?.poolId ?? null, error: null };
    this.claimed = pool !== null;
    return Promise.resolve();
  }

  reconciliationError(_id: string, failed: boolean): Promise<void> {
    this.phase(this.current().status, this.current().proposalCid, failed ? 'Refresh failed' : null);
    return Promise.resolve();
  }

  save: PoolProgress['save'] = unexpected('save');

  pools: PoolProgress['pools'] = unexpected('pools');

  pool: PoolProgress['pool'] = unexpected('pool');

  setPaused: PoolProgress['setPaused'] = unexpected('pause');
}

function fixture() {
  const store = new Progress();
  const ledger = new Ledger();
  return { store, ledger, workflow: new PoolWorkflow(store, ledger, CATALOG, SILENT_LOG) };
}

describe('pool workflow', () => {
  it('a rejected proposal releases its pair and allows a corrected attempt', async () => {
    const { store, ledger, workflow } = fixture();
    ledger.failure = new PoolRejected(new Error('invalid factory'));
    expect((await workflow.create(INPUT, OPERATOR)).status).toBe('FAILED');
    expect(store.claimed).toBe(false);
    ledger.failure = undefined;
    expect((await workflow.create(INPUT, OPERATOR)).status).toBe('PENDING');
    expect(ledger.submissions).toBe(2);
  });

  it('a rejected withdrawal retains the proposal and can be retried', async () => {
    const { store, ledger, workflow } = fixture();
    const proposal = await workflow.create(INPUT, OPERATOR);
    ledger.failure = new PoolRejected(new Error('permission denied'));
    expect((await workflow.withdraw(proposal.proposalId, OPERATOR)).status).toBe('PENDING');
    expect(store.claimed).toBe(true);
    expect((await store.get()).error).toMatch(/\S/);
    ledger.failure = undefined;
    expect((await workflow.withdraw(proposal.proposalId, OPERATOR)).status).toBe('WITHDRAWN');
    expect(store.claimed).toBe(false);
  });

  it('a lost response is recovered without a retry and keeps the pair reserved', async () => {
    const { store, ledger, workflow } = fixture();
    ledger.failure = new Error('response lost');
    const proposal = await workflow.create(INPUT, OPERATOR);
    expect(proposal.status).toBe('UNRESOLVED');
    expect(store.claimed).toBe(true);
    ledger.evidence = [{ proposalCid: 'proposal-cid', status: 'PENDING', updateId: 'update', pool: null }];
    await new PoolWorkflow(store, ledger, CATALOG, SILENT_LOG).reconcile();
    expect((await store.get()).status).toBe('PENDING');
    expect(ledger.submissions).toBe(1);
  });

  it('a reconciliation failure retains the phase and exposes an error until a successful read', async () => {
    const { store, ledger, workflow } = fixture();
    await workflow.create(INPUT, OPERATOR);
    ledger.recoveryFailure = true;
    await workflow.reconcile();
    expect((await store.get()).status).toBe('PENDING');
    expect((await store.get()).error).toMatch(/\S/);
    ledger.recoveryFailure = false;
    await workflow.reconcile();
    expect((await store.get()).error).toBeNull();
    expect(ledger.submissions).toBe(1);
  });

  it('does not read the ledger when there are no undecided proposals', async () => {
    const { store, ledger, workflow } = fixture();
    const operator = vi.spyOn(ledger, 'operator').mockRejectedValue(new Error('Unexpected identity read'));
    const pending = vi.spyOn(store, 'pending');
    const recover = vi.spyOn(ledger, 'recover');

    await workflow.reconcile();

    expect(operator).not.toHaveBeenCalled();
    expect(pending).not.toHaveBeenCalled();
    expect(recover).not.toHaveBeenCalled();
  });

  it('stops idle ledger reads after a proposal is withdrawn', async () => {
    const { store, ledger, workflow } = fixture();
    const proposal = await workflow.create(INPUT, OPERATOR);
    await workflow.withdraw(proposal.proposalId, OPERATOR);
    const operator = vi.spyOn(ledger, 'operator');
    const pending = vi.spyOn(store, 'pending');
    const recover = vi.spyOn(ledger, 'recover');

    await workflow.reconcile();

    expect(operator).not.toHaveBeenCalled();
    expect(pending).not.toHaveBeenCalled();
    expect(recover).not.toHaveBeenCalled();
  });

  it('reads the current operator for each pending pass and preserves its query scope', async () => {
    const { store, ledger, workflow } = fixture();
    await workflow.create(INPUT, OPERATOR);
    const operator = vi.spyOn(ledger, 'operator');
    const pending = vi.spyOn(store, 'pending');
    const recover = vi.spyOn(ledger, 'recover');

    await workflow.reconcile();
    expect(pending).toHaveBeenLastCalledWith('operator');
    expect(recover).toHaveBeenCalledTimes(1);
    operator.mockResolvedValueOnce('successor');
    pending.mockResolvedValueOnce([]);

    await workflow.reconcile();

    expect(operator).toHaveBeenCalledTimes(2);
    expect(pending).toHaveBeenLastCalledWith('successor');
    expect(recover).toHaveBeenCalledTimes(1);
  });

  it('retries a failed identity read without recovering proposals under an old identity', async () => {
    const { store, ledger, workflow } = fixture();
    await workflow.create(INPUT, OPERATOR);
    const operator = vi.spyOn(ledger, 'operator').mockRejectedValueOnce(new Error('Identity unavailable'));
    const pending = vi.spyOn(store, 'pending');
    const recover = vi.spyOn(ledger, 'recover');

    await expect(workflow.reconcile()).rejects.toThrow('Identity unavailable');
    expect(pending).not.toHaveBeenCalled();
    expect(recover).not.toHaveBeenCalled();

    await workflow.reconcile();

    expect(operator).toHaveBeenCalledTimes(2);
    expect(pending).toHaveBeenCalledExactlyOnceWith('operator');
    expect(recover).toHaveBeenCalledTimes(1);
  });
});

const DVV: Account = { ...OPERATOR, id: randomUUID(), subject: 'dvv', role: 'DVV' };

function accepted(proposal: Proposal, initialRatio: string): PoolConfirmation {
  return {
    proposalCid: proposal.proposalCid ?? '',
    status: 'CREATED',
    updateId: 'accepted',
    pool: {
      poolId: 'pool',
      name: proposal.name,
      configId: 'config',
      stateId: 'state',
      packageId: 'package',
      createdAt: proposal.createdAt,
      settings: {
        ...proposal.settings,
        initialRatio,
        baseAccount: { owner: 'dvv', provider: null, id: 'base' },
        quoteAccount: { owner: 'dvv', provider: null, id: 'quote' },
        lpTokenInstrumentId: { admin: 'dvv', id: 'lp' },
        baseReserve: '0',
        quoteReserve: '0',
        lpTokenSupply: '0',
      },
    },
  };
}

class AuthorityLedger implements PoolAuthorityLedger {
  failure: Error | undefined;
  recoveryFailure = false;
  commitOnFailure = false;
  confirmed: PoolConfirmation | undefined;
  submissions: PoolDecision[] = [];
  creations = 0;

  options(): Promise<PoolAcceptanceOptions> {
    return Promise.resolve({
      allocationFactories: [{ contractId: LP_FACTORIES.lpAllocationFactory, templateId: 'tokens:Registry:Allocation' }],
      settlementFactories: [{ contractId: LP_FACTORIES.lpSettlementFactory, templateId: 'tokens:Registry:Settlement' }],
    });
  }

  decide({ proposal, decision, beginOffset }: PendingDecision): Promise<void> {
    expect(beginOffset).toBe(42n);
    this.submissions.push(decision);
    if (!this.failure || this.commitOnFailure) {
      if (!this.confirmed) {
        if (decision.action === 'accept') {
          this.confirmed = accepted(proposal, decision.initialRatio);
          this.creations += 1;
        } else {
          this.confirmed = {
            proposalCid: proposal.proposalCid ?? '',
            status: 'REJECTED',
            updateId: 'rejected',
            pool: null,
          };
        }
      }
    }
    return this.failure ? Promise.reject(this.failure) : Promise.resolve();
  }

  recover({ beginOffset }: PendingDecision): Promise<PoolConfirmation | undefined> {
    expect(beginOffset).toBe(42n);
    return this.recoveryFailure ? Promise.reject(new Error('History unavailable')) : Promise.resolve(this.confirmed);
  }
}

async function authorityFixture() {
  const { store, workflow: operator } = fixture();
  const proposal = await operator.create(INPUT, OPERATOR);
  const ledger = new AuthorityLedger();
  const workflow = new PoolAuthorityWorkflow(store, ledger, SILENT_LOG);
  return { store, ledger, workflow, operator, proposal };
}

describe('DVV pool decisions', () => {
  it('requires the DVV role and the configured authority party before exposing proposals or submitting', async () => {
    const { store, ledger, workflow, proposal } = await authorityFixture();
    const options = vi.spyOn(ledger, 'options');
    for (const account of [OPERATOR, { ...DVV, role: 'TRADER' as const }]) {
      await expect(workflow.options(account)).rejects.toBeInstanceOf(AccessDenied);
      await expect(workflow.proposals(account)).rejects.toBeInstanceOf(AccessDenied);
      await expect(workflow.decide(account, proposal.proposalId, { action: 'reject' })).rejects.toBeInstanceOf(
        AccessDenied,
      );
    }
    for (const party of [null, 'other-dvv']) {
      store.partyId = party;
      await expect(workflow.options(DVV)).rejects.toBeInstanceOf(AccessDenied);
      await expect(workflow.proposals(DVV)).rejects.toBeInstanceOf(AccessDenied);
      await expect(workflow.decide(DVV, proposal.proposalId, { action: 'reject' })).rejects.toBeInstanceOf(
        AccessDenied,
      );
    }
    expect(ledger.submissions).toEqual([]);
    expect(options).not.toHaveBeenCalled();
    expect(store.decision).toBeUndefined();
  });

  it('returns the configured DVV factory choices', async () => {
    const { workflow } = await authorityFixture();
    await expect(workflow.options(DVV)).resolves.toEqual({
      allocationFactories: [{ contractId: 'lp-allocation', templateId: 'tokens:Registry:Allocation' }],
      settlementFactories: [{ contractId: 'lp-settlement', templateId: 'tokens:Registry:Settlement' }],
    });
  });

  it('recovers an accepted pool and missing initial grant after restart without creating another pool', async () => {
    const { store, ledger, workflow, proposal } = await authorityFixture();
    const decision: PoolDecision = { action: 'accept', initialRatio: '0.0000000001', ...LP_FACTORIES };
    ledger.failure = new Error('Delegation response lost');
    ledger.commitOnFailure = true;
    const result = await workflow.decide(DVV, proposal.proposalId, decision);
    expect(result.pending).toBe(true);
    expect(result.proposal.status).toBe('CREATED');
    expect(result.proposal.decisionPending).toBe(true);
    expect(store.decision).toEqual(decision);
    expect(store.claimed).toBe(true);
    ledger.failure = undefined;
    await new PoolAuthorityWorkflow(store, ledger, SILENT_LOG).reconcile();
    expect((await store.get()).poolId).toBe('pool');
    expect((await store.get()).error).toBeNull();
    expect((await store.get()).decisionPending).toBe(false);
    expect(store.decision).toBeUndefined();
    expect(ledger.creations).toBe(1);
    expect(ledger.submissions).toEqual([decision, decision]);
  });

  it('keeps the original acceptance intent when a definite retry rejection cannot rule out an earlier commit', async () => {
    const { store, ledger, workflow, proposal } = await authorityFixture();
    const decision: PoolDecision = { action: 'accept', initialRatio: '2.1234567890', ...LP_FACTORIES };
    ledger.failure = new Error('Submission response lost');
    expect((await workflow.decide(DVV, proposal.proposalId, decision)).pending).toBe(true);
    await expect(workflow.decide(DVV, proposal.proposalId, { action: 'reject' })).rejects.toBeInstanceOf(Conflict);
    for (const change of [
      { initialRatio: '3' },
      { lpAllocationFactory: 'other-allocation' },
      { lpSettlementFactory: 'other-settlement' },
    ]) {
      await expect(
        new PoolAuthorityWorkflow(store, ledger, SILENT_LOG).decide(DVV, proposal.proposalId, {
          ...decision,
          ...change,
        }),
      ).rejects.toBeInstanceOf(Conflict);
    }
    ledger.confirmed = accepted(proposal, decision.initialRatio);
    ledger.creations = 1;
    ledger.failure = new PoolRejected(new Error('Contract was consumed by original acceptance'));
    ledger.recoveryFailure = true;
    const restarted = new PoolAuthorityWorkflow(store, ledger, SILENT_LOG);
    await restarted.reconcile();
    expect(store.decision).toEqual(decision);
    expect((await store.get()).status).toBe('SUBMITTING');
    ledger.failure = undefined;
    ledger.recoveryFailure = false;
    await restarted.reconcile();
    expect((await store.get()).status).toBe('CREATED');
    expect(store.decision).toBeUndefined();
    expect(ledger.creations).toBe(1);
    expect(ledger.submissions.every((submitted) => JSON.stringify(submitted) === JSON.stringify(decision))).toBe(true);
  });

  it('completes a confirmed rejection despite a stale submit failure, releasing its pair and making replay read-only', async () => {
    const { store, ledger, workflow, proposal } = await authorityFixture();
    ledger.failure = new PoolRejected(new Error('Stale active proposal'));
    ledger.commitOnFailure = true;
    expect((await workflow.decide(DVV, proposal.proposalId, { action: 'reject' })).pending).toBe(false);
    expect((await store.get()).status).toBe('REJECTED');
    expect(store.decision).toBeUndefined();
    expect(store.claimed).toBe(false);
    await workflow.decide(DVV, proposal.proposalId, { action: 'reject' });
    expect(ledger.submissions).toHaveLength(1);
    await expect(
      workflow.decide(DVV, proposal.proposalId, { action: 'accept', initialRatio: '2', ...LP_FACTORIES }),
    ).rejects.toBeInstanceOf(Conflict);
  });

  it('releases an uncertain acceptance after an authoritative retry rejection so the obsolete proposal can be rejected', async () => {
    const { store, ledger, workflow, proposal } = await authorityFixture();
    ledger.failure = new Error('Submission response lost');
    const decision: PoolDecision = { action: 'accept', initialRatio: '2', ...LP_FACTORIES };
    expect((await workflow.decide(DVV, proposal.proposalId, decision)).pending).toBe(true);
    ledger.failure = new PoolDecisionObsolete();
    const restarted = new PoolAuthorityWorkflow(store, ledger, SILENT_LOG);
    await restarted.reconcile();
    expect((await store.get()).status).toBe('PENDING');
    expect((await store.get()).decisionPending).toBe(false);
    expect(store.decision).toBeUndefined();
    expect(store.claimed).toBe(true);
    ledger.failure = undefined;
    const result = await restarted.decide(DVV, proposal.proposalId, { action: 'reject' });
    expect(result.proposal.status).toBe('REJECTED');
    expect(result.pending).toBe(false);
    expect(store.claimed).toBe(false);
    expect(ledger.creations).toBe(0);
  });

  it('keeps a possibly in-flight acceptance when a retry is denied before dispatch, then completes its late creation', async () => {
    const { store, ledger, workflow, proposal } = await authorityFixture();
    const decision: PoolDecision = { action: 'accept', initialRatio: '2', ...LP_FACTORIES };
    ledger.failure = new Error('Submission response lost');
    expect((await workflow.decide(DVV, proposal.proposalId, decision)).pending).toBe(true);
    ledger.failure = new PoolRejected(new Error('Retry permission denied before dispatch'));
    const restarted = new PoolAuthorityWorkflow(store, ledger, SILENT_LOG);
    await restarted.reconcile();
    expect((await store.get()).status).toBe('SUBMITTING');
    expect(store.decision).toEqual(decision);
    ledger.confirmed = accepted(proposal, decision.initialRatio);
    ledger.creations = 1;
    ledger.failure = undefined;
    await restarted.reconcile();
    expect((await store.get()).status).toBe('CREATED');
    expect((await store.get()).decisionPending).toBe(false);
    expect(store.decision).toBeUndefined();
    expect(ledger.creations).toBe(1);
  });

  it('retains delegation recovery when an obsolete-factory failure is followed by a confirmed prior creation', async () => {
    const { store, ledger, workflow, proposal } = await authorityFixture();
    ledger.failure = new Error('Submission response lost');
    const decision: PoolDecision = { action: 'accept', initialRatio: '2', ...LP_FACTORIES };
    await workflow.decide(DVV, proposal.proposalId, decision);
    ledger.confirmed = accepted(proposal, decision.initialRatio);
    ledger.creations = 1;
    ledger.failure = new PoolDecisionObsolete();
    const restarted = new PoolAuthorityWorkflow(store, ledger, SILENT_LOG);
    await restarted.reconcile();
    expect((await store.get()).status).toBe('CREATED');
    expect((await store.get()).decisionPending).toBe(true);
    expect(store.decision).toEqual(decision);
    ledger.failure = undefined;
    await restarted.reconcile();
    expect((await store.get()).decisionPending).toBe(false);
    expect(ledger.creations).toBe(1);
  });

  it('preserves an acceptance when a grant conflict and unreadable history hide its commit, then exposes the confirmed failure', async () => {
    const { store, ledger, workflow, proposal } = await authorityFixture();
    ledger.failure = new Conflict('Pool settlement authority was revoked');
    ledger.commitOnFailure = true;
    ledger.recoveryFailure = true;
    const decision: PoolDecision = { action: 'accept', initialRatio: '2', ...LP_FACTORIES };
    const result = await workflow.decide(DVV, proposal.proposalId, decision);
    expect(result.pending).toBe(true);
    expect(result.proposal.status).toBe('SUBMITTING');
    expect(store.decision).toEqual(decision);
    ledger.recoveryFailure = false;
    await new PoolAuthorityWorkflow(store, ledger, SILENT_LOG).reconcile();
    const confirmed = await store.get();
    expect(confirmed.status).toBe('CREATED');
    expect(confirmed.decisionPending).toBe(false);
    expect(confirmed.error).toMatch(/\S/);
    expect(store.decision).toBeUndefined();
    expect(ledger.creations).toBe(1);
  });

  it('retains a proposal for a new decision after a definite first-attempt rejection', async () => {
    const { store, ledger, workflow, proposal } = await authorityFixture();
    ledger.failure = new PoolRejected(new Error('Factory retired'));
    await expect(
      workflow.decide(DVV, proposal.proposalId, { action: 'accept', initialRatio: '2', ...LP_FACTORIES }),
    ).rejects.toBeInstanceOf(Conflict);
    expect((await store.get()).status).toBe('PENDING');
    expect(store.claimed).toBe(true);
    expect(store.decision).toBeUndefined();
    ledger.failure = undefined;
    expect((await workflow.decide(DVV, proposal.proposalId, { action: 'reject' })).proposal.status).toBe('REJECTED');
  });
});
