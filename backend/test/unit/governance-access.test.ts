import { describe, expect, it, vi } from 'vitest';
import type { Account } from '../../src/iam/accounts.js';
import {
  AccessApprovalObsolete,
  PoolAccessWorkflow,
  type AccessApproval,
  type AccessProgress,
  type PoolAccessLedger,
} from '../../src/governance/access.js';

const trader: Account = {
  id: 'trader-account',
  issuer: 'issuer',
  subject: 'trader',
  displayName: 'Trader',
  role: 'TRADER',
};
const operator: Account = { ...trader, id: 'operator-account', role: 'OPERATOR' };
const approval: AccessApproval = {
  id: 'request',
  poolId: 'new-pool',
  trader: 'trader-party',
  displayName: 'Trader',
  status: 'APPROVING',
  createdAt: '2026-10-07T00:00:00Z',
  updatedAt: '2026-10-07T00:00:00Z',
  operator: 'operator-party',
  attestationCommandId: 'attestation-command',
  accessCommandId: 'access-command',
  beginOffset: 42n,
};

function setup() {
  const store = {
    party: vi.fn<AccessProgress['party']>((id) =>
      Promise.resolve(id === operator.id ? 'operator-party' : 'trader-party'),
    ),
    trader: vi.fn<AccessProgress['trader']>(() => Promise.resolve('trader-party')),
    pools: vi.fn<AccessProgress['pools']>(() => Promise.resolve(['old-pool', 'new-pool'])),
    list: vi.fn<AccessProgress['list']>(() => Promise.resolve([])),
    request: vi.fn<AccessProgress['request']>(() => Promise.resolve({ ...approval, status: 'PENDING' })),
    get: vi.fn<AccessProgress['get']>(() => Promise.resolve({ ...approval, status: 'PENDING' })),
    decide: vi.fn<AccessProgress['decide']>(() => Promise.resolve(approval)),
    pending: vi.fn<AccessProgress['pending']>(() => Promise.resolve([approval])),
    finish: vi.fn<AccessProgress['finish']>(() => Promise.resolve()),
  };
  const ledger = {
    current: vi.fn<PoolAccessLedger['current']>(() =>
      Promise.resolve(
        new Map([
          ['old-pool', true],
          ['new-pool', false],
        ]),
      ),
    ),
    operator: vi.fn<PoolAccessLedger['operator']>(() => Promise.resolve('operator-party')),
    poolOperators: vi.fn<PoolAccessLedger['poolOperators']>((poolIds) =>
      Promise.resolve(new Map(poolIds.map((poolId) => [poolId, 'operator-party']))),
    ),
    offset: vi.fn<PoolAccessLedger['offset']>(() => Promise.resolve(42n)),
    approve: vi.fn<PoolAccessLedger['approve']>(() => Promise.resolve()),
  };
  const log = { warn: vi.fn() };
  return {
    store,
    ledger,
    log,
    workflow: new PoolAccessWorkflow(store, ledger, (party) => party === 'operator-party', log),
  };
}

