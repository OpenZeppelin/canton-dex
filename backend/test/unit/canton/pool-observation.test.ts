import { afterEach, describe, expect, it, vi } from 'vitest';
import { pool, poolConfig, poolState, type DamlAccount } from '../../../src/canton/contracts.js';
import { ServiceCredentials } from '../../../src/canton/credentials.js';
import { LedgerHttp } from '../../../src/canton/http.js';
import { InteractiveTransactions } from '../../../src/canton/interactive.js';
import { Ledger, type CreatedEvent } from '../../../src/canton/ledger.js';
import {
  byPackageId,
  DEX_PACKAGE_ID,
  HoldingInterface,
  Pool,
  PoolConfig,
  PoolState,
  VenueDelegation,
} from '../../../src/canton/packages.js';
import { CantonPools, poolTerms } from '../../../src/canton/pools.js';
import { CantonRequestLedger } from '../../../src/canton/request-ledger.js';
import { CantonTokenRegistry } from '../../../src/canton/token-registry.js';
import type { Account } from '../../../src/iam/accounts.js';
import type { PoolDetail } from '../../../src/pools/model.js';
import type { Instrument, Signer } from '../../../src/tokens/model.js';
import { createdEvent } from './fixtures.js';

const OFFSET = 42n;
const IDS = ['one', 'two'];
const BLOB = 'b3BhcXVlLXBhc3MtdGhyb3VnaC1ibG9i';
const THIN = { includeCreatedEventBlob: false };
const CALLER: Account = { id: 'account', issuer: 'issuer', subject: 'trader', displayName: 'Trader', role: 'TRADER' };
const SIGNER: Signer = {
  userId: 'trader',
  party: {
    preparationId: 'party',
    partyId: 'trader',
    confirmed: true,
    publicKey: 'key',
    publicKeyFingerprint: 'fingerprint',
    multiHash: 'hash',
    synchronizerId: 'sync',
    status: 'CONFIRMED',
    participantId: 'participant',
    topologyTransactions: [],
  },
};

function token(admin: string, id: string) {
  return {
    instrument: { admin, id },
    allocationFactory: `${admin}-allocation`,
    settlementFactory: `${admin}-settlement`,
    decimals: 10n,
  };
}

function holding(id: string, owner: DamlAccount, instrument: Instrument, amount: string, locked = false): CreatedEvent {
  return createdEvent(
    id,
    'foreign:Token:Holding',
    {},
    {
      createdEventBlob: BLOB,
      interfaceViews: [
        {
          interfaceId: byPackageId(HoldingInterface),
          statusCode: 0,
          value: { account: owner, instrumentId: instrument, amount, lock: locked ? {} : null },
        },
      ],
    },
  );
}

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
  vi.spyOn(ledger, 'ledgerEnd').mockResolvedValue(OFFSET);
  vi.spyOn(ledger, 'primaryParty').mockResolvedValue('operator');
  vi.spyOn(ledger, 'singleSynchronizer').mockResolvedValue('sync');
  const events: CreatedEvent[] = [];
  const reserveHoldings: CreatedEvent[] = [];
  const details = new Map<string, PoolDetail>();
  for (const id of IDS) {
    const value = {
      dvv: 'dvv',
      baseToken: token('issuer', 'BASE'),
      quoteToken: token('issuer', 'QUOTE'),
      lpToken: token('dvv', id),
      baseAccount: { owner: 'dvv', provider: null, id: `base-${id}` },
      quoteAccount: { owner: 'dvv', provider: null, id: `quote-${id}` },
    };
    const config = { poolCid: id, dvv: 'dvv', venueOperator: 'operator', feeBps: '30', initialRatio: '1' };
    const state = {
      poolCid: id,
      dvv: 'dvv',
      baseReserve: '100',
      quoteReserve: '200',
      lpTokenSupply: '10',
      baseHoldingCids: [`base-${id}`],
      quoteHoldingCids: [`quote-${id}`],
    };
    events.push(
      createdEvent(id, byPackageId(Pool), value, { createdEventBlob: BLOB }),
      createdEvent(`config-${id}`, byPackageId(PoolConfig), config, { createdEventBlob: BLOB }),
      createdEvent(`state-${id}`, byPackageId(PoolState), state, { createdEventBlob: BLOB }),
      createdEvent(
        `delegation-${id}`,
        byPackageId(VenueDelegation),
        { poolCid: id, dvv: 'dvv', venueOperator: 'operator' },
        { createdEventBlob: BLOB },
      ),
    );
    reserveHoldings.push(
      holding(`base-${id}`, value.baseAccount, value.baseToken.instrument, '100'),
      holding(`quote-${id}`, value.quoteAccount, value.quoteToken.instrument, '200'),
    );
    details.set(id, {
      poolId: id,
      name: id,
      paused: false,
      pausedAt: null,
      settings: poolTerms(pool(value), poolConfig(config), poolState(state)),
      configId: `config-${id}`,
      stateId: `state-${id}`,
      packageId: DEX_PACKAGE_ID,
      createdAt: null,
      updatedAt: '2026-01-01T00:00:00Z',
    });
  }
  const strip = (items: readonly CreatedEvent[], include = true) =>
    items.map((event) => ({
      ...event,
      createdEventBlob: include ? event.createdEventBlob : '',
    }));
  const active = vi.spyOn(ledger, 'activeContracts').mockImplementation((_party, template, at, options) => {
    expect(at).toBe(OFFSET);
    return Promise.resolve(
      strip(
        events.filter((event) => event.templateId === byPackageId(template)),
        options?.includeCreatedEventBlob,
      ),
    );
  });
  const holdings = vi.spyOn(ledger, 'activeInterfaceContracts').mockImplementation((party, name, at, options) => {
    expect(party).toBe('dvv');
    expect(name).toBe(HoldingInterface);
    expect(at).toBe(OFFSET);
    return Promise.resolve(strip(reserveHoldings, options?.includeCreatedEventBlob));
  });
  const source = vi.fn((admin: string) =>
    Promise.resolve({
      admin,
      allocationFactoryId: `${admin}-allocation`,
      settlementFactoryId: `${admin}-settlement`,
    }),
  );
  const disclosures = vi.fn(() => Promise.reject(new Error('Health must not load registry blobs')));
  const registry = new CantonTokenRegistry({
    source,
    disclosures,
    disclosureMetadata: (admin, contractId) =>
      Promise.resolve([{ templateId: `${admin}:Token:Factory`, contractId, synchronizerId: 'sync' }]),
  });
  const catalog = {
    dvv: () => Promise.resolve('dvv'),
    pool: (id: string) => {
      const detail = details.get(id);
      if (!detail) throw new Error('Unknown pool');
      return Promise.resolve(detail);
    },
    pools: () => Promise.resolve([...details.values()]),
  };
  const pools = new CantonPools(ledger, catalog, registry);
  return {
    http,
    ledger,
    pools,
    catalog,
    details,
    events,
    active,
    holdings,
    reserveHoldings,
    source,
    disclosures,
    registry,
  };
}

