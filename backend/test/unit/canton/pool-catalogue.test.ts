import { afterEach, describe, expect, it, vi } from 'vitest';
import { ServiceCredentials } from '../../../src/canton/credentials.js';
import { LedgerHttp } from '../../../src/canton/http.js';
import { Ledger, type CreatedEvent } from '../../../src/canton/ledger.js';
import { byPackageId, Pool, PoolConfig, PoolState } from '../../../src/canton/packages.js';
import { CantonPoolLedger, type PoolRegistry } from '../../../src/canton/pool-ledger.js';
import { CantonTokenRegistry } from '../../../src/canton/token-registry.js';
import { createdEvent } from './fixtures.js';

const OFFSET = 42n;

function fixture() {
  const http = new LedgerHttp(new URL('http://127.0.0.1:1'));
  const ledger = Ledger.service(
    http,
    new ServiceCredentials(new URL('http://127.0.0.1:1'), {
      userId: 'operator',
      clientId: 'operator',
      clientSecret: 'unused',
    }),
  );
  const end = vi.spyOn(ledger, 'ledgerEnd').mockResolvedValue(OFFSET);
  const operator = vi.spyOn(ledger, 'primaryParty').mockResolvedValue('operator');
  const rights = vi.spyOn(ledger, 'canReadAs').mockResolvedValue(true);
  const events = ['one', 'two'].flatMap((id) => {
    const token = (admin: string, instrumentId: string) => ({
      instrument: { admin, id: instrumentId },
      allocationFactory: `${admin}-allocation`,
      settlementFactory: `${admin}-settlement`,
      decimals: '10',
    });
    return [
      createdEvent(id, byPackageId(Pool), {
        dvv: 'dvv',
        baseToken: token('issuer', 'BASE'),
        quoteToken: token('issuer', 'QUOTE'),
        lpToken: token('dvv', id),
        baseAccount: { owner: 'dvv', provider: null, id: `base-${id}` },
        quoteAccount: { owner: 'dvv', provider: null, id: `quote-${id}` },
      }),
      createdEvent(`config-${id}`, byPackageId(PoolConfig), {
        poolCid: id,
        dvv: 'dvv',
        venueOperator: 'operator',
        feeBps: '30',
        initialRatio: '1',
      }),
      createdEvent(`state-${id}`, byPackageId(PoolState), {
        poolCid: id,
        dvv: 'dvv',
        baseReserve: '100',
        quoteReserve: '200',
        lpTokenSupply: '10',
        baseHoldingCids: [`base-${id}`],
        quoteHoldingCids: [`quote-${id}`],
      }),
    ];
  });
  const active = vi
    .spyOn(ledger, 'activeContracts')
    .mockImplementation((_party, template) =>
      Promise.resolve(events.filter((event) => event.templateId === byPackageId(template))),
    );
  const instruments = vi.fn<PoolRegistry['instruments']>(() =>
    Promise.resolve([{ admin: 'dvv', id: 'one', symbol: 'Existing symbol', decimals: 7 }]),
  );
  const register = vi.fn<PoolRegistry['registerInstrument']>(() => Promise.resolve());
  const registry: PoolRegistry = {
    source: () => Promise.reject(new Error('Catalogue must not load token factories')),
    instruments,
    registerInstrument: register,
  };
  const tokenRegistry = new CantonTokenRegistry({
    source: (admin) => registry.source(admin),
    disclosures: () => Promise.reject(new Error('Catalogue must not load disclosure blobs')),
    disclosureMetadata: () => Promise.reject(new Error('Catalogue must not load disclosure metadata')),
  });
  return {
    ledger,
    active,
    end,
    operator,
    rights,
    events,
    instruments,
    register,
    pools: new CantonPoolLedger(ledger, registry, tokenRegistry),
  };
}

afterEach(() => vi.restoreAllMocks());

