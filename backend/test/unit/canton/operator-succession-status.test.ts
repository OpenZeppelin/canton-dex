import { describe, expect, it, vi } from 'vitest';
import { ServiceCredentials } from '../../../src/canton/credentials.js';
import { LedgerHttp } from '../../../src/canton/http.js';
import { Ledger, type CreatedEvent, type History, type Transaction } from '../../../src/canton/ledger.js';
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

function decision(offset: bigint, successor = 'successor'): Transaction[] {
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
            choice: 'VenueDelegationProposal_Accept',
            consuming: true,
            actingParties: [successor],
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

function historyOf(transactions: readonly Transaction[]): History {
  return { transactions, recordTime: undefined, endOffset: 100n };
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
  const active = vi
    .spyOn(ledger, 'activeContracts')
    .mockImplementation((_party, template, offset) => Promise.resolve(contracts(template, offset ?? 0n)));
  const history = vi.spyOn(ledger, 'templateHistory').mockResolvedValue(historyOf(decision(95n)));
  const succession = new CantonOperatorSuccession(ledger, 'dvv');
  return { end, active, history, succession };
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
      ['dvv', Pool, 100n],
      ['dvv', PoolConfig, 100n],
      ['dvv', VenueDelegation, 100n],
      ['dvv', VenueDelegationProposal, 100n],
    ]);
    expect(history.mock.calls).toEqual([[0n, 'dvv', VenueDelegationProposal, 100n]]);
  });

  it('uses the latest decision within the same snapshot as the active contracts', async () => {
    const { end, history, succession } = fixture();
    history.mockResolvedValue(historyOf([...decision(95n), ...decision(101n, 'new-successor')]));
    expect((await succession.status())[0]?.lastDecision?.successor).toBe('successor');
    end.mockResolvedValue(101n);
    expect((await succession.status())[0]).toMatchObject({
      currentOperator: 'operator-101',
      lastDecision: { successor: 'new-successor' },
    });
    end.mockResolvedValue(99n);
    expect((await succession.status())[0]).toMatchObject({
      currentOperator: 'operator-99',
      lastDecision: { successor: 'successor' },
    });
    expect(history.mock.calls).toEqual([
      [0n, 'dvv', VenueDelegationProposal, 100n],
      [0n, 'dvv', VenueDelegationProposal, 101n],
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

  it('does not let mutation of the returned array change the cached status', async () => {
    const { succession } = fixture();
    (await succession.status()).pop();
    expect(await succession.status()).toHaveLength(1);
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
  });
});