afterEach(() => vi.restoreAllMocks());

describe('informational pool reads', () => {
  it('shares each ACS collection across pools only within one fixed-offset operation', async () => {
    const { pools, active, holdings } = fixture();
    const operation = pools.observeAt(OFFSET);
    expect((await operation.pool('one')).lpToken.instrument.id).toBe('one');
    const values = await Promise.all(IDS.map((id) => operation.read(id)));
    expect(values.map((value) => value.health)).toEqual(['READY', 'READY']);
    expect(active).toHaveBeenCalledTimes(4);
    expect(holdings).toHaveBeenCalledOnce();
    for (const call of active.mock.calls) expect(call.slice(2)).toEqual([OFFSET, THIN]);
    expect(active.mock.calls.map(([party, template]) => [party, template.entity])).toEqual([
      ['dvv', 'Pool'],
      ['dvv', 'PoolConfig'],
      ['dvv', 'PoolState'],
      ['operator', 'VenueDelegation'],
    ]);
    expect(
      values.every((value) => value.poolEvent.createdEventBlob === '' && value.stateEvent.createdEventBlob === ''),
    ).toBe(true);
    await pools.observe('one');
    expect(active).toHaveBeenCalledTimes(8);
    expect(holdings).toHaveBeenCalledTimes(2);
  });

  it('keeps complete pool and reserve disclosures for preparation after an informational read', async () => {
    const { pools, active, holdings } = fixture();
    await pools.observe('one');
    const prepared = await pools.read('one', OFFSET);
    expect(active.mock.calls.slice(-4).every((call) => call[3]?.includeCreatedEventBlob === true)).toBe(true);
    expect(prepared.poolEvent.createdEventBlob).toBe(BLOB);
    expect(prepared.configEvent.createdEventBlob).toBe(BLOB);
    expect(prepared.stateEvent.createdEventBlob).toBe(BLOB);
    expect(holdings.mock.calls.every((call) => call[3]?.includeCreatedEventBlob === false)).toBe(true);
    const disclosed = await pools.settlementDisclosures(prepared, []);
    expect(disclosed.map((event) => event.contractId)).toEqual([
      'one',
      'config-one',
      'state-one',
      'base-one',
      'quote-one',
    ]);
    expect(disclosed.every((event) => event.createdEventBlob === BLOB)).toBe(true);
    expect(holdings.mock.lastCall).toEqual(['dvv', HoldingInterface, OFFSET]);
  });

  it('reads changed pause, name and factories even within an operation whose ledger offset did not move', async () => {
    const { pools, details, source, active } = fixture();
    const operation = pools.observeAt(OFFSET);
    const first = await operation.read('one');
    const detail = details.get('one');
    if (!detail) throw new Error('Missing fixture pool');
    details.set('one', { ...detail, name: 'Renamed', paused: true, pausedAt: '2026-01-01T00:00:00Z' });
    source.mockImplementation((admin) =>
      Promise.resolve({ admin, allocationFactoryId: 'replaced', settlementFactoryId: `${admin}-settlement` }),
    );
    const changed = await operation.read('one');
    expect(first.health).toBe('READY');
    expect(changed).toMatchObject({ name: 'Renamed', paused: true, health: 'TOKEN_FACTORY_CHANGED' });
    expect(active).toHaveBeenCalledTimes(4);
  });

  it('does not retain a failed ACS read across operations', async () => {
    const { pools, active } = fixture();
    active.mockRejectedValueOnce(new Error('Unavailable'));
    await expect(pools.observeAt(OFFSET).pool('one')).rejects.toThrow('Unavailable');
    expect((await pools.observeAt(OFFSET).read('one')).health).toBe('READY');
  });

  it.each(['backing', 'delegation'] as const)(
    'preserves missing %s health for full and informational reads',
    async (missing) => {
      const { pools, events, reserveHoldings } = fixture();
      if (missing === 'backing') reserveHoldings.shift();
      else
        events.splice(
          events.findIndex((event) => event.contractId === 'delegation-one'),
          1,
        );
      const full = await pools.read('one', OFFSET);
      const observed = await pools.observe('one');
      expect(observed.health).toBe(missing === 'backing' ? 'BACKING_MISMATCH' : 'DELEGATION_MISSING');
      expect([observed.health, observed.reason]).toEqual([full.health, full.reason]);
    },
  );
});

