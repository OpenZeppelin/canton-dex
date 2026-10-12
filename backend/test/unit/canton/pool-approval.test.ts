import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ServiceCredentials } from '../../../src/canton/credentials.js';
import { LedgerHttp } from '../../../src/canton/http.js';
import {
  createdEvents,
  Ledger,
  type ExercisedEvent,
  type LedgerEvent,
  type Transaction,
} from '../../../src/canton/ledger.js';
import {
  byName,
  byPackageId,
  Pool,
  PoolConfig,
  PoolFactory,
  PoolProposal,
  PoolState,
  VenueDelegation,
  VenueDelegationProposal,
  isExactly,
  type DamlName,
} from '../../../src/canton/packages.js';
import {
  acceptedPool,
  CantonPoolAuthority,
  ensureDelegation,
  type PoolRegistry,
} from '../../../src/canton/pool-ledger.js';
import { CantonTokenRegistry } from '../../../src/canton/token-registry.js';
import { Conflict } from '../../../src/platform/errors.js';
import { proposalOf, sameProposalTerms, type PendingDecision, type ProposalTerms } from '../../../src/pools/model.js';
import { PoolDecisionObsolete } from '../../../src/pools/ports.js';
import { createdEvent, transaction as ledgerTransaction } from './fixtures.js';

const PROPOSAL_ID = randomUUID();
const TERMS: ProposalTerms = {
  dvv: 'dvv',
  baseInstrumentId: { admin: 'base-admin', id: 'BASE' },
  quoteInstrumentId: { admin: 'quote-admin', id: 'QUOTE' },
  feeBps: '30',
};

function token(issuer: string, id: string) {
  return {
    instrument: { admin: issuer, id },
    allocationFactory: `${issuer}-rules`,
    settlementFactory: `${issuer}-rules`,
    decimals: '10',
  };
}

function settings(feeBps = '30.0000000000') {
  return {
    dvv: 'dvv',
    poolId: PROPOSAL_ID,
    baseToken: token('base-admin', 'BASE'),
    quoteToken: token('quote-admin', 'QUOTE'),
    lpAllocationFactory: 'lp-rules',
    lpSettlementFactory: 'lp-rules',
    feeBps,
  };
}

function approval(changes: Record<string, unknown> = {}) {
  return {
    factoryCid: 'factory',
    venueOperator: 'operator',
    settings: settings(),
    accepted: true,
    initialRatio: '1.0000000000',
    ...changes,
  };
}

function created(
  contractId: string,
  template: DamlName,
  createArgument: unknown,
  signatories: string[],
  observers: string[],
): LedgerEvent {
  return {
    created: createdEvent(contractId, byPackageId(template), createArgument, { signatories, observers }),
  };
}

function exercised(
  contractId: string,
  template: DamlName,
  choice: string,
  consuming: boolean,
  actingParties: string[],
  choiceArgument: unknown = {},
): LedgerEvent {
  return {
    exercised: {
      contractId,
      templateId: byPackageId(template),
      choice,
      consuming,
      actingParties,
      choiceArgument,
      exerciseResult: null,
    },
  };
}

function events(): LedgerEvent[] {
  return [
    created('approval', PoolProposal, approval(), ['operator', 'dvv'], []),
    created(
      'pool',
      Pool,
      {
        dvv: 'dvv',
        baseToken: token('base-admin', 'BASE'),
        quoteToken: token('quote-admin', 'QUOTE'),
        lpToken: token('dvv', `lp:${PROPOSAL_ID}`),
        baseAccount: { owner: 'dvv', provider: null, id: `base:${PROPOSAL_ID}` },
        quoteAccount: { owner: 'dvv', provider: null, id: `quote:${PROPOSAL_ID}` },
      },
      ['dvv'],
      [],
    ),
    created(
      'config',
      PoolConfig,
      { poolCid: 'pool', dvv: 'dvv', venueOperator: 'operator', feeBps: '30.0000000000', initialRatio: '1.0000000000' },
      ['dvv'],
      ['operator'],
    ),
    created(
      'state',
      PoolState,
      {
        poolCid: 'pool',
        dvv: 'dvv',
        baseReserve: '0.0000000000',
        quoteReserve: '0.0000000000',
        lpTokenSupply: '0.0000000000',
        baseHoldingCids: [],
        quoteHoldingCids: [],
      },
      ['dvv'],
      [],
    ),
    exercised('factory', PoolFactory, 'PoolFactory_CreatePool', false, ['dvv', 'operator'], {
      proposalCid: 'approval',
    }),
    exercised('approval', PoolProposal, 'Archive', true, ['dvv', 'operator']),
  ];
}

