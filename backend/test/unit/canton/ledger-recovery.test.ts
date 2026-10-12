import { beforeEach, describe, expect, it } from 'vitest';
import { ServiceCredentials } from '../../../src/canton/credentials.js';
import { LedgerHttp, LedgerRejected } from '../../../src/canton/http.js';
import { Ledger, parseStoredCommands, transactionFilter, type Command } from '../../../src/canton/ledger.js';
import {
  AllocationInterface,
  byName,
  byPackageId,
  DEX_PACKAGE_ID,
  VenueDelegationProposal,
} from '../../../src/canton/packages.js';
import { LedgerUnavailable } from '../../../src/platform/errors.js';
import { jsonText } from '../../../src/platform/json.js';
import { at, without } from '../../support/json.js';
import { cantonError, TOKEN_ROUTE, type Answer } from '../support/participant.js';
import { participantFixture, wireTransaction } from './fixtures/http.js';

const COMMAND: Command = { CreateCommand: { templateId: 'package:Test:Rules', createArguments: {} } };
const DEADLINE = Date.parse('2099-01-01T00:00:00Z');
const at_ = (offsetSeconds: number) => new Date(DEADLINE + offsetSeconds * 1_000).toISOString().replace('.000Z', 'Z');

function checkpoint(offset: number, synchronizerId: string, recordTime: string) {
  return { update: { OffsetCheckpoint: { value: { offset, synchronizerTimes: [{ synchronizerId, recordTime }] } } } };
}

function transactionUpdate(
  offset: number,
  synchronizerId: string,
  recordTime: string,
  overrides: Record<string, unknown> = {},
) {
  return {
    update: {
      Transaction: {
        value: wireTransaction(`update-${String(offset)}`, offset, synchronizerId, recordTime, {
          commandId: '',
          ...overrides,
        }),
      },
    },
  };
}

