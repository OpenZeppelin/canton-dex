import { describe, expect, it, vi } from 'vitest';
import { ServiceCredentials } from '../../../src/canton/credentials.js';
import { LedgerHttp } from '../../../src/canton/http.js';
import { Ledger, type CreatedEvent } from '../../../src/canton/ledger.js';
import { byPackageId, Pool, PoolConfig, type DamlName } from '../../../src/canton/packages.js';
import { CantonPoolOperators } from '../../../src/canton/pool-operators.js';
import { createdEvent } from './fixtures.js';

function contracts(template: DamlName, offset: bigint): CreatedEvent[] {
  const fields =
    template === Pool
      ? { dvv: 'dvv' }
      : { poolCid: 'pool', dvv: 'dvv', venueOperator: `operator-${String(offset)}`, feeBps: '30', initialRatio: '1' };
  return [createdEvent(template === Pool ? 'pool' : 'config', byPackageId(template), fields, { signatories: ['dvv'] })];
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
  const read = vi
    .spyOn(ledger, 'activeContracts')
    .mockImplementation((_party, template, offset) => Promise.resolve(contracts(template, offset ?? 0n)));
  return { end, read, owners: new CantonPoolOperators(ledger, 'dvv') };
}

describe('pool operator snapshots', () => {
  it('shares concurrent and later reads at one offset while checking the ledger end each time', async () => {
    const { end, read, owners } = fixture();
    const results = await Promise.all([owners.read(), owners.read()]);
    expect(results.map((result) => [...result])).toEqual([[['pool', 'operator-100']], [['pool', 'operator-100']]]);
    expect([...(await owners.read())]).toEqual([['pool', 'operator-100']]);
    expect(end).toHaveBeenCalledTimes(3);
    expect(read.mock.calls).toEqual([
      ['dvv', Pool, 100n],
      ['dvv', PoolConfig, 100n],
    ]);
  });

  it('reads changed ownership at a newer or lower offset', async () => {
    const { end, read, owners } = fixture();
    for (const offset of [100n, 101n, 99n]) {
      end.mockResolvedValue(offset);
      expect((await owners.read()).get('pool')).toBe(`operator-${String(offset)}`);
    }
    expect(read.mock.calls.map((call) => call[2])).toEqual([100n, 100n, 101n, 101n, 99n, 99n]);
  });

  it('retries a failed snapshot at the same offset', async () => {
    const { read, owners } = fixture();
    read.mockRejectedValueOnce(new Error('snapshot unavailable'));
    await expect(owners.read()).rejects.toThrow('snapshot unavailable');
    expect((await owners.read()).get('pool')).toBe('operator-100');
    expect(read).toHaveBeenCalledTimes(4);
  });

  it('does not serve cached ownership when the fresh ledger-end read fails', async () => {
    const { end, owners } = fixture();
    await owners.read();
    end.mockRejectedValueOnce(new Error('participant unavailable'));
    await expect(owners.read()).rejects.toThrow('participant unavailable');
  });

  it('does not replace a newer snapshot when an older concurrent read completes later', async () => {
    const { end, read, owners } = fixture();
    const older = Promise.withResolvers<CreatedEvent[]>();
    read.mockImplementation((_party, template, offset) =>
      offset === 100n && template === Pool ? older.promise : Promise.resolve(contracts(template, offset ?? 0n)),
    );
    const first = owners.read();
    await vi.waitFor(() => {
      expect(read).toHaveBeenCalledTimes(2);
    });
    end.mockResolvedValue(101n);
    expect((await owners.read()).get('pool')).toBe('operator-101');
    older.resolve(contracts(Pool, 100n));
    expect((await first).get('pool')).toBe('operator-100');
    expect((await owners.read()).get('pool')).toBe('operator-101');
    expect(read).toHaveBeenCalledTimes(4);
  });

  it('does not evict a newer snapshot when an older concurrent read fails later', async () => {
    const { end, read, owners } = fixture();
    const older = Promise.withResolvers<CreatedEvent[]>();
    read.mockImplementation((_party, template, offset) =>
      offset === 100n && template === Pool ? older.promise : Promise.resolve(contracts(template, offset ?? 0n)),
    );
    const first = expect(owners.read()).rejects.toThrow('old snapshot unavailable');
    await vi.waitFor(() => {
      expect(read).toHaveBeenCalledTimes(2);
    });
    end.mockResolvedValue(101n);
    expect((await owners.read()).get('pool')).toBe('operator-101');
    older.reject(new Error('old snapshot unavailable'));
    await first;
    expect((await owners.read()).get('pool')).toBe('operator-101');
    expect(read).toHaveBeenCalledTimes(4);
  });
});