function transaction(items: LedgerEvent[]): Transaction {
  return ledgerTransaction(items, undefined, { updateId: 'accepted' });
}

function accept(items: LedgerEvent[]) {
  return acceptedPool(transaction(items), PROPOSAL_ID, TERMS, 'factory', 'BASE / QUOTE', 'operator');
}

function replaced(index: number, event: LedgerEvent): LedgerEvent[] {
  const items = events();
  items[index] = event;
  return items;
}

function exercise(index: number): ExercisedEvent {
  const event = events()[index];
  if (!event || !('exercised' in event)) throw new Error('Expected an exercised event');
  return event.exercised;
}

function activePool(operator: string, delegatedTo?: string) {
  const [poolEvent] = createdEvents(transaction(events())).filter((event) => isExactly(event.templateId, Pool));
  if (!poolEvent) throw new Error('Expected a pool event');
  const active = [
    poolEvent,
    createdEvent(
      'current-config',
      byPackageId(PoolConfig),
      { poolCid: 'pool', dvv: 'dvv', venueOperator: operator, feeBps: '30.0000000000', initialRatio: '1.0000000000' },
      { signatories: ['dvv'], observers: [operator] },
    ),
  ];
  if (delegatedTo !== undefined) {
    active.push(
      createdEvent(
        'current-grant',
        byPackageId(VenueDelegation),
        { poolCid: 'pool', dvv: 'dvv', venueOperator: delegatedTo },
        { signatories: ['dvv'], observers: [delegatedTo] },
      ),
    );
  }
  return active;
}

function fixture(active = activePool('operator'), history: readonly Transaction[] = []) {
  const ledger = Ledger.service(
    new LedgerHttp(new URL('http://participant.invalid')),
    new ServiceCredentials(new URL('http://participant.invalid/token'), {
      userId: 'dvv-user',
      clientId: 'dvv',
      clientSecret: 'unused',
    }),
  );
  vi.spyOn(ledger, 'primaryParty').mockResolvedValue('dvv');
  vi.spyOn(ledger, 'ledgerEnd').mockResolvedValue(50n);
  vi.spyOn(ledger, 'activeContracts').mockImplementation((_party, template) =>
    Promise.resolve(active.filter((event) => isExactly(event.templateId, template))),
  );
  const transactions = vi.spyOn(ledger, 'transactions').mockResolvedValue(history);
  const submit = vi.spyOn(ledger, 'submit').mockRejectedValue(new Error('Unexpected ledger write'));
  return { ledger, transactions, submit };
}

