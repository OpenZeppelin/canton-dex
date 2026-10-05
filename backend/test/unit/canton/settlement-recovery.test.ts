import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import type { Token } from '../../../src/canton/contracts.js';
import type {
  CreatedEvent,
  DisclosedContract,
  ExercisedEvent,
  Ledger,
  Transaction,
} from '../../../src/canton/ledger.js';
import { OperatorCommands, PreparationFailed } from '../../../src/canton/operator-commands.js';
import {
  AllocationInterface,
  byName,
  byPackageId,
  DEX_PACKAGE_ID,
  Pool,
  PoolAccess,
  PoolConfig,
  PoolState,
  VenueDelegation,
} from '../../../src/canton/packages.js';
import type { PoolSnapshot } from '../../../src/canton/pools.js';
import { CantonSettlementLedger, inputsConsumed } from '../../../src/canton/settlement-ledger.js';
import type { TokenOperation } from '../../../src/canton/token-registry.js';
import type { Kind } from '../../../src/liquidity/model.js';
import type { CommandJournal, PreparedCommand } from '../../../src/operations/commands.js';
import { jsonText } from '../../../src/platform/json.js';
import { Conflict } from '../../../src/platform/errors.js';
import { reference, swapRequest, type Pending } from '../../../src/settlements/model.js';
import { SettlementExcluded } from '../../../src/settlements/ports.js';
import type { Swap } from '../../../src/swaps/model.js';
import type { Instrument } from '../../../src/tokens/model.js';
import { liquidity as liquidityFixture } from '../settlements/fixtures.js';

const NOW = '2026-09-19T00:00:00Z';
const SILENT_LOG = { warn: () => undefined };
const WITHDRAWN = {
  output: { tag: 'AllocationResult_Withdrawn', value: {} },
  authorizerHoldingCids: {},
  meta: { values: {} },
};
const UNUSED = 'This test does not reach the participant';
const BASE_INSTRUMENT: Instrument = { admin: 'base-issuer', id: 'BTC' };
const QUOTE_INSTRUMENT: Instrument = { admin: 'quote-issuer', id: 'USDC' };
const LP_INSTRUMENT: Instrument = { admin: 'dvv', id: 'LP' };

/** An in-memory command journal; a save can be made to fail. */
class CommandsStore implements CommandJournal {
  readonly prepared = new Map<string, PreparedCommand>();
  saveFailure: Error | undefined;

  find(id: string): Promise<PreparedCommand | undefined> {
    return Promise.resolve(this.prepared.get(id));
  }

  storeOnce(id: string, _kind: string, command: PreparedCommand): Promise<PreparedCommand> {
    if (this.saveFailure) return Promise.reject(this.saveFailure);
    const existing = this.prepared.get(id) ?? command;
    this.prepared.set(id, existing);
    return Promise.resolve(existing);
  }
}

const unusedLedger: Pick<Ledger, 'submitStored'> = { submitStored: () => Promise.reject(new Error(UNUSED)) };

function stateConsumption(overrides: Partial<ExercisedEvent> = {}): ExercisedEvent {
  return {
    contractId: 'frozen-state',
    templateId: byPackageId(PoolState),
    choice: 'Archive',
    consuming: true,
    actingParties: ['dvv'],
    choiceArgument: {},
    exerciseResult: {},
    ...overrides,
  };
}

function withdrawal(allocation: string, trader: string, overrides: Partial<ExercisedEvent> = {}): ExercisedEvent {
  return {
    contractId: allocation,
    templateId: 'issuer-package:Issuer:Allocation',
    interfaceId: byPackageId(AllocationInterface),
    choice: 'Allocation_Withdraw',
    consuming: false,
    actingParties: [trader],
    choiceArgument: {},
    exerciseResult: WITHDRAWN,
    ...overrides,
  };
}

function transaction(exercised: ExercisedEvent): Transaction {
  return {
    updateId: 'update',
    commandId: 'another-command',
    offset: 43n,
    synchronizerId: 'synchronizer',
    recordTime: NOW,
    effectiveAt: NOW,
    events: [{ exercised }],
  };
}

