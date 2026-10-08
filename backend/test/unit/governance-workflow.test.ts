import { describe, expect, it, vi } from 'vitest';
import type { GovernanceLedger, GovernancePool } from '../../src/governance/ports.js';
import type { GovernanceStore } from '../../src/governance/store.js';
import { GovernanceWorkflow } from '../../src/governance/workflow.js';
import type { Account } from '../../src/iam/accounts.js';
import { Unavailable } from '../../src/platform/errors.js';

const PREVIOUS_OPERATOR = 'previous-operator';
const SUCCESSOR = 'successor';
const DVV = 'dvv';
const operator: Account = {
  id: 'successor-account',
  issuer: 'issuer',
  subject: 'successor',
  displayName: 'Successor',
  role: 'OPERATOR',
};

function setup() {
  const pools = new Map<string, GovernancePool>(
    ['first-pool', 'second-pool'].map((poolId) => [
      poolId,
      {
        poolId,
        currentOperator: PREVIOUS_OPERATOR,
        proposal: { proposalId: `${poolId}-proposal`, previousOperator: PREVIOUS_OPERATOR, successor: SUCCESSOR },
      },
    ]),
  );
  const store = {
    party: vi.fn<GovernanceStore['party']>(() => Promise.resolve(SUCCESSOR)),
    catalog: vi.fn<GovernanceStore['catalog']>(() => Promise.resolve([])),
    people: vi.fn<GovernanceStore['people']>(() => Promise.resolve([])),
    pause: vi.fn<GovernanceStore['pause']>(() => Promise.resolve()),
  };
  const decide = vi.fn<GovernanceLedger['decide']>((poolId, action) => {
    const pool = pools.get(poolId);
    if (!pool) throw new Error('Unknown test pool');
    pools.set(poolId, {
      ...pool,
      currentOperator: action === 'accept' ? SUCCESSOR : pool.currentOperator,
      proposal: null,
    });
    return Promise.resolve();
  });
  const ledger: GovernanceLedger = {
    snapshot: () => Promise.resolve([...pools.values()]),
    status: () => Promise.resolve([]),
    validateSuccessor: () => Promise.resolve(),
    propose: () => Promise.resolve(),
    decide,
    proposeAll: () => Promise.resolve(),
    decideAll: () => Promise.resolve(),
    approveAccess: () => Promise.resolve('access'),
  };
  let ready = false;
  const refresh = vi.fn<(party: string) => Promise<void>>(() => {
    ready = true;
    return Promise.resolve();
  });
  const workflow = new GovernanceWorkflow(
    store,
    DVV,
    ledger,
    new Map([[SUCCESSOR, ledger]]),
    () => PREVIOUS_OPERATOR,
    refresh,
    (party) => ready && party === SUCCESSOR,
  );
  return { workflow, decide, refresh, pools };
}

describe('operator succession catalogue refresh', () => {
  it('rejects an operator who is not the nominated successor before any ledger choice', async () => {
    const { workflow, decide, refresh, pools } = setup();
    const pool = pools.get('first-pool');
    if (!pool) throw new Error('Missing first pool fixture');
    pools.set(pool.poolId, {
      ...pool,
      proposal: { proposalId: 'proposal', previousOperator: PREVIOUS_OPERATOR, successor: 'another-operator' },
    });
    await expect(workflow.decide(operator, pool.poolId, 'accept')).rejects.toMatchObject({
      status: 403,
      code: 'NOMINATED_SUCCESSOR_REQUIRED',
      message: 'Only the nominated successor may decide this pool succession',
    });
    expect(decide).not.toHaveBeenCalled();
    expect(refresh).not.toHaveBeenCalled();
  });

  it('refreshes the accepting party after each pool transfer', async () => {
    const { workflow, decide, refresh } = setup();
    await workflow.decide(operator, 'first-pool', 'accept');
    await workflow.decide(operator, 'second-pool', 'accept');
    expect(decide.mock.calls).toEqual([
      ['first-pool', 'accept'],
      ['second-pool', 'accept'],
    ]);
    expect(refresh.mock.calls).toEqual([[SUCCESSOR], [SUCCESSOR]]);
  });

  it('retries a failed refresh for an already active successor without submitting the accepted choice again', async () => {
    const { workflow, decide, refresh } = setup();
    await workflow.decide(operator, 'first-pool', 'accept');
    const failure = new Error('Catalogue persistence unavailable');
    refresh.mockRejectedValueOnce(failure);
    const acceptance = workflow.decide(operator, 'second-pool', 'accept');
    await expect(acceptance).rejects.toBeInstanceOf(Unavailable);
    await expect(acceptance).rejects.toMatchObject({
      message: 'The operator change was accepted. Activation is still retrying.',
      cause: failure,
    });
    await workflow.decide(operator, 'second-pool', 'accept');
    expect(decide.mock.calls).toEqual([
      ['first-pool', 'accept'],
      ['second-pool', 'accept'],
    ]);
    expect(refresh.mock.calls).toEqual([[SUCCESSOR], [SUCCESSOR], [SUCCESSOR]]);
  });

  it('refreshes a repeated acceptance without duplicating the ledger choice and does not refresh rejection', async () => {
    const { workflow, decide, refresh } = setup();
    await workflow.decide(operator, 'first-pool', 'accept');
    await workflow.decide(operator, 'first-pool', 'accept');
    await workflow.decide(operator, 'second-pool', 'reject');
    expect(decide.mock.calls).toEqual([
      ['first-pool', 'accept'],
      ['second-pool', 'reject'],
    ]);
    expect(refresh.mock.calls).toEqual([[SUCCESSOR], [SUCCESSOR]]);
  });
});
