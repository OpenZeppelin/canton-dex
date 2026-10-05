import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CANCEL_REASON_KEY } from '../../src/canton/allocations.js';
import { CantonCancellationLedger } from '../../src/canton/cancellation-ledger.js';
import { ServiceCredentials } from '../../src/canton/credentials.js';
import { LedgerHttp } from '../../src/canton/http.js';
import { Ledger, type CreatedEvent, type StoredCommands, type Transaction } from '../../src/canton/ledger.js';
import { OperatorCommands } from '../../src/canton/operator-commands.js';
import { AllocationInterface, byName, byPackageId, VenueDelegation } from '../../src/canton/packages.js';
import type { Account } from '../../src/iam/accounts.js';
import { OperatorCommandStore } from '../../src/operations/commands.js';
import { jsonText } from '../../src/platform/json.js';
import { instantText } from '../../src/platform/time.js';
import { CancellationWorkflow } from '../../src/settlements/cancellation.js';
import { reference, type PendingCancellation, type QueueRequest, type Snapshot } from '../../src/settlements/model.js';
import { SettlementStore } from '../../src/settlements/store.js';
import { RequestBlocked, type SettlementLedger } from '../../src/settlements/ports.js';
import { SettlementWorkflow } from '../../src/settlements/workflow.js';
import { liquidity, NOW, swap } from '../unit/settlements/fixtures.js';
import { scenario } from './support/scenario.js';
import { scratchDatabase, type ScratchDatabase } from './support/scratch-database.js';

const DATABASE_URL = process.env.DEX_SETTLEMENT_TEST_DATABASE_URL;
const SILENT_LOG = { warn: () => undefined };
const AT = instantText(NOW);
const SNAPSHOT: Snapshot = {
  poolId: 'pool',
  paused: false,
  pausedAt: null,
  version: 'state:config',
  reserves: { stateId: 'state', baseReserve: '100', quoteReserve: '200', spotPrice: '2', invariant: '20000' },
  feeBps: '30',
  health: 'READY',
  reason: null,
  observedAt: AT,
  ledgerOffset: 42n,
  lpTokenSupply: '100',
  initialRatio: '2',
};

function present<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('Expected a value');
  return value;
}

function created(contractId: string, createArgument: unknown): CreatedEvent {
  return {
    contractId,
    createArgument,
    templateId: 'fixture',
    offset: 42n,
    createdEventBlob: '',
    interfaceViews: [],
    signatories: ['dvv'],
    observers: ['operator'],
    createdAt: AT,
  };
}

/** Native release evidence from the participant; the Daml tests exercise the actual issuer choices. */
function released(pending: PendingCancellation, allocations = pending.request.request.allocationCids): Transaction {
  return {
    updateId: 'cancellation-update',
    commandId: pending.intent.commandId,
    offset: 43n,
    synchronizerId: 'synchronizer',
    recordTime: AT,
    effectiveAt: AT,
    events: allocations.map((contractId) => ({
      exercised: {
        contractId,
        templateId: 'issuer:Allocation:Allocation',
        interfaceId: byPackageId(AllocationInterface),
        choice: 'Allocation_Cancel',
        consuming: false,
        actingParties: ['dvv'],
        choiceArgument: {
          actors: ['dvv'],
          extraArgs: { context: {}, meta: { values: { [CANCEL_REASON_KEY]: pending.intent.reason } } },
        },
        exerciseResult: { output: { tag: 'AllocationResult_Cancelled', value: {} }, meta: { values: {} } },
      },
    })),
  };
}