describe('pool catalogue ledger reads', () => {
  it('reads coherent pool components without disclosure blobs and registers only missing LP instruments', async () => {
    const { pools, active, instruments, register } = fixture();
    const names = new Map([['one', 'Custom pool name']]);
    const result = await pools.pools(names, 'dvv');
    expect(result.map(({ poolId, name }) => ({ poolId, name }))).toEqual([
      { poolId: 'one', name: 'Custom pool name' },
      { poolId: 'two', name: 'BASE / QUOTE' },
    ]);
    expect(result[0]).toMatchObject({
      configId: 'config-one',
      stateId: 'state-one',
      settings: { baseReserve: '100.0000000000', quoteReserve: '200.0000000000', lpTokenSupply: '10.0000000000' },
    });
    expect(active).toHaveBeenCalledTimes(3);
    for (const call of active.mock.calls)
      expect(call).toEqual(['dvv', expect.anything(), OFFSET, { includeCreatedEventBlob: false }]);
    expect(instruments).toHaveBeenCalledOnce();
    expect(register).toHaveBeenCalledExactlyOnceWith('dvv', 'two', 'LP BASE / QUOTE', 10);
  });

  it('starts the three fixed-offset contract reads without waiting for another template', async () => {
    const { pools, active, events } = fixture();
    const pending = new Map(
      [PoolConfig, PoolState, Pool].map((template) => [template, Promise.withResolvers<CreatedEvent[]>()]),
    );
    active.mockImplementation((_party, template) => {
      const read = pending.get(template);
      if (!read) throw new Error('Unexpected template');
      return read.promise;
    });
    const result = pools.pools(new Map(), 'dvv');
    await vi.waitFor(() => {
      expect(active).toHaveBeenCalledTimes(3);
    });
    for (const [template, read] of pending) {
      read.resolve(events.filter((event) => event.templateId === byPackageId(template)));
    }
    expect(await result).toHaveLength(2);
  });

  it.each([PoolConfig, PoolState])('rejects duplicate indexed $entity components', async (template) => {
    const { pools, events } = fixture();
    const original = events.find((event) => event.templateId === byPackageId(template));
    if (!original) throw new Error('Missing component');
    events.push({ ...original, contractId: 'duplicate' });
    await expect(pools.pools(new Map(), 'dvv')).rejects.toThrow('Pool does not have one current config and state');
  });

  it('still rejects malformed components that do not belong to a current pool', async () => {
    const { pools, events } = fixture();
    events.push(createdEvent('malformed', byPackageId(PoolConfig), { poolCid: 'unused' }));
    await expect(pools.pools(new Map(), 'dvv')).rejects.toThrow();
  });

  it('rereads registration state so a removed LP registration is repaired on the next refresh', async () => {
    const { pools, instruments, register } = fixture();
    await pools.pools(new Map(), 'dvv');
    register.mockClear();
    instruments.mockResolvedValue([{ admin: 'dvv', id: 'two', symbol: 'Second', decimals: 10 }]);
    await pools.pools(new Map(), 'dvv');
    expect(instruments).toHaveBeenCalledTimes(2);
    expect(register).toHaveBeenCalledExactlyOnceWith('dvv', 'one', 'LP BASE / QUOTE', 10);
  });

  it('does not read or write LP registrations when the operator has no current pools', async () => {
    const { pools, operator, instruments, register } = fixture();
    operator.mockResolvedValue('another-operator');
    expect(await pools.pools(new Map(), 'dvv')).toEqual([]);
    expect(instruments).not.toHaveBeenCalled();
    expect(register).not.toHaveBeenCalled();
  });

  it('reuses immutable contracts while rereading identity, offset, read rights, names and LP registrations', async () => {
    const { pools, active, end, operator, rights, instruments } = fixture();
    await pools.pools(new Map(), 'dvv');
    const latest = await pools.pools(new Map([['one', 'Changed name']]), 'dvv');
    expect(latest[0]?.name).toBe('Changed name');
    expect(active).toHaveBeenCalledTimes(3);
    expect(end).toHaveBeenCalledTimes(2);
    expect(operator).toHaveBeenCalledTimes(2);
    expect(rights).toHaveBeenCalledExactlyOnceWith(['dvv']);
    expect(instruments).toHaveBeenCalledTimes(2);
  });

  it('discards contracts when the offset advances or rolls back or the identity or venue changes', async () => {
    const { pools, active, end, operator } = fixture();
    await pools.pools(new Map(), 'dvv');
    end.mockResolvedValue(OFFSET + 1n);
    await pools.pools(new Map(), 'dvv');
    end.mockResolvedValue(OFFSET - 1n);
    await pools.pools(new Map(), 'dvv');
    operator.mockResolvedValue('replacement');
    expect(await pools.pools(new Map(), 'dvv')).toEqual([]);
    expect(await pools.pools(new Map(), 'other-dvv')).toEqual([]);
    expect(active.mock.calls.map(([, , offset]) => offset)).toEqual([
      OFFSET,
      OFFSET,
      OFFSET,
      OFFSET + 1n,
      OFFSET + 1n,
      OFFSET + 1n,
      OFFSET - 1n,
      OFFSET - 1n,
      OFFSET - 1n,
      OFFSET - 1n,
      OFFSET - 1n,
      OFFSET - 1n,
      OFFSET - 1n,
      OFFSET - 1n,
      OFFSET - 1n,
    ]);
    expect(active.mock.lastCall?.[0]).toBe('other-dvv');
  });

  it('lets Canton reject revoked rights even when the ledger offset has not changed', async () => {
    const { pools, active, rights } = fixture();
    await pools.pools(new Map(), 'dvv');
    rights.mockResolvedValue(false);
    active.mockRejectedValueOnce(new Error('Canton permission denied'));
    await expect(pools.pools(new Map(), 'dvv')).rejects.toThrow('Canton permission denied');
    expect(active).toHaveBeenCalledTimes(6);
    rights.mockResolvedValue(true);
    await pools.pools(new Map(), 'dvv');
    expect(active).toHaveBeenCalledTimes(9);
  });

  it('never serves cached contracts when the current rights or ledger-end check fails', async () => {
    const { pools, active, end, rights } = fixture();
    await pools.pools(new Map(), 'dvv');
    end.mockRejectedValueOnce(new Error('Ledger unavailable'));
    await expect(pools.pools(new Map(), 'dvv')).rejects.toThrow('Ledger unavailable');
    rights.mockRejectedValueOnce(new Error('Rights unavailable'));
    await expect(pools.pools(new Map(), 'dvv')).rejects.toThrow('Rights unavailable');
    expect(active).toHaveBeenCalledTimes(3);
    await pools.pools(new Map(), 'dvv');
    expect(active).toHaveBeenCalledTimes(6);
  });

  it('retries failed contracts at the same offset', async () => {
    const { pools, active } = fixture();
    active.mockRejectedValueOnce(new Error('ACS unavailable'));
    await expect(pools.pools(new Map(), 'dvv')).rejects.toThrow('ACS unavailable');
    expect(await pools.pools(new Map(), 'dvv')).toHaveLength(2);
    expect(active).toHaveBeenCalledTimes(6);
  });

  it('shares concurrent reads at the same offset after checking the second caller rights', async () => {
    const { pools, active, rights } = fixture();
    const results = await Promise.all([pools.pools(new Map(), 'dvv'), pools.pools(new Map(), 'dvv')]);
    expect(results.map((items) => items.length)).toEqual([2, 2]);
    expect(active).toHaveBeenCalledTimes(3);
    expect(rights).toHaveBeenCalledExactlyOnceWith(['dvv']);
  });

  it('does not evict a newer snapshot when an earlier concurrent read fails', async () => {
    const { pools, active, end, events } = fixture();
    const old = Promise.withResolvers<CreatedEvent[]>();
    active.mockImplementation((_party, template, offset) =>
      offset === OFFSET && template === PoolConfig
        ? old.promise
        : Promise.resolve(events.filter((event) => event.templateId === byPackageId(template))),
    );
    const first = expect(pools.pools(new Map(), 'dvv')).rejects.toThrow('Old ACS failed');
    await vi.waitFor(() => {
      expect(active).toHaveBeenCalledTimes(3);
    });
    end.mockResolvedValue(OFFSET + 1n);
    expect(await pools.pools(new Map(), 'dvv')).toHaveLength(2);
    old.reject(new Error('Old ACS failed'));
    await first;
    expect(await pools.pools(new Map(), 'dvv')).toHaveLength(2);
    expect(active).toHaveBeenCalledTimes(6);
  });

  it('keeps the newer cache when an earlier ledger-end response arrives late', async () => {
    const { pools, active, end } = fixture();
    const previous = Promise.withResolvers<bigint>();
    end.mockResolvedValue(OFFSET + 1n).mockReturnValueOnce(previous.promise);
    const first = pools.pools(new Map(), 'dvv');
    await vi.waitFor(() => {
      expect(end).toHaveBeenCalledOnce();
    });
    expect(await pools.pools(new Map(), 'dvv')).toHaveLength(2);
    previous.resolve(OFFSET);
    expect(await first).toHaveLength(2);
    expect(active).toHaveBeenCalledTimes(6);
    expect(await pools.pools(new Map(), 'dvv')).toHaveLength(2);
    expect(active).toHaveBeenCalledTimes(6);
  });

  it('still shares a newer same-offset cache after an earlier ledger-end response arrives late', async () => {
    const { pools, active, end, rights } = fixture();
    const previous = Promise.withResolvers<bigint>();
    end.mockReturnValueOnce(previous.promise);
    const first = pools.pools(new Map(), 'dvv');
    await vi.waitFor(() => {
      expect(end).toHaveBeenCalledOnce();
    });
    expect(await pools.pools(new Map(), 'dvv')).toHaveLength(2);
    previous.resolve(OFFSET);
    expect(await first).toHaveLength(2);
    expect(active).toHaveBeenCalledTimes(3);
    expect(rights).toHaveBeenCalledExactlyOnceWith(['dvv']);
  });

  it('keeps the newer identity cache when an earlier operator response arrives late', async () => {
    const { pools, active, operator } = fixture();
    const previous = Promise.withResolvers<string>();
    operator.mockResolvedValue('replacement').mockReturnValueOnce(previous.promise);
    const first = pools.pools(new Map(), 'dvv');
    await vi.waitFor(() => {
      expect(operator).toHaveBeenCalledOnce();
    });
    expect(await pools.pools(new Map(), 'dvv')).toEqual([]);
    previous.resolve('operator');
    expect(await first).toHaveLength(2);
    expect(active).toHaveBeenCalledTimes(6);
    expect(await pools.pools(new Map(), 'dvv')).toEqual([]);
    expect(active).toHaveBeenCalledTimes(6);
  });

  it('does not publish an older snapshot when its delayed read-rights check denies reuse', async () => {
    const { pools, active, end, rights } = fixture();
    await pools.pools(new Map(), 'dvv');
    const delayed = Promise.withResolvers<boolean>();
    rights.mockReturnValueOnce(delayed.promise);
    const old = pools.pools(new Map(), 'dvv');
    await vi.waitFor(() => {
      expect(rights).toHaveBeenCalledOnce();
    });
    end.mockResolvedValue(OFFSET + 1n);
    expect(await pools.pools(new Map(), 'dvv')).toHaveLength(2);
    delayed.resolve(false);
    expect(await old).toHaveLength(2);
    expect(active).toHaveBeenCalledTimes(9);
    expect(await pools.pools(new Map(), 'dvv')).toHaveLength(2);
    expect(active).toHaveBeenCalledTimes(9);
    expect(rights).toHaveBeenCalledTimes(2);
  });
});