describe('ledger recovery', () => {
  const participant = participantFixture();
  let ledger: Ledger;
  let updates: unknown[];
  let partyUpdates: Map<string, unknown[]>;
  let updatesFailure: Answer | undefined;
  let submitFailure: Answer | undefined;

  beforeEach(async () => {
    updates = [];
    partyUpdates = new Map();
    updatesFailure = undefined;
    submitFailure = undefined;
    await participant.open({
      ...TOKEN_ROUTE,
      'GET /v2/state/ledger-end': () => ({ body: { offset: 40 } }),
      'GET /v2/state/connected-synchronizers': () => ({
        body: { connectedSynchronizers: [{ synchronizerAlias: 'global', synchronizerId: 'synchronizer' }] },
      }),
      'POST /v2/updates': ({ body }) => {
        if (updatesFailure) return updatesFailure;
        const filters = at(body, 'updateFormat', 'includeTransactions', 'eventFormat', 'filtersByParty');
        const visible = [...partyUpdates]
          .filter(([party]) => at(filters, party) !== undefined)
          .flatMap(([, visible]) => visible);
        return { body: partyUpdates.size === 0 ? updates : visible };
      },
      'POST /v2/commands/submit-and-wait-for-transaction': () =>
        submitFailure ?? {
          body: {
            transaction: wireTransaction('confirmed', 41, 'synchronizer', at_(0)),
          },
        },
    });
    const credentials = new ServiceCredentials(new URL('/token', participant.url), {
      userId: 'operator-user',
      clientId: 'operator',
      clientSecret: 'secret',
    });
    ledger = Ledger.service(new LedgerHttp(participant.url), credentials);
  });
  const requests = (path: string) => participant.exchanges.filter((exchange) => exchange.path === path);
  const updateRequest = () => requests('/v2/updates')[0]?.body;
  const submissions = () => requests('/v2/commands/submit-and-wait-for-transaction').map((exchange) => exchange.body);

  it('proves progress with a checkpoint and no visible transactions', async () => {
    updates.push(checkpoint(40, 'synchronizer', at_(1)));
    const history = await ledger.history(10n, 'operator');
    expect(history.transactions).toEqual([]);
    expect(history.recordTime).toBe(at_(1));
    expect(history.endOffset).toBe(40n);
    expect(at(updateRequest(), 'beginExclusive')).toBe(10);
    expect(at(updateRequest(), 'endInclusive')).toBe(40);
    const filters = at(updateRequest(), 'updateFormat', 'includeTransactions', 'eventFormat', 'filtersByParty');
    expect(filters).toEqual({ operator: transactionFilter() });
  });

  it('never uses another synchronizer or a checkpoint beyond the snapshot', async () => {
    updates.push(checkpoint(40, 'other-synchronizer', at_(5)), checkpoint(41, 'synchronizer', at_(5)));
    expect((await ledger.history(10n, 'operator')).recordTime).toBeUndefined();
  });

  it('observes complete events for all readers without requesting interface views or disclosure blobs', async () => {
    const receipt = {
      offset: 20,
      contractId: 'receipt',
      templateId: 'package:Pool:SwapReceipt',
      createArgument: { trader: 'trader', poolId: 'pool', inputAllocationCid: 'allocation' },
      signatories: ['dvv'],
      observers: ['operator', 'trader'],
      createdAt: at_(-2),
    };
    const withdrawal = {
      contractId: 'allocation',
      templateId: 'issuer-package:Token:Allocation',
      interfaceId: byPackageId(AllocationInterface),
      choice: 'Allocation_Withdraw',
      consuming: false,
      actingParties: ['trader'],
      choiceArgument: { extraArgs: { context: { values: {} }, meta: { values: {} } } },
      exerciseResult: { senderHoldingCids: ['released-holding'] },
    };
    partyUpdates.set('operator', [
      transactionUpdate(20, 'synchronizer', at_(-2), { events: [{ CreatedEvent: receipt }] }),
    ]);
    partyUpdates.set('dvv', [
      transactionUpdate(30, 'synchronizer', at_(-1), {
        commandId: 'withdrawal',
        effectiveAt: at_(-3),
        events: [{ ExercisedEvent: withdrawal }],
      }),
      checkpoint(40, 'synchronizer', at_(1)),
    ]);

    const history = await ledger.observationHistory(10n, 'operator', ['dvv']);
    expect(history.endOffset).toBe(40n);
    expect(history.recordTime).toBe(at_(1));
    expect(history.transactions).toEqual([
      {
        updateId: 'update-20',
        commandId: '',
        offset: 20n,
        synchronizerId: 'synchronizer',
        recordTime: at_(-2),
        effectiveAt: at_(-2),
        events: [{ created: { ...receipt, offset: 20n, createdEventBlob: '', interfaceViews: [] } }],
      },
      {
        updateId: 'update-30',
        commandId: 'withdrawal',
        offset: 30n,
        synchronizerId: 'synchronizer',
        recordTime: at_(-1),
        effectiveAt: at_(-3),
        events: [{ exercised: withdrawal }],
      },
    ]);
    const filter = {
      cumulative: [{ identifierFilter: { WildcardFilter: { value: { includeCreatedEventBlob: false } } } }],
    };
    expect(at(updateRequest(), 'updateFormat')).toEqual({
      includeTransactions: {
        eventFormat: { filtersByParty: { operator: filter, dvv: filter }, verbose: true },
        transactionShape: 'TRANSACTION_SHAPE_LEDGER_EFFECTS',
      },
    });

    await ledger.history(10n, 'operator', ['dvv']);
    const genericFilter = {
      cumulative: [
        ...filter.cumulative,
        {
          identifierFilter: {
            InterfaceFilter: {
              value: {
                interfaceId: byName(AllocationInterface),
                includeInterfaceView: true,
                includeCreatedEventBlob: true,
              },
            },
          },
        },
      ],
    };
    expect(
      at(requests('/v2/updates')[1]?.body, 'updateFormat', 'includeTransactions', 'eventFormat', 'filtersByParty'),
    ).toEqual({
      operator: genericFilter,
      dvv: genericFilter,
    });
  });

  it.each(['history', 'observationHistory'] as const)('%s can end at an earlier verified snapshot', async (method) => {
    updates.push(
      transactionUpdate(20, 'synchronizer', at_(-1)),
      checkpoint(30, 'synchronizer', at_(1)),
      checkpoint(40, 'synchronizer', at_(2)),
    );
    const history = await ledger[method](10n, 'operator', [], 30n);
    expect(requests('/v2/state/ledger-end')).toHaveLength(1);
    expect(at(updateRequest(), 'beginExclusive')).toBe(10);
    expect(at(updateRequest(), 'endInclusive')).toBe(30);
    expect(history.endOffset).toBe(30n);
    expect(history.recordTime).toBe(at_(1));
    expect(history.transactions.map((tx) => tx.updateId)).toEqual(['update-20']);
  });

  it('reads one template with created arguments, signatories and exercised results through a fixed snapshot', async () => {
    const proposal = {
      offset: 20,
      contractId: 'proposal',
      templateId: byPackageId(VenueDelegationProposal),
      createArgument: { dvv: 'dvv', poolCid: 'pool', currentOperator: 'operator', proposedOperator: 'successor' },
      signatories: ['dvv'],
      observers: ['operator', 'successor'],
      createdAt: at_(-2),
    };
    const acceptance = {
      contractId: 'proposal',
      templateId: byPackageId(VenueDelegationProposal),
      choice: 'VenueDelegationProposal_Accept',
      consuming: true,
      actingParties: ['successor'],
      choiceArgument: { poolCid: 'pool' },
      exerciseResult: { delegationCid: 'delegation' },
    };
    updates.push(
      transactionUpdate(20, 'synchronizer', at_(-2), { events: [{ CreatedEvent: proposal }] }),
      transactionUpdate(25, 'synchronizer', at_(-1), { events: [{ ExercisedEvent: acceptance }] }),
      checkpoint(30, 'synchronizer', at_(1)),
      checkpoint(40, 'synchronizer', at_(2)),
    );

    const history = await ledger.templateHistory(10n, 'dvv', VenueDelegationProposal, 30n);

    expect(history.endOffset).toBe(30n);
    expect(history.recordTime).toBe(at_(1));
    expect(history.transactions.map((tx) => tx.events)).toEqual([
      [{ created: { ...proposal, offset: 20n, createdEventBlob: '', interfaceViews: [] } }],
      [{ exercised: acceptance }],
    ]);
    expect(updateRequest()).toEqual({
      beginExclusive: 10,
      endInclusive: 30,
      updateFormat: {
        includeTransactions: {
          eventFormat: {
            filtersByParty: {
              dvv: {
                cumulative: [
                  {
                    identifierFilter: {
                      TemplateFilter: {
                        value: { templateId: byName(VenueDelegationProposal), includeCreatedEventBlob: false },
                      },
                    },
                  },
                ],
              },
            },
            verbose: true,
          },
          transactionShape: 'TRANSACTION_SHAPE_LEDGER_EFFECTS',
        },
      },
    });
  });

  it('validates template history bounds before reading any events', async () => {
    await expect(ledger.templateHistory(10n, 'dvv', VenueDelegationProposal, 41n)).rejects.toThrow(
      'History ends outside',
    );
    await expect(ledger.templateHistory(31n, 'dvv', VenueDelegationProposal, 30n)).rejects.toThrow(
      'History begins outside',
    );
    expect(requests('/v2/state/ledger-end')).toHaveLength(2);
    expect(requests('/v2/updates')).toEqual([]);
  });

  it('keeps template history checkpoint overlap without replaying its transaction', async () => {
    updates.push(transactionUpdate(30, 'synchronizer', at_(-1)), checkpoint(30, 'synchronizer', at_(1)));
    expect(await ledger.templateHistory(30n, 'dvv', VenueDelegationProposal, 30n)).toEqual({
      transactions: [],
      recordTime: at_(1),
      endOffset: 30n,
    });
    expect(at(updateRequest(), 'beginExclusive')).toBe(29);
    expect(at(updateRequest(), 'endInclusive')).toBe(30);
  });

  it('passes a fixed snapshot through the transactions API', async () => {
    updates.push(transactionUpdate(20, 'synchronizer', at_(-1)));
    expect((await ledger.transactions(10n, 'operator', [], 30n)).map((tx) => tx.updateId)).toEqual(['update-20']);
    expect(at(updateRequest(), 'endInclusive')).toBe(30);
  });

  it.each(['history', 'observationHistory', 'transactions'] as const)(
    '%s rejects invalid snapshot ranges before reading events',
    async (method) => {
      await expect(ledger[method](10n, 'operator', [], 41n)).rejects.toThrow('History ends outside');
      await expect(ledger[method](0n, 'operator', [], -1n)).rejects.toThrow('History ends outside');
      await expect(ledger[method](31n, 'operator', [], 30n)).rejects.toThrow('History begins outside');
      expect(requests('/v2/state/ledger-end')).toHaveLength(3);
      expect(requests('/v2/updates')).toEqual([]);
    },
  );

  it.each(['history', 'observationHistory'] as const)(
    '%s rejects transactions beyond a fixed snapshot',
    async (method) => {
      updates.push(transactionUpdate(31, 'synchronizer', at_(1)));
      await expect(ledger[method](10n, 'operator', [], 30n)).rejects.toThrow(
        'Participant returned a transaction beyond the snapshot',
      );
    },
  );

  it('unions operator request events and native withdrawals visible only to DVV', async () => {
    for (const [party, offset, choice] of [
      ['operator', 20, 'PoolAccess_RequestSwap'],
      ['dvv', 30, 'Allocation_Withdraw'],
    ] as const) {
      partyUpdates.set(party, [
        transactionUpdate(offset, 'synchronizer', at_(-1), {
          events: [
            {
              ExercisedEvent: {
                contractId: 'contract',
                templateId: 'package:Module:Template',
                choice,
                consuming: false,
                actingParties: ['trader'],
                choiceArgument: {},
                exerciseResult: {},
              },
            },
          ],
        }),
      ]);
    }
    expect((await ledger.transactions(10n, 'operator')).map((tx) => tx.updateId)).toEqual(['update-20']);
    expect((await ledger.transactions(10n, 'operator', ['dvv'])).map((tx) => tx.updateId)).toEqual([
      'update-20',
      'update-30',
    ]);
    expect(
      at(requests('/v2/updates')[1]?.body, 'updateFormat', 'includeTransactions', 'eventFormat', 'filtersByParty'),
    ).toEqual({
      operator: transactionFilter(),
      dvv: transactionFilter(),
    });
  });

  it('falls back to the same synchronizer record time, not the ledger effective time', async () => {
    updates.push(
      transactionUpdate(30, 'synchronizer', at_(-1), { effectiveAt: at_(500) }),
      transactionUpdate(35, 'other-synchronizer', at_(500)),
    );
    const history = await ledger.history(10n, 'operator');
    expect(history.transactions).toHaveLength(2);
    expect(history.recordTime).toBe(at_(-1));
  });

  it.each(['history', 'observationHistory'] as const)(
    '%s overlaps an unchanged offset for a checkpoint but does not replay its transaction',
    async (method) => {
      updates.push(transactionUpdate(40, 'synchronizer', at_(-5)), checkpoint(40, 'synchronizer', at_(1)));
      const history = await ledger[method](40n, 'operator');
      expect(at(updateRequest(), 'beginExclusive')).toBe(39);
      expect(history.transactions).toEqual([]);
      expect(history.recordTime).toBe(at_(1));
    },
  );

  it.each(['history', 'observationHistory'] as const)(
    '%s overlaps a fixed snapshot for its checkpoint when the ledger has advanced',
    async (method) => {
      updates.push(transactionUpdate(30, 'synchronizer', at_(-5)), checkpoint(30, 'synchronizer', at_(1)));
      const history = await ledger[method](30n, 'operator', [], 30n);
      expect(at(updateRequest(), 'beginExclusive')).toBe(29);
      expect(at(updateRequest(), 'endInclusive')).toBe(30);
      expect(history).toEqual({ transactions: [], recordTime: at_(1), endOffset: 30n });
    },
  );

  it.each(['history', 'observationHistory'] as const)(
    '%s never returns a partial absence proof from an interrupted stream',
    async (method) => {
      updates.push(checkpoint(20, 'synchronizer', at_(1)));
      updatesFailure = cantonError(503, 14, 'Stream interrupted');
      await expect(ledger[method](10n, 'operator')).rejects.toBeInstanceOf(LedgerUnavailable);
    },
  );

  it('replays the stored commands, disclosures, offset and unknown fields', async () => {
    const disclosure = {
      contractId: 'rules',
      templateId: 'package:Test:Rules',
      createdEventBlob: Buffer.from('blob').toString('base64'),
      synchronizerId: 'synchronizer',
    };
    const built = ledger.storedCommands('batch', 'operator', ['vault'], [COMMAND], 17n, [disclosure]);
    // The stored text keeps fields this version does not know, at the top level and in commands.
    const withUnknown = { ...built, unknownExtension: 'opaque', commands: [{ ...COMMAND, unknownField: 'opaque' }] };
    const stored = parseStoredCommands(jsonText(withUnknown));
    expect((await ledger.submitStored(stored)).updateId).toBe('confirmed');
    expect((await ledger.submitStored(stored)).updateId).toBe('confirmed');
    expect(submissions()).toHaveLength(2);
    expect(stored.deduplicationPeriod).toEqual({ DeduplicationOffset: { value: 17n } });
    expect(stored.actAs).toEqual(['operator']);
    expect(stored.readAs).toEqual(['vault']);
    expect(stored.disclosedContracts).toEqual([disclosure]);
    expect(stored.packageIdSelectionPreference).toEqual([DEX_PACKAGE_ID]);
    for (const request of submissions()) {
      expect(typeof at(request, 'commands', 'submissionId')).toBe('string');
      expect(without(at(request, 'commands'), 'submissionId')).toEqual(JSON.parse(jsonText(stored)));
      expect(at(request, 'transactionFormat', 'eventFormat', 'filtersByParty')).toEqual({
        operator: transactionFilter(),
        vault: transactionFilter(),
      });
    }
    expect(at(submissions()[0], 'commands', 'submissionId')).not.toBe(at(submissions()[1], 'commands', 'submissionId'));
    const ledgerCalls = participant.exchanges.filter((exchange) => exchange.path.startsWith('/v2/'));
    expect(ledgerCalls.length).toBeGreaterThan(0);
    expect(ledgerCalls.every((exchange) => exchange.authorization === 'Bearer service-token')).toBe(true);
  });

  it('includes the standard views in a direct submission without pinning an issuer package', async () => {
    await ledger.submit('command', 'operator', ['vault'], [COMMAND]);
    const [request] = submissions();
    expect(at(request, 'commands', 'packageIdSelectionPreference')).toEqual([DEX_PACKAGE_ID]);
    expect(at(request, 'transactionFormat', 'eventFormat', 'filtersByParty')).toEqual({
      operator: transactionFilter(),
      vault: transactionFilter(),
    });
  });

  it('propagates a submission failure without retry or a change to the stored intent', async () => {
    const stored = ledger.storedCommands('batch', 'operator', [], [COMMAND], 0n, []);
    const failures: [Answer, number][] = [
      [cantonError(504, 4, 'Deadline exceeded'), 4],
      [cantonError(409, 6, 'Already exists'), 6],
      [cantonError(409, 10, 'Aborted'), 10],
      [cantonError(400, 9, 'Failed precondition'), 9],
    ];
    for (const [failure, grpcCode] of failures) {
      submitFailure = failure;
      const error = await ledger.submitStored(stored).catch((e: unknown) => e);
      if (grpcCode === 4) expect(error).toBeInstanceOf(LedgerUnavailable);
      else expect(error instanceof LedgerRejected ? error.grpcCode : undefined).toBe(grpcCode);
    }
    expect(submissions()).toHaveLength(4);
    for (const request of submissions()) {
      expect(at(request, 'commands', 'deduplicationPeriod')).toEqual({ DeduplicationOffset: { value: 0 } });
      expect(at(request, 'commands', 'commandId')).toBe('batch');
    }
  });

  it('requires the original user and offset before calling the participant', async () => {
    const stored = ledger.storedCommands('batch', 'operator', [], [COMMAND], 17n, []);
    await expect(ledger.submitStored({ ...stored, userId: 'other-user' })).rejects.toThrow();
    const { deduplicationPeriod: _withoutOffset, ...unbounded } = stored;
    await expect(ledger.submitStored(unbounded)).rejects.toThrow();
    await expect(
      ledger.submitStored({ ...stored, deduplicationPeriod: { DeduplicationOffset: { value: -1n } } }),
    ).rejects.toThrow();
    expect(submissions()).toEqual([]);
  });
});