describe('LP position reads', () => {
  function positionsFixture(values: readonly CreatedEvent[]) {
    const current = fixture();
    const caller = current.ledger.forCaller('caller-token');
    const forwards = vi.spyOn(current.ledger, 'forCaller').mockReturnValue(caller);
    const holdings = vi.spyOn(caller, 'activeInterfaceContracts').mockResolvedValue([...values]);
    const requests = new CantonRequestLedger(
      current.ledger,
      current.pools,
      current.catalog,
      { signer: () => Promise.resolve(SIGNER) },
      new InteractiveTransactions(current.http),
      current.registry,
    );
    return { ...current, requests, callerHoldings: holdings, forwards };
  }

  it('keeps locked and available LP distinct and ignores other issuers and accounts', async () => {
    const account = { owner: 'trader', provider: null, id: '' };
    const { requests, callerHoldings, forwards, active, holdings, details } = positionsFixture([
      holding('available', account, { admin: 'dvv', id: 'one' }, '2'),
      holding('locked', account, { admin: 'dvv', id: 'one' }, '3', true),
      holding('other-issuer', account, { admin: 'other', id: 'one' }, '999'),
      holding('other-account', { ...account, id: 'reserve' }, { admin: 'dvv', id: 'one' }, '999'),
      holding('second-pool', account, { admin: 'dvv', id: 'two' }, '1'),
    ]);
    for (const [id, detail] of details)
      details.set(id, { ...detail, settings: { ...detail.settings, lpTokenInstrumentId: { admin: 'wrong', id } } });
    const result = await requests.positions(CALLER, 'first-token');
    expect(result.asOfOffset).toBe(OFFSET);
    expect(result.items[0]).toMatchObject({
      poolId: 'one',
      availableLp: '2',
      allocatedLp: '3',
      totalLp: '5',
      share: '0.5',
      baseValue: '50',
      quoteValue: '100',
    });
    expect(result.items[1]).toMatchObject({ poolId: 'two', totalLp: '1', share: '0.1' });
    expect(callerHoldings).toHaveBeenCalledWith('trader', HoldingInterface, OFFSET, THIN);
    expect(active).toHaveBeenCalledTimes(4);
    expect(holdings).toHaveBeenCalledOnce();
    await requests.positions(CALLER, 'second-token');
    expect(forwards.mock.calls).toEqual([['first-token'], ['second-token']]);
    expect(callerHoldings).toHaveBeenCalledTimes(2);
    expect(active).toHaveBeenCalledTimes(8);
  });

  it('reads actual pool instruments but skips state, health and registry when the trader holds no LP', async () => {
    const { requests, active, holdings, source, details } = positionsFixture([]);
    // A stored instrument cannot substitute for the immutable Pool contract.
    for (const [id, detail] of details)
      details.set(id, { ...detail, settings: { ...detail.settings, lpTokenInstrumentId: { admin: 'wrong', id } } });
    expect(await requests.positions(CALLER, 'caller-token')).toEqual({ items: [], asOfOffset: OFFSET });
    expect(active).toHaveBeenCalledOnce();
    expect(active.mock.calls[0]?.[1]).toBe(Pool);
    expect(holdings).not.toHaveBeenCalled();
    expect(source).not.toHaveBeenCalled();
  });
});