describe.runIf(scenario('swaps') && DATABASE_URL)('delegated request cancellation', () => {
  let scratch: ScratchDatabase;
  let cleanup: (() => Promise<void>) | undefined;
  let store: SettlementStore;
  const account = randomUUID();
  const operator: Account = {
    id: account,
    issuer: 'test',
    subject: 'operator',
    displayName: 'Operator',
    role: 'OPERATOR',
  };

  beforeEach(async () => {
    cleanup = undefined;
    scratch = await scratchDatabase(DATABASE_URL ?? '');
    cleanup = () => scratch.drop();
    store = new SettlementStore(scratch.db, 10);
    await sql`INSERT INTO accounts(id,issuer,subject,display_name,role)
      VALUES(${account},'test','trader','Trader','TRADER')`.execute(scratch.db);
    await sql`INSERT INTO pools(pool_id,config_id,state_id,package_id,name)
      VALUES('pool','config','state','package','Pool')`.execute(scratch.db);
  });

  afterEach(() => cleanup?.());

  async function insert(queued: QueueRequest): Promise<QueueRequest> {
    if (queued.type === 'swap') {
      const request = queued.request;
      const allocationCids = [`${request.swapId}-input`, `${request.swapId}-output`];
      const terms = {
        poolId: request.poolId,
        poolName: request.poolName,
        trader: request.trader,
        direction: request.direction,
        inputInstrument: request.inputInstrument,
        outputInstrument: request.outputInstrument,
        amountIn: request.amountIn,
        expectedOut: request.expectedOut,
        feeAmount: request.feeAmount,
        minOut: request.minOut,
        settlementDeadline: request.settlementDeadline,
      };
      await sql`INSERT INTO swap_quotes(id,account_id,payload) VALUES(${request.quoteId},${account},'{}')`.execute(
        scratch.db,
      );
      await sql`INSERT INTO swap_requests(id,account_id,quote_id,terms,status,arrival_sequence,submitted_at,allocation_cids)
        VALUES(${request.swapId},${account},${request.quoteId},${jsonText(terms)}::jsonb,'READY',
          ${request.arrivalSequence},${AT}::timestamptz,${jsonText(allocationCids)}::jsonb)`.execute(scratch.db);
      await sql`INSERT INTO swap_preparations(id,swap_id,command_id,action,signing,status,begin_offset)
        VALUES(${randomUUID()},${request.swapId},${randomUUID()},'SUBMIT','{}','CONFIRMED',1)`.execute(scratch.db);
      return { ...queued, request: { ...request, allocationCids } };
    }
    const request = queued.request;
    await sql`INSERT INTO liquidity_quotes(id,account_id,kind,payload)
      VALUES(${request.quoteId},${account},${request.kind},'{}')`.execute(scratch.db);
    await sql`INSERT INTO liquidity_requests(id,account_id,quote_id,kind,terms,status,arrival_sequence,submitted_at,allocation_cids)
      VALUES(${request.requestId},${account},${request.quoteId},${request.kind},${jsonText(request.terms)}::jsonb,'READY',
        ${request.arrivalSequence},${AT}::timestamptz,${jsonText(request.allocationCids)}::jsonb)`.execute(scratch.db);
    await sql`INSERT INTO liquidity_preparations(id,request_id,command_id,action,signing,status,begin_offset)
      VALUES(${randomUUID()},${request.requestId},${randomUUID()},'SUBMIT','{}','CONFIRMED',1)`.execute(scratch.db);
    return queued;
  }

  function cancellationLedger(
    submitStored: (command: StoredCommands) => Promise<Transaction>,
    history: () => readonly Transaction[],
  ): CantonCancellationLedger {
    // Use the real command encoder without contacting an identity provider or participant.
    const unused = new URL('http://unused.invalid');
    const encoder = Ledger.service(
      new LedgerHttp(unused),
      new ServiceCredentials(unused, {
        userId: 'operator-user',
        clientId: 'operator-client',
        clientSecret: 'unused',
      }),
    );
    const ledger: Pick<Ledger, 'primaryParty' | 'activeContracts' | 'storedCommands' | 'transactions'> = {
      primaryParty: () => Promise.resolve('operator'),
      activeContracts: (_party, template) =>
        Promise.resolve(
          template === VenueDelegation
            ? [created('delegation', { poolCid: 'pool', dvv: 'dvv', venueOperator: 'operator' })]
            : [],
        ),
      storedCommands: encoder.storedCommands.bind(encoder),
      transactions: () => Promise.resolve([...history()]),
    };
    return new CantonCancellationLedger(
      ledger,
      { dvv: () => Promise.resolve('dvv') },
      new OperatorCommands({ submitStored }, new OperatorCommandStore(scratch.db), SILENT_LOG),
    );
  }

  it('reserves the slippage rejection, preserves the valid prefix and confirms after restart', async () => {
    const first = await insert(swap(1n));
    const rejected = await insert(swap(2n));
    const settlementLedger: SettlementLedger = {
      snapshot: () => Promise.resolve(SNAPSHOT),
      operatorChangeReady: () => Promise.resolve(false),
      preflight: (_snapshot, requests) => {
        if (requests.length > 1)
          throw new RequestBlocked(reference(rejected), 'MIN_OUT', 'Minimum output is unavailable');
        return Promise.resolve([
          {
            type: 'swap',
            requestId: reference(first).requestId,
            amountOut: '18',
            outputInstrument: { admin: 'issuer', id: 'B' },
          },
        ]);
      },
      submit: (pending) =>
        Promise.resolve({
          fills: pending.settlement.fills,
          before: SNAPSHOT.reserves,
          after: { ...SNAPSHOT.reserves, stateId: 'after-state', baseReserve: '110', quoteReserve: '182' },
          updateId: 'prefix-update',
          confirmedAt: AT,
        }),
      preview: () => Promise.resolve([]),
      recover: () => Promise.resolve(undefined),
    };
    const batch = await new SettlementWorkflow(store, settlementLedger, SILENT_LOG, () => NOW).run(
      'pool',
      { idempotencyKey: randomUUID(), selection: null },
      operator,
    );
    expect(batch.status).toBe('CONFIRMED');
    expect(batch.requests).toEqual([reference(first)]);
    const pending = present((await store.pendingCancellations())[0]);
    expect(
      (await store.queue('pool')).find((item) => reference(item).requestId === reference(rejected).requestId)?.request
        .status,
    ).toBe('CANCELLING');

    let submissions = 0;
    let history: Transaction[] = [];
    const ledger = cancellationLedger(
      async (command) => {
        submissions++;
        expect(
          await new OperatorCommandStore(scratch.db).find(command.commandId, 'request-cancellation'),
        ).toBeDefined();
        expect(command.actAs).toEqual(['operator']);
        expect(command.deduplicationPeriod?.DeduplicationOffset?.value).toBe(1n);
        expect(command.commands[0]).toEqual({
          ExerciseCommand: {
            templateId: byName(VenueDelegation),
            contractId: 'delegation',
            choice: 'VenueDelegation_CancelRequest',
            choiceArgument: {
              allocations:
                submissions === 1 ? rejected.request.allocationCids : rejected.request.allocationCids.slice(1),
              reason: 'SlippageExceeded',
            },
          },
        });
        if (submissions === 1) throw new Error('Participant response was lost');
        return { ...released(pending, rejected.request.allocationCids.slice(1)), commandId: command.commandId };
      },
      () => history,
    );
    await new CancellationWorkflow(store, ledger, SILENT_LOG, () => NOW).reconcile();
    const original = await new OperatorCommandStore(scratch.db).find(pending.intent.commandId, 'request-cancellation');
    const restarted = new SettlementStore(scratch.reopen(), 10);
    expect((await restarted.pendingCancellations())[0]?.intent.commandId).toBe(pending.intent.commandId);
    history = [
      {
        ...released(pending),
        commandId: '',
        updateId: 'partial-withdrawal',
        events: [
          {
            exercised: {
              contractId: present(rejected.request.allocationCids[0]),
              templateId: 'issuer:Allocation:Allocation',
              interfaceId: byPackageId(AllocationInterface),
              choice: 'Allocation_Withdraw',
              consuming: false,
              actingParties: ['trader'],
              choiceArgument: {},
              exerciseResult: { output: { tag: 'AllocationResult_Withdrawn', value: {} } },
            },
          },
        ],
      },
    ];
    await new CancellationWorkflow(restarted, ledger, SILENT_LOG, () => NOW).reconcile();
    expect(submissions).toBe(1);
    expect((await restarted.pendingCancellations())[0]?.intent.commandId).not.toBe(pending.intent.commandId);
    await new CancellationWorkflow(restarted, ledger, SILENT_LOG, () => NOW).reconcile();
    expect(submissions).toBe(2);
    expect(await new OperatorCommandStore(scratch.db).find(pending.intent.commandId, 'request-cancellation')).toEqual(
      original,
    );
    expect(await restarted.pendingCancellations()).toEqual([]);
    const row = await scratch.db
      .selectFrom('swap_requests')
      .selectAll()
      .where('id', '=', reference(rejected).requestId)
      .executeTakeFirstOrThrow();
    expect(row).toMatchObject({
      status: 'CANCELLED',
      cancellation: null,
      error_code: 'SLIPPAGE_EXCEEDED',
      update_id: 'cancellation-update',
      settlement_id: null,
    });
  });

  it('releases screened deposits and finishes succession after a partial withdrawal', async () => {
    for (const kind of ['DEPOSIT', 'WITHDRAW'] as const) {
      const request = await insert(liquidity(1n, kind, 'READY'));
      if (request.type === 'swap') throw new Error('Expected a liquidity request');
      const screened =
        kind === 'WITHDRAW'
          ? await insert({
              ...request,
              request: {
                ...request.request,
                requestId: randomUUID(),
                quoteId: randomUUID(),
                arrivalSequence: 2n,
                allocationCids: ['screened-a', 'screened-b', 'screened-c'],
              },
            })
          : undefined;
      const batch = present(await store.claim('pool', randomUUID(), 'MANUAL', SNAPSHOT, NOW));
      if (kind === 'DEPOSIT') {
        await store.rejectPreparation(
          batch.commandId,
          reference(request),
          'POOL_ACCESS_REQUIRED',
          'Approval is no longer active',
          SNAPSHOT.version,
          NOW,
        );
      } else {
        await store.cancelPreparation(batch.commandId, 'POOL_PAUSED', 'Operator succession', NOW);
        await scratch.db
          .updateTable('pools')
          .set({ paused_at: AT, operator_change_from: 'old-operator' })
          .where('pool_id', '=', 'pool')
          .execute();
        await store.cancelForOperatorChange('pool', 'stale-operator', NOW);
        expect(await store.pendingCancellations()).toEqual([]);
        await store.cancelForOperatorChange('pool', 'old-operator', NOW);
      }
      const pending = present(
        (await store.pendingCancellations()).find(
          (pending) => reference(pending.request).requestId === reference(request).requestId,
        ),
      );
      expect(pending.intent.reason).toBe(kind === 'DEPOSIT' ? 'SCREENING_FAILED' : 'OPERATOR_CHANGED');
      const history: Transaction[] =
        kind === 'DEPOSIT'
          ? []
          : [
              {
                ...released(pending, ['a']),
                offset: 40n,
                updateId: 'earlier-withdrawal',
                events: [
                  {
                    exercised: {
                      contractId: 'a',
                      templateId: 'issuer:Allocation:Allocation',
                      interfaceId: byPackageId(AllocationInterface),
                      choice: 'Allocation_Withdraw',
                      consuming: false,
                      actingParties: ['trader'],
                      choiceArgument: {},
                      exerciseResult: { output: { tag: 'AllocationResult_Withdrawn', value: {} } },
                    },
                  },
                ],
              },
            ];
      if (screened)
        history.push({
          ...released({ ...pending, request: screened, intent: { ...pending.intent, reason: 'SCREENING_FAILED' } }),
          offset: 41n,
          updateId: 'earlier-screening',
          commandId: '',
        });
      const ledger = cancellationLedger(
        (command) => {
          if (kind === 'WITHDRAW') expect(command.deduplicationPeriod?.DeduplicationOffset?.value).toBe(1n);
          expect(command.commands[0]).toEqual({
            ExerciseCommand: {
              templateId: byName(VenueDelegation),
              contractId: 'delegation',
              choice: 'VenueDelegation_CancelRequest',
              choiceArgument: {
                allocations: kind === 'DEPOSIT' ? ['a', 'b', 'c'] : ['b', 'c'],
                reason: kind === 'DEPOSIT' ? 'ScreeningFailed' : 'OperatorChanged',
              },
            },
          });
          return Promise.resolve(released(pending, kind === 'DEPOSIT' ? ['a', 'b', 'c'] : ['b', 'c']));
        },
        () => history,
      );
      await new CancellationWorkflow(store, ledger, SILENT_LOG, () => NOW).reconcile();
      const row = await scratch.db
        .selectFrom('liquidity_requests')
        .selectAll()
        .where('id', '=', reference(request).requestId)
        .executeTakeFirstOrThrow();
      if (kind === 'WITHDRAW') {
        await store.cancelForOperatorChange('pool', 'old-operator', NOW);
        expect(await store.operatorChanges()).toEqual([]);
      }
      if (screened) {
        const earlier = await scratch.db
          .selectFrom('liquidity_requests')
          .select(['status', 'error_code'])
          .where('id', '=', reference(screened).requestId)
          .executeTakeFirstOrThrow();
        expect(earlier).toEqual({ status: 'CANCELLED', error_code: 'SCREENING_FAILED' });
      }
      expect(row).toMatchObject({
        status: 'CANCELLED',
        cancellation: null,
        error_code: pending.intent.reason,
        update_id: 'cancellation-update',
        settlement_id: null,
      });
    }
  });
});