function swap(name: string, sequence: bigint): Swap {
  return {
    swapId: randomUUID(),
    quoteId: randomUUID(),
    poolId: 'pool',
    poolName: 'Pool',
    trader: `${name}-trader`,
    direction: 'BaseToQuote',
    inputInstrument: { admin: 'issuer', id: 'BTC' },
    outputInstrument: { admin: 'issuer', id: 'USDC' },
    amountIn: '1',
    expectedOut: '10',
    feeAmount: '0.01',
    minOut: '9',
    settlementDeadline: NOW,
    status: 'SETTLING',
    arrivalSequence: sequence,
    createdAt: NOW,
    submittedAt: NOW,
    updatedAt: NOW,
    settlementId: null,
    amountOut: null,
    allocationCids: [`${name}-input`, `${name}-output`],
    updateId: 'submission',
    errorCode: null,
    error: null,
    canWithdraw: true,
  };
}

function pending(): Pending {
  const id = randomUUID();
  const swaps = [swap('first', 1n), swap('second', 2n)];
  return {
    settlement: {
      settlementId: id,
      poolId: 'pool',
      trigger: 'MANUAL',
      status: 'UNRESOLVED',
      requests: swaps.map((item) => ({ type: 'swap', requestId: item.swapId })),
      fills: [],
      before: { stateId: 'frozen-state', baseReserve: '100', quoteReserve: '200', spotPrice: '2', invariant: '20000' },
      after: null,
      policyVersion: 0n,
      createdAt: NOW,
      updatedAt: NOW,
      updateId: null,
      errorCode: null,
      error: null,
      retryOf: null,
    },
    requests: swaps.map((item) => swapRequest(item)),
    commandId: id,
    beginOffset: 42n,
    stateVersion: 'frozen-state:config',
    selection: null,
  };
}

function liquidityBatch(kind: Kind): Pending {
  const batch = pending();
  const requests = [2n, 1n].map((sequence) => {
    const queued = liquidityFixture(sequence, kind, 'SETTLING');
    if (queued.type === 'swap') throw new Error('Expected a liquidity fixture');
    return {
      ...queued,
      request: {
        ...queued.request,
        allocationCids: ['base', 'quote', 'lp'].map((asset) => `${String(sequence)}-${asset}`),
        terms: {
          ...queued.request.terms,
          trader: `liquidity-${String(sequence)}`,
          baseInstrument: BASE_INSTRUMENT,
          quoteInstrument: QUOTE_INSTRUMENT,
          lpInstrument: LP_INSTRUMENT,
        },
      },
    };
  });
  return { ...batch, requests, settlement: { ...batch.settlement, requests: requests.map(reference) } };
}

function created(contractId: string, templateId: string, createArgument: unknown = {}): CreatedEvent {
  return {
    offset: 99n,
    contractId,
    templateId,
    createArgument,
    createdEventBlob: `blob-${contractId}`,
    interfaceViews: [],
    signatories: [],
    observers: [],
    createdAt: NOW,
  };
}

function commandSnapshot(): PoolSnapshot {
  const token = (instrument: Instrument): Token => ({
    instrument,
    decimals: 10n,
    allocationFactory: `${instrument.admin}-allocation`,
    settlementFactory: `${instrument.admin}-settlement`,
  });
  const pool = {
    dvv: 'dvv',
    baseToken: token(BASE_INSTRUMENT),
    quoteToken: token(QUOTE_INSTRUMENT),
    lpToken: token(LP_INSTRUMENT),
    baseAccount: { owner: 'dvv', provider: null, id: 'base' },
    quoteAccount: { owner: 'dvv', provider: null, id: 'quote' },
  };
  const config = { poolCid: 'pool', dvv: 'dvv', venueOperator: 'operator', feeBps: '30', initialRatio: '2' };
  const state = {
    poolCid: 'pool',
    dvv: 'dvv',
    baseReserve: '100',
    quoteReserve: '200',
    lpTokenSupply: '100',
    baseHoldingCids: [],
    quoteHoldingCids: [],
  };
  return {
    poolId: 'pool',
    name: 'Pool',
    paused: false,
    pausedAt: null,
    offset: 99n,
    observedAt: NOW,
    poolEvent: created('pool', byPackageId(Pool), pool),
    pool,
    configEvent: created('config', byPackageId(PoolConfig), config),
    config,
    stateEvent: created('frozen-state', byPackageId(PoolState), state),
    state,
    delegationEvent: created('delegation', byPackageId(VenueDelegation), {
      dvv: 'dvv',
      venueOperator: 'operator',
      poolCid: 'pool',
    }),
    health: 'READY',
    reason: null,
  };
}

function disclosure(contractId: string): DisclosedContract {
  return {
    contractId,
    templateId: 'issuer-package:Issuer:Rules',
    createdEventBlob: `blob-${contractId}`,
    synchronizerId: 'synchronizer',
  };
}

