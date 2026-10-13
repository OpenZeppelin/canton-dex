import { describe, expect, it, vi } from 'vitest';
import { ServiceCredentials } from '../../../src/canton/credentials.js';
import { LedgerHttp } from '../../../src/canton/http.js';
import {
  Ledger,
  createdEvents,
  type CreatedEvent,
  type History,
  type Transaction,
} from '../../../src/canton/ledger.js';
import { CantonOperatorSuccession } from '../../../src/canton/operator-succession.js';
import {
  byPackageId,
  Pool,
  PoolConfig,
  VenueDelegation,
  VenueDelegationProposal,
  type DamlName,
} from '../../../src/canton/packages.js';
import { createdEvent, transaction } from './fixtures.js';

function contracts(template: DamlName, offset: bigint): CreatedEvent[] {
  if (template === VenueDelegationProposal) return [];
  const fields =
    template === Pool
      ? { dvv: 'dvv' }
      : { poolCid: 'pool', dvv: 'dvv', venueOperator: `operator-${String(offset)}`, feeBps: '30', initialRatio: '1' };
  return [
    createdEvent(template === Pool ? 'pool' : template.entity, byPackageId(template), fields, { signatories: ['dvv'] }),
  ];
}

const THIN = { includeCreatedEventBlob: false };
const CHOICES = {
  accept: 'VenueDelegationProposal_Accept',
  reject: 'VenueDelegationProposal_Reject',
  withdraw: 'VenueDelegationProposal_Withdraw',
};

function decision(offset: bigint, successor = 'successor', action: keyof typeof CHOICES = 'accept'): Transaction[] {
  const proposalId = `proposal-${String(offset)}`;
  return [
    transaction(
      [
        {
          created: createdEvent(
            proposalId,
            byPackageId(VenueDelegationProposal),
            { dvv: 'dvv', poolCid: 'pool', previousOperator: 'previous', successor },
            { signatories: ['dvv'] },
          ),
        },
      ],
      undefined,
      { offset: offset - 1n },
    ),
    transaction(
      [
        {
          exercised: {
            contractId: proposalId,
            templateId: byPackageId(VenueDelegationProposal),
            choice: CHOICES[action],
            consuming: true,
            actingParties: [action === 'withdraw' ? 'dvv' : successor],
            choiceArgument: {},
            exerciseResult: null,
          },
        },
      ],
      '2026-10-12T00:00:00Z',
      { offset },
    ),
  ];
}

function historyOf(transactions: readonly Transaction[], begin = 0n, end = 100n): History {
  return {
    transactions: transactions.filter((tx) => tx.offset > begin && tx.offset <= end),
    recordTime: undefined,
    endOffset: end,
  };
}

function fixture() {
  const ledger = Ledger.service(
    new LedgerHttp(new URL('http://participant.invalid')),
    new ServiceCredentials(new URL('http://participant.invalid/token'), {
      userId: 'dvv-user',
      clientId: 'dvv-client',
      clientSecret: 'unused',
    }),
  );
  const end = vi.spyOn(ledger, 'ledgerEnd').mockResolvedValue(100n);
  const canRead = vi.spyOn(ledger, 'canReadAs').mockResolvedValue(true);
  const active = vi
    .spyOn(ledger, 'activeContracts')
    .mockImplementation((_party, template, offset) => Promise.resolve(contracts(template, offset ?? 0n)));
  const history = vi
    .spyOn(ledger, 'templateHistory')
    .mockImplementation((begin, _party, _template, end) => Promise.resolve(historyOf(decision(95n), begin, end)));
  const succession = new CantonOperatorSuccession(ledger, 'dvv');
  return { end, canRead, active, history, succession };
}