describe('pool access workflow', () => {
  it('lists every pool with live grants instead of historical approval', async () => {
    const { workflow, ledger, store } = setup();
    store.list.mockResolvedValue([{ ...approval, status: 'APPROVED' }]);
    expect(await workflow.access(trader)).toEqual([
      { poolId: 'old-pool', hasAccess: true, request: null },
      { poolId: 'new-pool', hasAccess: false, request: { ...approval, status: 'APPROVED' } },
    ]);
    ledger.current.mockResolvedValue(new Map([['new-pool', true]]));
    expect((await workflow.access(trader)).map((item) => item.hasAccess)).toEqual([false, true]);
    expect(store.list).toHaveBeenCalledWith(trader.id);
  });

  it('shows the catalogue without access before party registration', async () => {
    const { workflow, store, ledger } = setup();
    store.party.mockResolvedValue(null);
    expect((await workflow.access(trader)).every((pool) => !pool.hasAccess)).toBe(true);
    expect(ledger.current).not.toHaveBeenCalled();
  });

  it('fails closed on an unavailable ledger', async () => {
    const { workflow, ledger } = setup();
    ledger.current.mockRejectedValue(new Error('offline'));
    await expect(workflow.access(trader)).rejects.toThrow('offline');
  });

  it('requests only for the account-bound, fully onboarded trader', async () => {
    const { workflow, store, ledger } = setup();
    await workflow.request(trader, 'new-pool');
    expect(store.request).toHaveBeenCalledWith(trader, 'new-pool', 'trader-party');
    expect(ledger.approve).not.toHaveBeenCalled();
    store.trader.mockResolvedValue(null);
    await expect(workflow.request(trader, 'new-pool')).rejects.toThrow('Complete onboarding');
    expect(store.request).toHaveBeenCalledTimes(1);
  });

  it('rejects non-traders, unknown pools and already granted access', async () => {
    const { workflow, store } = setup();
    await expect(workflow.request(operator, 'new-pool')).rejects.toThrow('TRADER role required');
    await expect(workflow.request(trader, 'missing')).rejects.toThrow('Resource not found');
    await expect(workflow.request(trader, 'old-pool')).rejects.toThrow('already have access');
    expect(store.request).not.toHaveBeenCalled();
  });

  it('requires a configured operator identity and scopes queue reads and decisions to its pools', async () => {
    const { workflow, store, ledger } = setup();
    await expect(workflow.requests(trader)).rejects.toThrow('OPERATOR role required');
    store.party.mockResolvedValue('unconfigured-operator');
    await expect(workflow.requests(operator)).rejects.toThrow('configured operator');
    await expect(workflow.decide(operator, approval.id, 'approve')).rejects.toThrow('configured operator');
    store.party.mockResolvedValue('operator-party');
    const own = { ...approval, status: 'PENDING' as const };
    const other = { ...own, id: 'other-request', poolId: 'old-pool' };
    store.list.mockResolvedValue([own, other]);
    ledger.poolOperators.mockResolvedValue(
      new Map([
        [own.poolId, 'operator-party'],
        [other.poolId, 'new-operator'],
      ]),
    );
    expect(await workflow.requests(operator)).toEqual([own]);
    expect(ledger.poolOperators).toHaveBeenCalledOnce();
    expect(ledger.poolOperators).toHaveBeenCalledWith([own.poolId, other.poolId]);
    expect(ledger.operator).not.toHaveBeenCalled();
    ledger.operator.mockResolvedValue('new-operator');
    await expect(workflow.decide(operator, approval.id, 'approve')).rejects.toThrow('current pool operator');
    expect(store.decide).not.toHaveBeenCalled();
  });

  it('records approval before dispatch and recovers it with the same stored identity', async () => {
    const { workflow, store, ledger } = setup();
    await workflow.decide(operator, approval.id, 'approve');
    expect(store.decide).toHaveBeenCalledWith(approval.id, 'approve', 'operator-party', 42n);
    expect(ledger.approve).not.toHaveBeenCalled();
    ledger.approve.mockRejectedValueOnce(new Error('outcome unknown'));
    await workflow.reconcile();
    expect(store.finish).not.toHaveBeenCalled();
    await workflow.reconcile();
    expect(ledger.approve).toHaveBeenNthCalledWith(1, approval);
    expect(ledger.approve).toHaveBeenNthCalledWith(2, approval);
    expect(store.finish).toHaveBeenCalledWith(approval.id, 'APPROVED');
  });

  it('does not carry a saved approval into another operator authority', async () => {
    const { workflow, store, ledger } = setup();
    ledger.approve.mockRejectedValue(new AccessApprovalObsolete());
    await workflow.reconcile();
    expect(store.finish).toHaveBeenCalledWith(
      approval.id,
      'FAILED',
      'The reviewing operator changed. Request access again.',
    );
  });
});