function tokenOperation(admin: string, operation: 'allocation' | 'settlement'): TokenOperation {
  const factoryCid = `${admin}-${operation}`;
  return {
    factoryCid,
    extraArgs: {
      context: { values: { issuerContext: { tag: 'AV_Text', value: factoryCid } } },
      meta: { values: { operation } },
    },
    disclosures: [disclosure(factoryCid), disclosure('shared-rules')],
  };
}

/** A settlement ledger whose participant and pool reads fail, so a test cannot reach them. */
function settlementLedger(
  commands: Pick<OperatorCommands, 'submit' | 'find'>,
  history: readonly Transaction[] = [],
): CantonSettlementLedger {
  const unavailable = () => Promise.reject(new Error(UNUSED));
  return new CantonSettlementLedger(
    {
      activeInterfaceContracts: unavailable,
      primaryParty: () => Promise.resolve('successor'),
      storedCommands: () => {
        throw new Error(UNUSED);
      },
      transactions: () => Promise.resolve(history),
    },
    { access: unavailable, dvv: () => Promise.resolve('dvv'), read: unavailable, settlementDisclosures: unavailable },
    commands,
    { inlineAllocation: unavailable, inlineSettlement: unavailable },
    { operations: unavailable },
  );
}

describe('settlement recovery', () => {
  it.each(['swap', 'deposit', 'withdrawal'] as const)(
    'builds the %s command with ordered access and exact token context',
    async (family) => {
      const snapshot = commandSnapshot();
      const original = family === 'swap' ? pending() : liquidityBatch(family === 'deposit' ? 'DEPOSIT' : 'WITHDRAW');
      const requests = original.requests.map((queued, index) =>
        queued.type !== 'swap'
          ? queued
          : swapRequest({
              ...queued.request,
              direction: index === 0 ? 'BaseToQuote' : 'QuoteToBase',
              inputInstrument: index === 0 ? BASE_INSTRUMENT : QUOTE_INSTRUMENT,
              outputInstrument: index === 0 ? QUOTE_INSTRUMENT : BASE_INSTRUMENT,
            }),
      );
      const batch = { ...original, requests, commandId: randomUUID(), stateVersion: 'frozen-state:config:delegation' };
      const baseAllocation = tokenOperation(BASE_INSTRUMENT.admin, 'allocation');
      const quoteAllocation = tokenOperation(QUOTE_INSTRUMENT.admin, 'allocation');
      const baseSettlement = tokenOperation(BASE_INSTRUMENT.admin, 'settlement');
      const quoteSettlement = tokenOperation(QUOTE_INSTRUMENT.admin, 'settlement');
      const tokenArgs = {
        baseAllocationArgs: baseAllocation.extraArgs,
        quoteAllocationArgs: quoteAllocation.extraArgs,
        lpAllocationArgs: tokenOperation('dvv', 'allocation').extraArgs,
        baseSettlementArgs: baseSettlement.extraArgs,
        quoteSettlementArgs: quoteSettlement.extraArgs,
        lpSettlementArgs: tokenOperation('dvv', 'settlement').extraArgs,
      };
      const operationDisclosures =
        family === 'swap'
          ? [
              disclosure(baseAllocation.factoryCid),
              disclosure('shared-rules'),
              disclosure(quoteAllocation.factoryCid),
              disclosure(baseSettlement.factoryCid),
              disclosure(quoteSettlement.factoryCid),
            ]
          : [disclosure('base-rules'), disclosure('quote-rules'), disclosure('lp-rules')];
      const disclosures = [disclosure('pool-rules'), ...operationDisclosures];
      const storedCommands = vi.fn<Ledger['storedCommands']>(
        (commandId, actor, readers, commands, offset, contracts) => ({
          commandId,
          commands: [...commands],
          actAs: [actor],
          readAs: [...readers],
          disclosedContracts: [...contracts],
          deduplicationPeriod: { DeduplicationOffset: { value: offset } },
        }),
      );
      const stopped = new Error('Stop after building the submission');
      const submit = vi.fn<OperatorCommands['submit']>(async (_id, _kind, build) => {
        const command = await build();
        expect(command).toMatchObject({
          commandId: batch.commandId,
          actAs: ['operator'],
          readAs: ['dvv'],
          deduplicationPeriod: { DeduplicationOffset: { value: batch.beginOffset } },
        });
        throw stopped;
      });
      const access = vi.fn((trader: string) => Promise.resolve(created(`access-${trader}`, byPackageId(PoolAccess))));
      const settlementDisclosures = vi.fn(() => Promise.resolve(disclosures));
      const ledger = new CantonSettlementLedger(
        { activeInterfaceContracts: vi.fn(), primaryParty: vi.fn(), storedCommands, transactions: vi.fn() },
        { access, dvv: vi.fn(), read: () => Promise.resolve(snapshot), settlementDisclosures },
        { submit, find: vi.fn() },
        {
          inlineAllocation: (admin) => Promise.resolve(tokenOperation(admin, 'allocation')),
          inlineSettlement: (admin) => Promise.resolve(tokenOperation(admin, 'settlement')),
        },
        { operations: () => Promise.resolve({ args: tokenArgs, disclosures: operationDisclosures }) },
      );
      const wireRequests = requests.map((queued, index) => {
        if (queued.type !== 'swap') {
          const terms = {
            requestId: queued.request.requestId,
            settlementDeadline: queued.request.terms.settlementDeadline,
            ...(queued.type === 'deposit'
              ? {
                  mode: 'Proportional',
                  maxBaseAmount: '1.0000000000',
                  maxQuoteAmount: '2.0000000000',
                  minLpOut: '0.9900000000',
                  minRatio: '1.9800000000',
                  maxRatio: '2.0200000000',
                }
              : { lpAmount: '1.0000000000', minBaseOut: '0.9900000000', minQuoteOut: '1.9800000000' }),
          };
          return {
            request: {
              poolCid: 'pool',
              trader: queued.request.terms.trader,
              terms,
              baseAllocation: queued.request.allocationCids[0],
              quoteAllocation: queued.request.allocationCids[1],
              lpAllocation: queued.request.allocationCids[2],
            },
            tokenArgs,
          };
        }
        return {
          request: {
            poolCid: 'pool',
            trader: queued.request.trader,
            terms: {
              requestId: queued.request.swapId,
              direction: queued.request.direction,
              amountIn: '1.0000000000',
              minOut: '9.0000000000',
              settlementDeadline: NOW,
            },
            inputAllocation: queued.request.allocationCids[0],
            outputAllocation: queued.request.allocationCids[1],
          },
          poolInputAllocationArgs: (index === 0 ? baseAllocation : quoteAllocation).extraArgs,
          poolOutputAllocationArgs: (index === 0 ? quoteAllocation : baseAllocation).extraArgs,
          inputSettlementArgs: (index === 0 ? baseSettlement : quoteSettlement).extraArgs,
          outputSettlementArgs: (index === 0 ? quoteSettlement : baseSettlement).extraArgs,
        };
      });
      const argument = {
        configCid: 'config',
        stateCid: 'frozen-state',
        accessCids: requests.map(
          (queued) => `access-${queued.type === 'swap' ? queued.request.trader : queued.request.terms.trader}`,
        ),
        batch:
          family === 'swap'
            ? { tag: 'SettlementBatch_Swap', value: { _1: batch.settlement.settlementId, _2: wireRequests } }
            : {
                tag: family === 'deposit' ? 'SettlementBatch_Deposit' : 'SettlementBatch_Withdrawal',
                value: wireRequests,
              },
      };
      await expect(ledger.submit(batch)).rejects.toBe(stopped);
      expect(submit).toHaveBeenCalledWith(batch.commandId, 'batch', expect.any(Function));
      expect(storedCommands).toHaveBeenCalledOnce();
      expect(storedCommands).toHaveBeenCalledWith(
        batch.commandId,
        'operator',
        ['dvv'],
        [
          {
            ExerciseCommand: {
              templateId: byName(VenueDelegation),
              contractId: 'delegation',
              choice: 'VenueDelegation_Settle',
              choiceArgument: argument,
            },
          },
        ],
        batch.beginOffset,
        disclosures,
      );
      expect(access.mock.calls).toEqual(
        requests.map((queued) => [
          queued.type === 'swap' ? queued.request.trader : queued.request.terms.trader,
          snapshot.configEvent,
          snapshot.offset,
        ]),
      );
      expect(settlementDisclosures).toHaveBeenCalledWith(snapshot, operationDisclosures);
    },
  );

  it.each(['DEPOSIT', 'WITHDRAW'] as const)('ignores a same-id swap event while recovering %s', async (kind) => {
    const batch = liquidityBatch(kind);
    const retryFailure = new Error('The liquidity batch must be replayed');
    const commands = {
      find: vi.fn(() => Promise.resolve(undefined)),
      submit: vi.fn(() => Promise.reject(retryFailure)),
    };
    const event = stateConsumption({
      contractId: batch.settlement.poolId,
      templateId: byPackageId(Pool),
      choice: 'Pool_Settle',
      consuming: false,
      choiceArgument: { batch: { tag: 'SettlementBatch_Swap', value: { _1: batch.settlement.settlementId, _2: [] } } },
    });
    await expect(settlementLedger(commands, [transaction(event)]).recover(batch)).rejects.toBe(retryFailure);
    expect(commands.find).toHaveBeenCalledWith(batch.commandId, 'batch');
    expect(commands.submit).toHaveBeenCalledOnce();
  });

  it('recovers only a swap variant with its tuple batch id', async () => {
    const batch = pending();
    const ignored = [
      { tag: 'SettlementBatch_Deposit', value: null },
      { tag: 'SettlementBatch_Withdrawal', value: null },
      { tag: 'SettlementBatch_Deposit', value: { _1: batch.settlement.settlementId, _2: [] } },
      { tag: 'SettlementBatch_Withdrawal', value: { _1: batch.settlement.settlementId, _2: [] } },
      { tag: 'SettlementBatch_Swap', value: { _1: 'another-batch', _2: [] } },
      { tag: 'SettlementBatch_Swap', value: { batchId: batch.settlement.settlementId, requests: [] } },
    ];
    for (const variant of ignored) {
      const retryFailure = new Error('The unconfirmed batch must be replayed');
      const commands = {
        find: vi.fn(() => Promise.resolve(undefined)),
        submit: vi.fn(() => Promise.reject(retryFailure)),
      };
      const event = stateConsumption({
        contractId: batch.settlement.poolId,
        templateId: byPackageId(Pool),
        choice: 'Pool_Settle',
        consuming: false,
        actingParties: ['operator'],
        choiceArgument: { batchId: batch.settlement.settlementId, batch: variant },
      });
      await expect(settlementLedger(commands, [transaction(event)]).recover(batch)).rejects.toBe(retryFailure);
      expect(commands.find).toHaveBeenCalledWith(batch.commandId, 'batch');
      expect(commands.submit).toHaveBeenCalledOnce();
    }
  });

  it('a matching swap tuple reaches confirmation without the previous operator command id', async () => {
    const batch = pending();
    const commands = { find: vi.fn(), submit: vi.fn() };
    const event = stateConsumption({
      contractId: batch.settlement.poolId,
      templateId: byPackageId(Pool),
      choice: 'Pool_Settle',
      consuming: false,
      actingParties: ['operator'],
      choiceArgument: { batch: { tag: 'SettlementBatch_Swap', value: { _1: batch.settlement.settlementId, _2: [] } } },
    });
    // Correlation finds the transaction; missing receipts must still prevent confirmation.
    await expect(settlementLedger(commands, [transaction(event)]).recover(batch)).rejects.toThrow(
      'Batch receipt count differs',
    );
    expect(commands.find).not.toHaveBeenCalled();
    expect(commands.submit).not.toHaveBeenCalled();
  });

  it('a construction failure is durable and cannot be rebuilt after a restart', async () => {
    const store = new CommandsStore();
    const id = randomUUID();
    await expect(
      new OperatorCommands(unusedLedger, store, SILENT_LOG).submit(id, 'batch', () =>
        Promise.reject(new Conflict('Pool access was revoked', 'ACCESS_REQUIRED')),
      ),
    ).rejects.toThrow(PreparationFailed);
    const stored = await store.find(id);
    expect(stored && 'payload' in stored).toBe(false);
    await expect(
      new OperatorCommands(unusedLedger, store, SILENT_LOG).submit(id, 'batch', () =>
        Promise.reject(new Error('A failed durable command cannot be rebuilt')),
      ),
    ).rejects.toThrow(PreparationFailed);

    const batch = pending();
    const settlement = settlementLedger(new OperatorCommands(unusedLedger, store, SILENT_LOG));
    const excluded = await settlement.submit(batch).catch((error: unknown) => error);
    expect(excluded).toBeInstanceOf(SettlementExcluded);
    expect(excluded instanceof SettlementExcluded ? excluded.code : undefined).toBe('COMMAND_NOT_PREPARED');
  });

  it('a persistence failure does not prove that a command cannot be submitted', async () => {
    const store = new CommandsStore();
    store.saveFailure = new Error('database unavailable');
    const failure = await new OperatorCommands(unusedLedger, store, SILENT_LOG)
      .submit(randomUUID(), 'batch', () => Promise.reject(new Conflict('Pool access was revoked', 'ACCESS_REQUIRED')))
      .catch((error: unknown) => error);
    expect(failure).toBe(store.saveFailure);
    expect(store.prepared.size).toBe(0);
  });

  it('consumption of the frozen state or its exact delegation excludes the batch', async () => {
    expect(inputsConsumed([transaction(stateConsumption())], pending())).toBe(true);
    const batch = pending();
    const store = new CommandsStore();
    store.prepared.set(batch.commandId, {
      payload: jsonText({
        commandId: batch.commandId,
        actAs: ['old-operator'],
        userId: 'old-user',
        commands: [{ ExerciseCommand: { contractId: 'old-grant' } }],
      }),
    });
    const revoked = transaction(
      stateConsumption({ contractId: 'old-grant', templateId: byPackageId(VenueDelegation) }),
    );
    const ledger = settlementLedger(new OperatorCommands(unusedLedger, store, SILENT_LOG), [revoked]);
    await expect(ledger.recover(batch)).rejects.toMatchObject({ code: 'OPERATOR_CHANGED' });
    expect(await new OperatorCommands(unusedLedger, store, SILENT_LOG).find(batch.commandId, 'batch')).toMatchObject({
      actAs: ['old-operator'],
      userId: 'old-user',
    });
  });

  it('unrelated state, nonconsuming and wrong-template events do not exclude the batch', () => {
    const invalid = [
      stateConsumption({ contractId: 'another-state' }),
      stateConsumption({ consuming: false }),
      stateConsumption({ templateId: 'other-package:Pool:PoolState' }),
      stateConsumption({ templateId: `${DEX_PACKAGE_ID}:OtherPool:PoolState` }),
      stateConsumption({ templateId: `${DEX_PACKAGE_ID}:Pool:PoolConfig` }),
    ];
    for (const exercised of invalid) {
      expect(inputsConsumed([transaction(exercised)], pending()), JSON.stringify(exercised)).toBe(false);
    }
  });

  it('withdrawal of even one required allocation excludes the entire atomic batch', () => {
    for (const allocation of ['first-input', 'first-output', 'second-input', 'second-output']) {
      const trader = allocation.startsWith('first') ? 'first-trader' : 'second-trader';
      expect(inputsConsumed([transaction(withdrawal(allocation, trader))], pending()), allocation).toBe(true);
    }
  });

  it('native issuer cancellation also proves a required allocation was released', () => {
    const event = withdrawal('first-input', 'issuer', {
      choice: 'Allocation_Cancel',
      exerciseResult: { output: { tag: 'AllocationResult_Cancelled', value: {} } },
    });
    expect(inputsConsumed([transaction(event)], pending())).toBe(true);
  });

  it('allocation evidence must match its own trader, interface, choice and result', () => {
    const interfaceId = byPackageId(AllocationInterface);
    const [packageId, module, entity] = interfaceId.split(':');
    const invalid = [
      withdrawal('unrelated-input', 'first-trader'),
      withdrawal('first-input', 'first-trader', { consuming: true }),
      withdrawal('first-input', 'first-trader', { choice: 'Allocation_Cancel' }),
      withdrawal('first-input', 'first-trader', { actingParties: [] }),
      withdrawal('first-input', 'other-trader'),
      withdrawal('first-input', 'second-trader'),
      withdrawal('first-input', 'first-trader', { interfaceId: `other-package:${String(module)}:${String(entity)}` }),
      withdrawal('first-input', 'first-trader', {
        interfaceId: `${String(packageId)}:OtherAllocation:${String(entity)}`,
      }),
      withdrawal('first-input', 'first-trader', {
        interfaceId: `${String(packageId)}:${String(module)}:OtherAllocation`,
      }),
    ];
    for (const exercised of invalid) {
      expect(inputsConsumed([transaction(exercised)], pending()), JSON.stringify(exercised)).toBe(false);
    }
  });

  it('an empty history and events without an exercise are not exclusion evidence', () => {
    expect(inputsConsumed([], pending())).toBe(false);
    const archived: Transaction = {
      ...transaction(stateConsumption()),
      events: [{ archived: { contractId: 'frozen-state', templateId: byPackageId(PoolState) } }],
    };
    expect(inputsConsumed([archived], pending())).toBe(false);
  });
});