describe('operator succession status snapshots', () => {
  it('shares concurrent and later reads without losing decisions whose proposals are no longer active', async () => {
    const { end, active, history, succession } = fixture();
    const statuses = await Promise.all([succession.status(), succession.status()]);
    statuses.push(await succession.status());
    for (const status of statuses) {
      expect(status).toEqual([
        {
          poolId: 'pool',
          currentOperator: 'operator-100',
          delegated: true,
          proposal: null,
          lastDecision: {
            proposalId: 'proposal-95',
            action: 'accept',
            previousOperator: 'previous',
            successor: 'successor',
            actor: 'successor',
            decidedAt: '2026-10-12T00:00:00Z',
          },
        },
      ]);
    }
    expect(end).toHaveBeenCalledTimes(3);
    expect(active.mock.calls).toEqual([
      ['dvv', Pool, 100n, THIN],
      ['dvv', PoolConfig, 100n, THIN],
      ['dvv', VenueDelegation, 100n, THIN],
      ['dvv', VenueDelegationProposal, 100n, THIN],
    ]);
    expect(history.mock.calls).toEqual([[0n, 'dvv', VenueDelegationProposal, 100n]]);
  });

  it('uses the latest decision within the same snapshot as the active contracts', async () => {
    const { end, history, succession } = fixture();
    history.mockImplementation((begin, _party, _template, end) =>
      Promise.resolve(historyOf([...decision(95n), ...decision(102n, 'new-successor')], begin, end)),
    );
    expect((await succession.status())[0]?.lastDecision?.successor).toBe('successor');
    end.mockResolvedValue(102n);
    expect((await succession.status())[0]).toMatchObject({
      currentOperator: 'operator-102',
      lastDecision: { successor: 'new-successor' },
    });
    end.mockResolvedValue(99n);
    expect((await succession.status())[0]).toMatchObject({
      currentOperator: 'operator-99',
      lastDecision: { successor: 'successor' },
    });
    expect(history.mock.calls).toEqual([
      [0n, 'dvv', VenueDelegationProposal, 100n],
      [100n, 'dvv', VenueDelegationProposal, 102n],
      [0n, 'dvv', VenueDelegationProposal, 99n],
    ]);
  });

  it('shares an empty snapshot without reading all history', async () => {
    const { active, history, succession } = fixture();
    active.mockResolvedValue([]);
    expect(await succession.status()).toEqual([]);
    expect(await succession.status()).toEqual([]);
    expect(active).toHaveBeenCalledTimes(4);
    expect(history).not.toHaveBeenCalled();
  });

  it.each(['accept', 'reject', 'withdraw'] as const)(
    'resolves %s after a proposal creation is before the incremental history cursor',
    async (action) => {
      const { end, active, history, succession } = fixture();
      const events = decision(101n, 'successor', action);
      history.mockImplementation((begin, _party, _template, end) =>
        Promise.resolve(historyOf([...decision(95n), ...events], begin, end)),
      );
      active.mockImplementation((_party, template, offset) =>
        Promise.resolve(
          template === VenueDelegationProposal && offset === 100n
            ? events.flatMap(createdEvents)
            : contracts(template, offset ?? 0n),
        ),
      );
      expect((await succession.status())[0]?.proposal?.proposalId).toBe('proposal-101');
      end.mockResolvedValue(101n);
      expect((await succession.status())[0]).toMatchObject({
        proposal: null,
        lastDecision: {
          proposalId: 'proposal-101',
          action,
          successor: 'successor',
          actor: action === 'withdraw' ? 'dvv' : 'successor',
        },
      });
      end.mockResolvedValue(102n);
      expect((await succession.status())[0]?.lastDecision?.proposalId).toBe('proposal-101');
      expect(history.mock.calls.map(([begin, , , end]) => [begin, end])).toEqual([
        [0n, 100n],
        [100n, 101n],
        [101n, 102n],
      ]);
    },
  );

  it('keeps action snapshots fresh and excludes blobs while preserving configuration defaults', async () => {
    const { active, history, succession } = fixture();
    await succession.status();
    active.mockClear();
    await succession.snapshot();
    await succession.snapshot();
    expect(active).toHaveBeenCalledTimes(8);
    expect(active.mock.calls.every(([, , , options]) => options?.includeCreatedEventBlob === false)).toBe(true);
    expect(history).toHaveBeenCalledTimes(1);
    active.mockClear();
    await succession.configuration('pool');
    expect(active.mock.calls.map(([, , , options]) => options)).toEqual([{}, {}]);
  });

  it.each(['active', 'history'] as const)(
    'does not advance the history cursor after a failed %s read',
    async (source) => {
      const value = fixture();
      await value.succession.status();
      value.end.mockResolvedValue(105n);
      value[source].mockRejectedValueOnce(new Error('snapshot unavailable'));
      await expect(value.succession.status()).rejects.toThrow('snapshot unavailable');
      value.end.mockResolvedValue(106n);
      expect((await value.succession.status())[0]?.lastDecision?.proposalId).toBe('proposal-95');
      expect(value.history).toHaveBeenLastCalledWith(100n, 'dvv', VenueDelegationProposal, 106n);
    },
  );

  it('discards the cursor on rollback even if reconstruction fails before the ledger advances again', async () => {
    const { end, active, history, succession } = fixture();
    await succession.status();
    end.mockResolvedValue(90n);
    active.mockRejectedValueOnce(new Error('rolled-back snapshot unavailable'));
    await expect(succession.status()).rejects.toThrow('rolled-back snapshot unavailable');
    end.mockResolvedValue(101n);
    history.mockImplementation((begin, _party, _template, end) =>
      Promise.resolve(historyOf(decision(98n, 'replacement'), begin, end)),
    );
    expect((await succession.status())[0]?.lastDecision?.successor).toBe('replacement');
    expect(history).toHaveBeenLastCalledWith(0n, 'dvv', VenueDelegationProposal, 101n);
  });

  it.each(['active', 'history'] as const)('retries the entire snapshot after a failed %s read', async (source) => {
    const fixtureValue = fixture();
    fixtureValue[source].mockRejectedValueOnce(new Error('snapshot unavailable'));
    await expect(fixtureValue.succession.status()).rejects.toThrow('snapshot unavailable');
    expect((await fixtureValue.succession.status())[0]?.currentOperator).toBe('operator-100');
    expect(fixtureValue.active).toHaveBeenCalledTimes(8);
  });

  it('does not serve cached data if the fresh ledger-end read fails', async () => {
    const { end, succession } = fixture();
    await succession.status();
    end.mockRejectedValueOnce(new Error('participant unavailable'));
    await expect(succession.status()).rejects.toThrow('participant unavailable');
  });

  it('discards both snapshots when read rights are revoked at an unchanged ledger offset', async () => {
    const { canRead, active, history, succession } = fixture();
    await succession.status();
    canRead.mockResolvedValue(false);
    active.mockRejectedValueOnce(new Error('read access revoked'));
    await expect(succession.status()).rejects.toThrow('read access revoked');
    canRead.mockResolvedValue(true);
    await succession.status();
    expect(history).toHaveBeenLastCalledWith(0n, 'dvv', VenueDelegationProposal, 100n);
    expect(active).toHaveBeenCalledTimes(12);
  });

  it('does not reuse a cached snapshot when the fresh permission check fails', async () => {
    const { canRead, active, succession } = fixture();
    await succession.status();
    canRead.mockRejectedValueOnce(new Error('rights unavailable'));
    await expect(succession.status()).rejects.toThrow('rights unavailable');
    expect(active).toHaveBeenCalledTimes(4);
  });

  it('does not let mutation of the returned array change the cached status', async () => {
    const { succession } = fixture();
    (await succession.status()).pop();
    expect(await succession.status()).toHaveLength(1);
  });

  it('does not combine a newer cursor with an older offset after a delayed permission check', async () => {
    const { end, canRead, history, succession } = fixture();
    await succession.status();
    const rights = Promise.withResolvers<boolean>();
    canRead.mockImplementationOnce(() => rights.promise);
    end.mockResolvedValue(101n);
    const older = succession.status();
    await vi.waitFor(() => {
      expect(canRead).toHaveBeenCalledTimes(1);
    });
    end.mockResolvedValue(102n);
    expect((await succession.status())[0]?.currentOperator).toBe('operator-102');
    rights.resolve(true);
    expect((await older)[0]?.currentOperator).toBe('operator-101');
    end.mockResolvedValue(103n);
    await succession.status();
    expect(history.mock.calls.map(([begin, , , end]) => [begin, end])).toEqual([
      [0n, 100n],
      [100n, 102n],
      [0n, 101n],
      [102n, 103n],
    ]);
  });

  it('keeps sharing the same snapshot if it completes during the permission check', async () => {
    const { canRead, active, history, succession } = fixture();
    const pendingHistory = Promise.withResolvers<History>();
    history.mockImplementationOnce(() => pendingHistory.promise);
    const first = succession.status();
    await vi.waitFor(() => {
      expect(history).toHaveBeenCalledTimes(1);
    });
    const rights = Promise.withResolvers<boolean>();
    canRead.mockImplementationOnce(() => rights.promise);
    const second = succession.status();
    await vi.waitFor(() => {
      expect(canRead).toHaveBeenCalledTimes(1);
    });
    pendingHistory.resolve(historyOf(decision(95n)));
    const completed = await first;
    rights.resolve(true);
    expect(await second).toEqual(completed);
    expect(history).toHaveBeenCalledTimes(1);
    expect(active).toHaveBeenCalledTimes(4);
  });

  it('does not restore a prior branch after rollback during a delayed permission check', async () => {
    const { end, canRead, history, succession } = fixture();
    await succession.status();
    const rights = Promise.withResolvers<boolean>();
    canRead.mockImplementationOnce(() => rights.promise);
    end.mockResolvedValue(101n);
    const older = succession.status();
    await vi.waitFor(() => {
      expect(canRead).toHaveBeenCalledTimes(1);
    });
    history.mockImplementation((begin, _party, _template, end) =>
      Promise.resolve(historyOf(decision(88n, 'replacement'), begin, end)),
    );
    end.mockResolvedValue(90n);
    expect((await succession.status())[0]?.lastDecision?.successor).toBe('replacement');
    rights.resolve(true);
    expect((await older)[0]?.lastDecision?.successor).toBe('replacement');
    end.mockResolvedValue(102n);
    expect((await succession.status())[0]?.lastDecision?.successor).toBe('replacement');
    expect(history.mock.calls.map(([begin, , , end]) => [begin, end])).toEqual([
      [0n, 100n],
      [0n, 90n],
      [0n, 101n],
      [90n, 102n],
    ]);
  });

  it('keeps the newer cache entry when an older history read finishes later', async () => {
    const { end, history, succession } = fixture();
    const older = Promise.withResolvers<History>();
    history.mockImplementationOnce(() => older.promise);
    const first = succession.status();
    await vi.waitFor(() => {
      expect(history).toHaveBeenCalledTimes(1);
    });
    end.mockResolvedValue(101n);
    expect((await succession.status())[0]?.currentOperator).toBe('operator-101');
    older.resolve(historyOf(decision(95n)));
    expect((await first)[0]?.currentOperator).toBe('operator-100');
    expect((await succession.status())[0]?.currentOperator).toBe('operator-101');
    expect(history).toHaveBeenCalledTimes(2);
    end.mockResolvedValue(102n);
    await succession.status();
    expect(history).toHaveBeenLastCalledWith(101n, 'dvv', VenueDelegationProposal, 102n);
  });

  it('keeps the newer history cursor when an earlier ledger-end response arrives late', async () => {
    const { end, history, succession } = fixture();
    await succession.status();
    const previous = Promise.withResolvers<bigint>();
    end.mockResolvedValue(102n).mockReturnValueOnce(previous.promise);
    const first = succession.status();
    await vi.waitFor(() => {
      expect(end).toHaveBeenCalledTimes(2);
    });
    expect((await succession.status())[0]?.currentOperator).toBe('operator-102');
    previous.resolve(101n);
    expect((await first)[0]?.currentOperator).toBe('operator-101');
    expect(history.mock.calls.map(([begin, , , end]) => [begin, end])).toEqual([
      [0n, 100n],
      [100n, 102n],
      [0n, 101n],
    ]);
    end.mockResolvedValue(103n);
    await succession.status();
    expect(history).toHaveBeenLastCalledWith(102n, 'dvv', VenueDelegationProposal, 103n);
  });

  it('still shares a newer same-offset status after an earlier ledger-end response arrives late', async () => {
    const { end, canRead, active, history, succession } = fixture();
    const previous = Promise.withResolvers<bigint>();
    end.mockReturnValueOnce(previous.promise);
    const first = succession.status();
    await vi.waitFor(() => {
      expect(end).toHaveBeenCalledOnce();
    });
    const latest = await succession.status();
    previous.resolve(100n);
    expect(await first).toEqual(latest);
    expect(active).toHaveBeenCalledTimes(4);
    expect(history).toHaveBeenCalledOnce();
    expect(canRead).toHaveBeenCalledExactlyOnceWith(['dvv']);
  });

  it('keeps the newer cache entry when an older history read fails later', async () => {
    const { end, history, succession } = fixture();
    const older = Promise.withResolvers<History>();
    history.mockImplementationOnce(() => older.promise);
    const first = expect(succession.status()).rejects.toThrow('old snapshot unavailable');
    await vi.waitFor(() => {
      expect(history).toHaveBeenCalledTimes(1);
    });
    end.mockResolvedValue(101n);
    expect((await succession.status())[0]?.currentOperator).toBe('operator-101');
    older.reject(new Error('old snapshot unavailable'));
    await first;
    expect((await succession.status())[0]?.currentOperator).toBe('operator-101');
    expect(history).toHaveBeenCalledTimes(2);
    end.mockResolvedValue(102n);
    await succession.status();
    expect(history).toHaveBeenLastCalledWith(101n, 'dvv', VenueDelegationProposal, 102n);
  });
});