describe('pool approval', () => {
  afterEach(() => vi.restoreAllMocks());
  it('confirms the pool alongside its created and consumed approval', () => {
    const result = accept(events());
    expect(result.poolId).toBe('pool');
    expect(result.configId).toBe('config');
    expect(result.stateId).toBe('state');
    expect(sameProposalTerms(proposalOf(result.settings), TERMS)).toBe(true);
  });

  it('rejects a missing approval and an unconsumed or unrelated approval', () => {
    for (const missing of [0, 4, 5]) {
      const items = events();
      items.splice(missing, 1);
      expect(() => accept(items)).toThrow();
    }
    for (const index of [4, 5]) {
      for (const actor of ['dvv', 'operator']) {
        expect(() => accept(replaced(index, { exercised: { ...exercise(index), actingParties: [actor] } }))).toThrow();
      }
    }
    for (const invalid of [
      { ...exercise(5), consuming: false },
      { ...exercise(5), contractId: 'other-approval' },
    ]) {
      expect(() => accept(replaced(5, { exercised: invalid }))).toThrow();
    }
    expect(() =>
      accept(replaced(4, { exercised: { ...exercise(4), choiceArgument: { proposalCid: 'other-approval' } } })),
    ).toThrow();
  });

  it('rejects an approval with a different factory or settings or without consent', () => {
    for (const changes of [
      { factoryCid: 'other-factory' },
      { venueOperator: 'other-operator' },
      { accepted: false, initialRatio: null },
    ]) {
      expect(() =>
        accept(replaced(0, created('approval', PoolProposal, approval(changes), ['operator', 'dvv'], []))),
      ).toThrow();
    }
    for (const signatories of [['dvv'], ['operator']]) {
      expect(() => accept(replaced(0, created('approval', PoolProposal, approval(), signatories, [])))).toThrow();
    }
    const different = approval({ settings: settings('100.0000000000') });
    expect(() => accept(replaced(0, created('approval', PoolProposal, different, ['operator', 'dvv'], [])))).toThrow();
  });

  it('preserves a successor settlement grant when the original acceptance is replayed', async () => {
    const { ledger, submit, transactions } = fixture(activePool('successor', 'successor'));
    await ensureDelegation(ledger, 'pool', 'dvv', 'operator', PROPOSAL_ID);
    expect(submit).not.toHaveBeenCalled();
    expect(transactions).not.toHaveBeenCalled();
  });

  it('does not restore the original operator after succession when the successor has no grant', async () => {
    const { ledger, submit } = fixture(activePool('successor'));
    await expect(ensureDelegation(ledger, 'pool', 'dvv', 'operator', PROPOSAL_ID)).rejects.toBeInstanceOf(Conflict);
    expect(submit).not.toHaveBeenCalled();
  });

  it('rejects an active grant that conflicts with the current operator', async () => {
    const { ledger, submit } = fixture(activePool('successor', 'operator'));
    await expect(ensureDelegation(ledger, 'pool', 'dvv', 'operator', PROPOSAL_ID)).rejects.toBeInstanceOf(Conflict);
    expect(submit).not.toHaveBeenCalled();
  });

  it.each([VenueDelegation, VenueDelegationProposal])('does not recreate a removed $entity', async (template) => {
    const removed = created(
      'removed-authority',
      template,
      template === VenueDelegation
        ? { dvv: 'dvv', poolCid: 'pool', venueOperator: 'operator' }
        : { dvv: 'dvv', poolCid: 'pool', previousOperator: 'operator', successor: 'successor' },
      ['dvv'],
      ['operator'],
    );
    const history = [
      ledgerTransaction([removed], undefined, { offset: 10n }),
      ledgerTransaction(
        [{ archived: { contractId: 'removed-authority', templateId: byPackageId(template) } }],
        undefined,
        { offset: 20n },
      ),
    ];
    const { ledger, submit } = fixture(activePool('operator'), history);
    await expect(ensureDelegation(ledger, 'pool', 'dvv', 'operator', PROPOSAL_ID)).rejects.toThrow('was revoked');
    expect(submit).not.toHaveBeenCalled();
  });

  it('creates the first grant only for the original current operator with a configuration guard', async () => {
    const { ledger, submit } = fixture();
    submit.mockResolvedValue(transaction([]));
    await ensureDelegation(ledger, 'pool', 'dvv', 'operator', PROPOSAL_ID);
    expect(submit).toHaveBeenCalledOnce();
    expect(submit).toHaveBeenCalledWith(
      `pool-delegation-${PROPOSAL_ID}`,
      'dvv',
      [],
      [
        {
          ExerciseCommand: {
            templateId: byName(PoolConfig),
            contractId: 'current-config',
            choice: 'PoolConfig_Update',
            choiceArgument: { newFeeBps: '30.0000000000' },
          },
        },
        {
          CreateCommand: {
            templateId: byName(VenueDelegation),
            createArguments: { dvv: 'dvv', venueOperator: 'operator', poolCid: 'pool' },
          },
        },
      ],
    );
  });

  it('recovers the accepted pool from the durable proposal offset and registers its LP token', async () => {
    const proposed = ledgerTransaction(
      [created('proposal', PoolProposal, approval({ accepted: false, initialRatio: null }), ['operator'], ['dvv'])],
      undefined,
      { offset: 43n },
    );
    const accepted = ledgerTransaction(
      [...events(), exercised('proposal', PoolProposal, 'PoolProposal_Accept', true, ['dvv'], { initialRatio: '1' })],
      undefined,
      { offset: 44n, updateId: 'accepted' },
    );
    const pending: PendingDecision = {
      beginOffset: 42n,
      decision: { action: 'accept', initialRatio: '1' },
      proposal: {
        proposalId: PROPOSAL_ID,
        name: 'BASE / QUOTE',
        settings: TERMS,
        status: 'PENDING',
        createdAt: '1970-01-01T00:00:00Z',
        updatedAt: '1970-01-01T00:00:00Z',
        proposedBy: 'Operator',
        proposalCid: 'proposal',
        factoryId: 'factory',
        poolId: null,
        updateId: null,
        error: null,
        decisionPending: true,
      },
    };
    const registerInstrument = vi.fn<PoolRegistry['registerInstrument']>().mockResolvedValue(undefined);
    const registry: PoolRegistry = {
      source: () => Promise.resolve(undefined),
      instruments: () => Promise.resolve([]),
      registerInstrument,
    };
    const tokenRegistry = new CantonTokenRegistry({
      source: (admin) => registry.source(admin),
      disclosures: () => Promise.resolve([]),
      disclosureMetadata: () => Promise.resolve([]),
    });
    const { ledger, transactions, submit } = fixture(activePool('operator'), [proposed, accepted]);
    const recovered = await new CantonPoolAuthority(ledger, registry, tokenRegistry).recover(pending);
    expect(transactions).toHaveBeenCalledWith(42n, 'dvv');
    expect(recovered?.status).toBe('CREATED');
    expect(recovered?.pool?.poolId).toBe('pool');
    expect(registerInstrument).toHaveBeenCalledWith('dvv', `lp:${PROPOSAL_ID}`, 'LP BASE / QUOTE', 10);
    expect(submit).not.toHaveBeenCalled();
  });

  it.each([
    { name: 'a retired factory', template: null },
    { name: 'a factory from another package', template: `other-package:${PoolFactory.module}:${PoolFactory.entity}` },
    { name: 'a CID with another template', template: byPackageId(PoolConfig) },
  ])('blocks acceptance from $name at the pending proposal snapshot', async ({ template }) => {
    const pending: PendingDecision = {
      beginOffset: 42n,
      decision: { action: 'accept', initialRatio: '1' },
      proposal: {
        proposalId: PROPOSAL_ID,
        name: 'BASE / QUOTE',
        settings: TERMS,
        status: 'PENDING',
        createdAt: '1970-01-01T00:00:00Z',
        updatedAt: '1970-01-01T00:00:00Z',
        proposedBy: 'Operator',
        proposalCid: 'proposal',
        factoryId: 'factory',
        poolId: null,
        updateId: null,
        error: null,
        decisionPending: true,
      },
    };
    const proposed = createdEvent(
      'proposal',
      byPackageId(PoolProposal),
      approval({ accepted: false, initialRatio: null }),
      { signatories: ['operator'], observers: ['dvv'] },
    );
    const { ledger, submit } = fixture([proposed]);
    const end = vi.spyOn(ledger, 'ledgerEnd').mockResolvedValueOnce(50n).mockResolvedValue(51n);
    const factory =
      template === null
        ? []
        : [
            createdEvent(
              'factory',
              template,
              { dvv: 'dvv', venueOperator: 'operator' },
              { signatories: ['dvv', 'operator'] },
            ),
          ];
    const snapshots = vi
      .spyOn(ledger, 'activeContracts')
      .mockImplementation((_party, requested) => Promise.resolve(requested === PoolFactory ? factory : [proposed]));
    const registerInstrument = vi.fn<PoolRegistry['registerInstrument']>().mockResolvedValue(undefined);
    const registry: PoolRegistry = {
      source: () => Promise.resolve(undefined),
      instruments: () => Promise.resolve([]),
      registerInstrument,
    };
    const tokenRegistry = new CantonTokenRegistry({
      source: (admin) => registry.source(admin),
      disclosures: () => Promise.resolve([]),
      disclosureMetadata: () => Promise.resolve([]),
    });
    const allocation = vi.spyOn(tokenRegistry, 'inlineAllocation');
    const settlement = vi.spyOn(tokenRegistry, 'inlineSettlement');
    const failure = await new CantonPoolAuthority(ledger, registry, tokenRegistry)
      .decide(pending)
      .catch((error: unknown) => error);
    if (template === null) expect(failure).toBeInstanceOf(PoolDecisionObsolete);
    else {
      expect(failure).toBeInstanceOf(Error);
      expect(failure).not.toBeInstanceOf(PoolDecisionObsolete);
      expect(failure instanceof Error && failure.message).toBe('Pool factory template differs');
    }
    expect(end).toHaveBeenCalledOnce();
    expect(snapshots.mock.calls).toEqual([
      ['dvv', PoolProposal, 50n],
      ['dvv', PoolFactory, 50n],
    ]);
    expect(submit).not.toHaveBeenCalled();
    expect(registerInstrument).not.toHaveBeenCalled();
    expect(allocation).not.toHaveBeenCalled();
    expect(settlement).not.toHaveBeenCalled();
  });
});
