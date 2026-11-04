import { afterEach, describe, expect, it, vi } from 'vitest';
import * as contracts from '../../../src/canton/contracts.js';
import { pool, poolConfig, poolState, type DamlAccount } from '../../../src/canton/contracts.js';
import { ServiceCredentials } from '../../../src/canton/credentials.js';
import { record } from '../../../src/canton/decode.js';
import { GRPC, LedgerHttp, LedgerRejected } from '../../../src/canton/http.js';
import { InteractiveTransactions } from '../../../src/canton/interactive.js';
import { Ledger, type CreatedEvent } from '../../../src/canton/ledger.js';
import { MIN_LP_OUT_KEY } from '../../../src/canton/allocations.js';
import { liquiditySettlementId } from '../../../src/canton/liquidity-ledger.js';
import {
  AllocationInterface,
  byName,
  byPackageId,
  DEX_PACKAGE_ID,
  HoldingInterface,
  KycAttestation,
  Pool,
  PoolAccess,
  PoolConfig,
  PoolState,
  VenueDelegation,
} from '../../../src/canton/packages.js';
import { CantonPools, poolTerms } from '../../../src/canton/pools.js';
import { CantonRequestLedger } from '../../../src/canton/request-ledger.js';
import { CantonTokenRegistry, type TokenSources } from '../../../src/canton/token-registry.js';
import type { Account } from '../../../src/iam/accounts.js';
import type { WalletRequest } from '../../../src/operations/wallet-model.js';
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

function fixture(ids: readonly string[] = IDS) {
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
  const rights = vi.spyOn(ledger, 'canReadAs').mockResolvedValue(true);
  vi.spyOn(ledger, 'singleSynchronizer').mockResolvedValue('sync');
  const events: CreatedEvent[] = [];
  const reserveHoldings: CreatedEvent[] = [];
  const details = new Map<string, PoolDetail>();
  for (const id of ids) {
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
    expect(typeof at).toBe('bigint');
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
    expect(typeof at).toBe('bigint');
    return Promise.resolve(strip(reserveHoldings, options?.includeCreatedEventBlob));
  });
  const source = vi.fn((admin: string) =>
    Promise.resolve({
      admin,
      allocationFactoryId: `${admin}-allocation`,
      settlementFactoryId: `${admin}-settlement`,
    }),
  );
  const disclosures = vi.fn<TokenSources['disclosures']>(() =>
    Promise.reject(new Error('Health must not load registry blobs')),
  );
  const disclosureMetadata = vi.fn<TokenSources['disclosureMetadata']>((_admin, contractId) =>
    Promise.resolve([{ templateId: 'foreign:Token:Factory', contractId, synchronizerId: 'sync' }]),
  );
  const registry = new CantonTokenRegistry({
    source,
    disclosures,
    disclosureMetadata,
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
    disclosureMetadata,
    registry,
    rights,
  };
}

afterEach(() => vi.restoreAllMocks());

describe('informational pool reads', () => {
  it('indexes and decodes each collection once across three pools at the same snapshot', async () => {
    const ids = ['one', 'two', 'three'];
    const { pools, active, holdings, catalog } = fixture(ids);
    const decodePool = vi.spyOn(contracts, 'pool');
    const decodeConfig = vi.spyOn(contracts, 'poolConfig');
    const decodeState = vi.spyOn(contracts, 'poolState');
    const decodeDelegation = vi.spyOn(contracts, 'venueDelegation');
    const metadata = vi.spyOn(catalog, 'pool');
    const operation = pools.observeAt(OFFSET);

    await Promise.all(ids.map((id) => operation.components(id)));
    expect(decodeDelegation).not.toHaveBeenCalled();
    expect(holdings).not.toHaveBeenCalled();
    expect((await Promise.all(ids.map((id) => operation.read(id)))).map((value) => value.health)).toEqual([
      'READY',
      'READY',
      'READY',
    ]);
    await Promise.all(ids.map((id) => pools.observeAt(OFFSET).components(id)));
    await operation.pool('one');

    for (const decode of [decodePool, decodeConfig, decodeState, decodeDelegation]) {
      expect(decode).toHaveBeenCalledTimes(ids.length);
    }
    expect(active).toHaveBeenCalledTimes(4);
    expect(holdings).toHaveBeenCalledOnce();
    expect(metadata).toHaveBeenCalledTimes(3 * ids.length);

    await pools.observeAt(OFFSET + 1n).read('one');
    expect(decodePool).toHaveBeenCalledTimes(ids.length + 1);
    for (const decode of [decodeConfig, decodeState, decodeDelegation]) {
      expect(decode).toHaveBeenCalledTimes(2 * ids.length);
    }
    expect(active).toHaveBeenCalledTimes(8);
  });

  it.each([
    { template: Pool, id: 'one', error: 'Pool is missing or ambiguous' },
    { template: PoolConfig, id: 'config-one', error: 'Pool configuration is missing or ambiguous' },
    { template: PoolState, id: 'state-one', error: 'Pool state is missing or ambiguous' },
    { template: VenueDelegation, id: 'delegation-one', error: 'Multiple settlement delegations for pool' },
  ])('preserves duplicate $template.entity candidates in the index', async ({ id, error }) => {
    const { pools, events } = fixture();
    const original = events.find((event) => event.contractId === id);
    if (!original) throw new Error('Missing fixture contract');
    events.push({ ...original });
    await expect(pools.read('one', OFFSET)).rejects.toThrow(error);
    await expect(pools.observe('one')).rejects.toThrow(error);
  });

  it.each([PoolConfig, PoolState, VenueDelegation])(
    'preserves malformed $entity collection failures and retries the derived index',
    async (template) => {
      const { pools, events, active } = fixture();
      const original = events.find((event) => event.templateId === byPackageId(template));
      if (!original) throw new Error('Missing fixture contract');
      const argument: Record<string, unknown> = {};
      const invalid = { ...original, contractId: 'malformed-other', createArgument: argument };
      events.push(invalid);
      await expect(pools.read('one', OFFSET)).rejects.toThrow('Unexpected participant response');
      await expect(pools.observe('one')).rejects.toThrow('Unexpected participant response');
      // Repair the test response in place: the raw ACS fulfilled, only its derived index failed.
      Object.assign(argument, record(original.createArgument, 'Fixture contract'), { poolCid: 'another-pool' });
      expect((await pools.observe('one')).health).toBe('READY');
      expect(active.mock.calls.filter(([, requested]) => requested === template)).toHaveLength(2);
    },
  );

  it('decodes only a requested pool when an unrelated pool contract is malformed', async () => {
    const { pools, events } = fixture();
    events.push(createdEvent('another-pool', byPackageId(Pool), {}));
    expect((await pools.read('one', OFFSET)).health).toBe('READY');
    expect((await pools.observe('one')).health).toBe('READY');
    await expect(pools.observeAt(OFFSET).pool('another-pool')).rejects.toThrow('Unexpected participant response');
  });

  it('shares each ACS collection across operations at one offset after checking current read rights', async () => {
    const { pools, active, holdings, rights } = fixture();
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
    expect(active).toHaveBeenCalledTimes(4);
    expect(holdings).toHaveBeenCalledOnce();
    expect(rights.mock.calls).toEqual([[['operator', 'dvv']], [['operator', 'dvv']], [['operator', 'dvv']]]);
  });

  it('keeps complete pool and reserve disclosures for preparation after an informational read', async () => {
    const { pools, active, holdings, rights } = fixture();
    await pools.observe('one');
    rights.mockRejectedValue(new Error('Preparation must authorize its own ACS reads'));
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
    await pools.read('one', OFFSET);
    expect(active).toHaveBeenCalledTimes(12);
    expect(rights).not.toHaveBeenCalled();
  });

  it('reads changed pause, name and factories across operations whose ledger offset did not move', async () => {
    const { pools, details, source, active } = fixture();
    const operation = pools.observeAt(OFFSET);
    const first = await operation.read('one');
    const detail = details.get('one');
    if (!detail) throw new Error('Missing fixture pool');
    details.set('one', { ...detail, name: 'Renamed', paused: true, pausedAt: '2026-01-01T00:00:00Z' });
    source.mockImplementation((admin) =>
      Promise.resolve({ admin, allocationFactoryId: 'replaced', settlementFactoryId: `${admin}-settlement` }),
    );
    const changed = await pools.observe('one');
    expect(first.health).toBe('READY');
    expect(changed).toMatchObject({ name: 'Renamed', paused: true, health: 'TOKEN_FACTORY_CHANGED' });
    expect(active).toHaveBeenCalledTimes(4);
  });

  it('keeps a pool healthy with its registered LP factories after the DVV defaults change', async () => {
    const { pools, source, disclosures, disclosureMetadata } = fixture();
    source.mockImplementation((admin) =>
      Promise.resolve({
        admin,
        allocationFactoryId: admin === 'dvv' ? 'new-default-allocation' : `${admin}-allocation`,
        settlementFactoryId: admin === 'dvv' ? 'new-default-settlement' : `${admin}-settlement`,
      }),
    );
    expect((await pools.observe('one')).health).toBe('READY');
    expect((await pools.read('one', OFFSET)).health).toBe('READY');
    expect(disclosureMetadata).toHaveBeenCalledWith('dvv', 'dvv-allocation');
    expect(disclosureMetadata).toHaveBeenCalledWith('dvv', 'dvv-settlement');
    for (const missing of ['dvv-allocation', 'dvv-settlement']) {
      disclosureMetadata.mockImplementation((_admin, contractId) =>
        Promise.resolve(
          contractId === missing ? [] : [{ templateId: 'foreign:Token:Factory', contractId, synchronizerId: 'sync' }],
        ),
      );
      expect((await pools.observe('one')).health).toBe('TOKEN_REGISTRY_UNAVAILABLE');
    }
    expect(disclosures).not.toHaveBeenCalled();
  });

  it('does not retain a failed ACS read across operations', async () => {
    const { pools, active } = fixture();
    active.mockRejectedValueOnce(new Error('Unavailable'));
    await expect(pools.observeAt(OFFSET).pool('one')).rejects.toThrow('Unavailable');
    expect((await pools.observeAt(OFFSET).read('one')).health).toBe('READY');
  });

  it('retries only a failed holdings collection at the same offset', async () => {
    const { pools, active, holdings } = fixture();
    holdings.mockRejectedValueOnce(new Error('Holdings unavailable'));
    await expect(pools.observe('one')).rejects.toThrow('Holdings unavailable');
    expect((await pools.observe('one')).health).toBe('READY');
    expect(active).toHaveBeenCalledTimes(4);
    expect(holdings).toHaveBeenCalledTimes(2);
  });

  it('reads market components without settlement health, reserve holdings or registry queries', async () => {
    const { pools, active, holdings, source, details } = fixture();
    const operation = pools.observeAt(OFFSET);
    const components = await Promise.all(IDS.map((id) => operation.components(id)));
    expect(components.map((value) => poolTerms(value.pool, value.config, value.state))).toEqual(
      IDS.map((id) => details.get(id)?.settings),
    );
    expect(active.mock.calls.map(([, template]) => template.entity)).toEqual(['Pool', 'PoolConfig', 'PoolState']);
    expect(holdings).not.toHaveBeenCalled();
    expect(source).not.toHaveBeenCalled();
    expect(components.every((value) => !('health' in value) && !('delegationEvent' in value))).toBe(true);
    const detail = details.get('one');
    if (!detail) throw new Error('Missing fixture pool');
    details.set('one', { ...detail, name: 'Updated market', paused: true });
    expect(await pools.observeAt(OFFSET).components('one')).toMatchObject({ name: 'Updated market', paused: true });
    expect(active).toHaveBeenCalledTimes(3);
    expect((await operation.read('one')).health).toBe('READY');
    expect(active).toHaveBeenCalledTimes(4);
    expect(holdings).toHaveBeenCalledOnce();
  });

  it('keeps only the latest offset, including on rollback to an offset previously observed', async () => {
    const { pools, active } = fixture();
    for (const at of [OFFSET, OFFSET + 1n, OFFSET + 2n, OFFSET]) await pools.observeAt(at).pool('one');
    await pools.observeAt(OFFSET).pool('one');
    expect(active.mock.calls.map((call) => call[2])).toEqual([OFFSET, OFFSET + 1n, OFFSET + 2n, OFFSET]);
  });

  it('invalidates the cache when either current service party or DVV changes at the same offset', async () => {
    const { pools, ledger, catalog, active } = fixture();
    await pools.observeAt(OFFSET).pool('one');
    vi.spyOn(ledger, 'primaryParty').mockResolvedValue('successor');
    await pools.observeAt(OFFSET).pool('one');
    const authority = vi.spyOn(catalog, 'dvv').mockResolvedValue('other-dvv');
    await expect(pools.observeAt(OFFSET).pool('one')).rejects.toThrow('Pool authority differs');
    authority.mockResolvedValue('dvv');
    await pools.observeAt(OFFSET).pool('one');
    expect(active.mock.calls.map(([party]) => party)).toEqual(['dvv', 'dvv', 'other-dvv', 'dvv']);
  });

  it('does not serve cached data when the fresh identity or ledger-end request fails', async () => {
    const { pools, ledger, active } = fixture();
    await pools.observe('one');
    vi.spyOn(ledger, 'primaryParty').mockRejectedValueOnce(new Error('Service user unavailable'));
    await expect(pools.observe('one')).rejects.toThrow('Service user unavailable');
    vi.spyOn(ledger, 'ledgerEnd').mockRejectedValueOnce(new Error('Ledger unavailable'));
    await expect(pools.observe('one')).rejects.toThrow('Ledger unavailable');
    expect(active).toHaveBeenCalledTimes(4);
  });

  it('uses the participant original refusal when read rights are revoked without moving the ledger', async () => {
    const { pools, rights, active } = fixture();
    await pools.observe('one');
    rights.mockResolvedValueOnce(false);
    const refusal = new LedgerRejected(403, 'PERMISSION_DENIED', GRPC.PERMISSION_DENIED, 'DVV read right revoked');
    active.mockRejectedValueOnce(refusal);
    await expect(pools.observe('one')).rejects.toBe(refusal);
    expect(active).toHaveBeenCalledTimes(5);
    expect((await pools.observe('one')).health).toBe('READY');
    expect(active).toHaveBeenCalledTimes(9);
  });

  it('allows an ordinary ACS response when its explicit-rights precheck does not permit cache reuse', async () => {
    const { pools, rights, active } = fixture();
    await pools.observeAt(OFFSET).pool('one');
    rights.mockResolvedValueOnce(false);
    expect((await pools.observeAt(OFFSET).pool('one')).lpToken.instrument.id).toBe('one');
    expect(active).toHaveBeenCalledTimes(2);
    await pools.observeAt(OFFSET).pool('one');
    expect(active).toHaveBeenCalledTimes(3);
  });

  it('propagates a rights endpoint failure and retries with a new snapshot at the same offset', async () => {
    const { pools, rights, active } = fixture();
    await pools.observeAt(OFFSET).pool('one');
    const unavailable = new Error('Rights unavailable');
    rights.mockRejectedValueOnce(unavailable);
    await expect(pools.observeAt(OFFSET).pool('one')).rejects.toBe(unavailable);
    expect(active).toHaveBeenCalledOnce();
    await pools.observeAt(OFFSET).pool('one');
    expect(active).toHaveBeenCalledTimes(2);
  });

  it.each(['false', 'error'] as const)('keeps a newer snapshot when an old rights check returns %s', async (finish) => {
    const { pools, active, rights } = fixture();
    await pools.observeAt(OFFSET).pool('one');
    const oldRights = Promise.withResolvers<boolean>();
    rights.mockReturnValueOnce(oldRights.promise);
    const pending = pools.observeAt(OFFSET).pool('one');
    const first = finish === 'error' ? expect(pending).rejects.toThrow('Old rights failed') : pending;
    await vi.waitFor(() => {
      expect(rights).toHaveBeenCalledOnce();
    });
    await pools.observeAt(OFFSET + 1n).pool('one');
    if (finish === 'error') oldRights.reject(new Error('Old rights failed'));
    else oldRights.resolve(false);
    await first;
    await pools.observeAt(OFFSET + 1n).pool('one');
    expect(active).toHaveBeenCalledTimes(finish === 'error' ? 2 : 3);
  });

  it.each(['resolve', 'reject'] as const)('keeps a newer snapshot when an old ACS read later %ss', async (finish) => {
    const { pools, active, events } = fixture();
    const previous = Promise.withResolvers<CreatedEvent[]>();
    active.mockImplementationOnce(() => previous.promise);
    const pending = pools.observeAt(OFFSET).pool('one');
    const first = finish === 'reject' ? expect(pending).rejects.toThrow('Old read failed') : pending;
    await vi.waitFor(() => {
      expect(active).toHaveBeenCalledOnce();
    });
    await pools.observeAt(OFFSET + 1n).pool('one');
    if (finish === 'reject') previous.reject(new Error('Old read failed'));
    else previous.resolve(events.filter((event) => event.templateId === byPackageId(Pool)));
    await first;
    await pools.observeAt(OFFSET + 1n).pool('one');
    expect(active).toHaveBeenCalledTimes(2);
  });

  it('does not publish an older snapshot after its identity request finishes late', async () => {
    const { pools, ledger, active } = fixture();
    const previous = Promise.withResolvers<string>();
    const primary = vi.spyOn(ledger, 'primaryParty').mockReturnValueOnce(previous.promise);
    const first = pools.observeAt(OFFSET).pool('one');
    await vi.waitFor(() => {
      expect(primary).toHaveBeenCalledOnce();
    });
    await pools.observeAt(OFFSET + 1n).pool('one');
    previous.resolve('operator');
    await first;
    await pools.observeAt(OFFSET + 1n).pool('one');
    expect(active.mock.calls.map((call) => call[2])).toEqual([OFFSET + 1n, OFFSET]);
  });

  it('does not publish an older snapshot after its ledger-end request finishes late', async () => {
    const { pools, ledger, active } = fixture();
    const previous = Promise.withResolvers<bigint>();
    const end = vi
      .spyOn(ledger, 'ledgerEnd')
      .mockResolvedValue(OFFSET + 1n)
      .mockReturnValueOnce(previous.promise);
    const first = pools.observe('one');
    await vi.waitFor(() => {
      expect(end).toHaveBeenCalledOnce();
    });
    await pools.observe('one');
    previous.resolve(OFFSET);
    await first;
    await pools.observe('one');
    expect(active.mock.calls.map((call) => call[2])).toEqual([
      OFFSET + 1n,
      OFFSET + 1n,
      OFFSET + 1n,
      OFFSET + 1n,
      OFFSET,
      OFFSET,
      OFFSET,
      OFFSET,
    ]);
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

describe('wallet quote reads', () => {
  const operation = {
    family: 'swap',
    input: { poolId: 'one', direction: 'BaseToQuote', amountIn: '1', slippageBps: 100 },
  } as const;

  function quoteFixture() {
    const current = fixture();
    current.events.push(
      createdEvent(
        'access',
        byPackageId(PoolAccess),
        { trader: 'trader', venueOperator: 'operator', poolCid: 'one', attestationCid: 'kyc' },
        { createdEventBlob: BLOB },
      ),
      createdEvent(
        'kyc',
        byPackageId(KycAttestation),
        { trader: 'trader', venueOperator: 'operator', pools: ['one'] },
        { createdEventBlob: BLOB },
      ),
    );
    const available = holding(
      'trader-input',
      { owner: 'trader', provider: null, id: '' },
      { admin: 'issuer', id: 'BASE' },
      '10',
    );
    // Service reads use the fixture above; caller reads exercise Ledger's actual ACS filter and decoder.
    const callerReads = vi.spyOn(current.http, 'call').mockImplementation(({ method, path, body }) => {
      expect([method, path]).toEqual(['POST', '/v2/state/active-contracts']);
      expect(body).toEqual({
        activeAtOffset: OFFSET,
        eventFormat: {
          filtersByParty: {
            trader: {
              cumulative: [
                {
                  identifierFilter: {
                    InterfaceFilter: {
                      value: {
                        interfaceId: byName(HoldingInterface),
                        includeInterfaceView: true,
                        includeCreatedEventBlob: false,
                      },
                    },
                  },
                },
              ],
            },
          },
          verbose: true,
        },
      });
      return Promise.resolve([
        {
          contractEntry: {
            JsActiveContract: {
              createdEvent: {
                ...available,
                createdEventBlob: '',
                interfaceViews: available.interfaceViews.map((view) => ({
                  interfaceId: view.interfaceId,
                  viewStatus: { code: view.statusCode },
                  viewValue: view.value,
                })),
              },
            },
          },
        },
      ]);
    });
    const interactive = new InteractiveTransactions(current.http);
    const requests = new CantonRequestLedger(
      current.ledger,
      current.pools,
      current.catalog,
      { signer: () => Promise.resolve(SIGNER) },
      interactive,
      current.registry,
    );
    return { ...current, requests, interactive, callerReads };
  }

  it('identifies input token precision errors before reading holdings', async () => {
    const { requests, pools, callerReads } = quoteFixture();
    const snapshot = await pools.observe('one');
    vi.spyOn(pools, 'observe').mockResolvedValue({
      ...snapshot,
      pool: { ...snapshot.pool, baseToken: { ...snapshot.pool.baseToken, decimals: 8n } },
    });
    await expect(
      requests.quote(
        { family: 'swap', input: { ...operation.input, amountIn: '0.000000001' } },
        'precision',
        CALLER,
        'token',
      ),
    ).rejects.toMatchObject({ field: 'amountIn', message: 'Amount must be positive and fit the token precision' });
    expect(callerReads).not.toHaveBeenCalled();
  });

  it('uses the LP factories fixed in the pool for liquidity operations', async () => {
    const { requests, pools, disclosures } = quoteFixture();
    const snapshot = await pools.read('one', OFFSET);
    const selected = {
      ...snapshot,
      pool: {
        ...snapshot.pool,
        lpToken: { ...snapshot.pool.lpToken, allocationFactory: 'lp-allocation', settlementFactory: 'lp-settlement' },
      },
    };
    disclosures.mockImplementation((admin, contractId) =>
      Promise.resolve([
        { templateId: `${admin}:Token:Factory`, contractId, createdEventBlob: BLOB, synchronizerId: 'sync' },
      ]),
    );
    const operations = await requests.operations(selected);
    expect(operations.disclosures.map((event) => event.contractId).sort()).toEqual([
      'issuer-allocation',
      'issuer-settlement',
      'lp-allocation',
      'lp-settlement',
    ]);
    disclosures.mockImplementation((admin, contractId) =>
      Promise.resolve(
        contractId === 'lp-allocation'
          ? []
          : [{ templateId: `${admin}:Token:Factory`, contractId, createdEventBlob: BLOB, synchronizerId: 'sync' }],
      ),
    );
    await expect(requests.operations(selected)).rejects.toMatchObject({ code: 'TOKEN_REGISTRY_UNAVAILABLE' });
  });

  it('recovers an LP allocation with its pool factory after the DVV defaults change', async () => {
    const { requests, pools, ledger, source, disclosures, interactive } = quoteFixture();
    vi.spyOn(pools, 'inputs').mockResolvedValue(['input']);
    const quote = await requests.quote(
      { family: 'deposit', input: { poolId: 'one', maxBaseAmount: '1', maxQuoteAmount: '2', slippageBps: 100 } },
      'quote',
      CALLER,
      'token',
    );
    const expired = '1970-01-01T00:00:00Z';
    const request: WalletRequest<'deposit'> = {
      family: 'deposit',
      requestId: 'deposit',
      quoteId: quote.quoteId,
      terms: { ...quote, settlementDeadline: expired },
      status: 'EXPIRED',
      arrivalSequence: 1n,
      createdAt: expired,
      submittedAt: expired,
      updatedAt: expired,
      settlementId: null,
      result: null,
      allocationCids: ['base-allocation', 'quote-allocation', 'lp-allocation'],
      updateId: null,
      errorCode: null,
      error: null,
      canRecover: true,
    };
    const allocation = createdEvent(
      'lp-allocation',
      'dvv:Token:Allocation',
      {},
      {
        interfaceViews: [
          {
            interfaceId: byPackageId(AllocationInterface),
            statusCode: 0,
            value: {
              settlement: { executors: ['dvv'], id: liquiditySettlementId(request), cid: 'one' },
              allocation: {
                admin: 'dvv',
                authorizer: { owner: 'trader', provider: null, id: '' },
                transferLegSides: [],
                settlementDeadline: expired,
                nextIterationFunding: {},
                committed: true,
                meta: { values: { [MIN_LP_OUT_KEY]: quote.minLpOut } },
              },
              numIterations: '0',
            },
          },
        ],
      },
    );
    vi.spyOn(ledger, 'activeInterfaceContracts').mockResolvedValue([allocation]);
    source.mockResolvedValue({
      admin: 'dvv',
      allocationFactoryId: 'new-allocation',
      settlementFactoryId: 'new-settlement',
    });
    disclosures.mockImplementation((admin, contractId) =>
      Promise.resolve([
        { templateId: `${admin}:Token:Factory`, contractId, createdEventBlob: BLOB, synchronizerId: 'sync' },
      ]),
    );
    const prepare = vi.spyOn(interactive, 'prepare').mockResolvedValue({
      preparedTransaction: 'prepared',
      preparedTransactionHash: 'hash',
      hashingSchemeVersion: 3,
      partyId: 'trader',
      publicKeyFingerprint: 'fingerprint',
      expiresAt: quote.quoteExpiresAt,
    });
    await requests.prepareRecovery('recover', request, CALLER, 'token');
    expect(disclosures).toHaveBeenCalledExactlyOnceWith('dvv', 'dvv-allocation');
    expect(prepare.mock.calls[0]?.[5].map((event) => event.contractId).sort()).toEqual([
      'config-one',
      'dvv-allocation',
      'one',
    ]);
  });

  it('quotes positive swap and liquidity minima without exceeding the selected slippage for tiny outputs', async () => {
    const { requests, pools } = quoteFixture();
    const snapshot = await pools.observe('one');
    vi.spyOn(pools, 'observe').mockResolvedValue({
      ...snapshot,
      pool: {
        ...snapshot.pool,
        baseToken: { ...snapshot.pool.baseToken, decimals: 8n },
        quoteToken: { ...snapshot.pool.quoteToken, decimals: 8n },
      },
    });
    vi.spyOn(pools, 'inputs').mockResolvedValue(['input']);

    const swap = await requests.quote(
      { family: 'swap', input: { ...operation.input, amountIn: '0.00000001' } },
      'swap',
      CALLER,
      'token',
    );
    expect(swap).toMatchObject({
      expectedOut: '0.00000001',
      minOut: '0.00000001',
      feeAmount: '0.00000000003',
    });

    const deposit = await requests.quote(
      {
        family: 'deposit',
        input: { poolId: 'one', maxBaseAmount: '0.00000001', maxQuoteAmount: '0.00000002', slippageBps: 100 },
      },
      'deposit',
      CALLER,
      'token',
    );
    expect(deposit).toMatchObject({
      expectedLpOut: '0.000000001',
      minLpOut: '0.000000001',
    });

    const withdrawal = await requests.quote(
      { family: 'withdraw', input: { poolId: 'one', lpAmount: '0.000000001', slippageBps: 100 } },
      'withdrawal',
      CALLER,
      'token',
    );
    expect(withdrawal).toMatchObject({
      expectedBaseOut: '0.00000001',
      expectedQuoteOut: '0.00000002',
      minBaseOut: '0.00000001',
      minQuoteOut: '0.00000002',
    });

    await expect(
      requests.quote(
        { family: 'withdraw', input: { poolId: 'one', lpAmount: '0.0000000001', slippageBps: 100 } },
        'dust',
        CALLER,
        'token',
      ),
    ).rejects.toMatchObject({ code: 'AMOUNT_TOO_SMALL' });
  });

  it('reuses only the authorized pool snapshot while reading access and each caller token afresh', async () => {
    const { requests, callerReads, active, holdings, rights } = quoteFixture();
    const first = await requests.quote(operation, 'first', CALLER, 'first-token');
    const second = await requests.quote(operation, 'second', CALLER, 'second-token');
    expect(second).toMatchObject({
      stateId: 'state-one',
      amountIn: first.amountIn,
      expectedOut: first.expectedOut,
      minOut: first.minOut,
    });
    expect(callerReads.mock.calls.map(([call]) => call.token)).toEqual(['first-token', 'second-token']);
    expect(active.mock.calls.map(([, template]) => template.entity)).toEqual([
      'Pool',
      'PoolConfig',
      'PoolState',
      'VenueDelegation',
      'PoolAccess',
      'KycAttestation',
      'PoolAccess',
      'KycAttestation',
    ]);
    expect(active.mock.calls.every((call) => call[2] === OFFSET && call[3]?.includeCreatedEventBlob === false)).toBe(
      true,
    );
    expect(active.mock.calls.slice(-4).map(([party]) => party)).toEqual([
      'operator',
      'operator',
      'operator',
      'operator',
    ]);
    expect(holdings).toHaveBeenCalledOnce();
    expect(rights).toHaveBeenCalledExactlyOnceWith(['operator', 'dvv']);
  });

  it('rejects a fresh quote when KYC is revoked despite an unchanged cached pool', async () => {
    const { requests, events, callerReads, holdings } = quoteFixture();
    await requests.quote(operation, 'first', CALLER, 'first-token');
    events.splice(
      events.findIndex((event) => event.contractId === 'kyc'),
      1,
    );
    await expect(requests.quote(operation, 'second', CALLER, 'second-token')).rejects.toMatchObject({
      code: 'POOL_ACCESS_REQUIRED',
    });
    expect(holdings).toHaveBeenCalledOnce();
    expect(callerReads).toHaveBeenCalledOnce();
  });

  it.each(['caller', 'service'] as const)(
    'propagates revoked %s rights instead of returning a cached quote',
    async (who) => {
      const { requests, callerReads, rights } = quoteFixture();
      await requests.quote(operation, 'first', CALLER, 'first-token');
      const refusal = new LedgerRejected(403, 'PERMISSION_DENIED', GRPC.PERMISSION_DENIED, `${who} rights revoked`);
      if (who === 'caller') callerReads.mockRejectedValueOnce(refusal);
      else rights.mockRejectedValueOnce(refusal);
      await expect(requests.quote(operation, 'second', CALLER, 'second-token')).rejects.toBe(refusal);
      expect(callerReads).toHaveBeenCalledTimes(who === 'caller' ? 2 : 1);
    },
  );

  it('prepares from complete pool and registry disclosures after a quote with no blobs', async () => {
    const { requests, interactive, disclosures, active, callerReads } = quoteFixture();
    const quote = await requests.quote(operation, 'quote', CALLER, 'quote-token');
    expect(disclosures).not.toHaveBeenCalled();
    active.mockClear();
    disclosures.mockImplementation((admin, contractId) =>
      Promise.resolve([
        { templateId: `${admin}:Token:Factory`, contractId, createdEventBlob: BLOB, synchronizerId: 'sync' },
      ]),
    );
    const prepare = vi.spyOn(interactive, 'prepare').mockResolvedValue({
      preparedTransaction: 'prepared',
      preparedTransactionHash: 'hash',
      hashingSchemeVersion: 3,
      partyId: 'trader',
      publicKeyFingerprint: 'fingerprint',
      expiresAt: quote.quoteExpiresAt,
    });
    await requests.prepare({ family: 'swap', terms: quote }, 'request', 'command', CALLER, 'prepare-token');
    expect(prepare).toHaveBeenCalledOnce();
    const call = prepare.mock.calls[0];
    if (!call) throw new Error('Missing preparation');
    expect(call.slice(0, 4)).toEqual(['command', 'trader', 'prepare-token', SIGNER.party]);
    expect(call[4]).toMatchObject({
      ExerciseCommand: {
        contractId: 'access',
        choiceArgument: { configCid: 'config-one', inputHoldingCids: ['trader-input'] },
      },
    });
    expect(call[5].map((event) => event.contractId)).toEqual([
      'issuer-allocation',
      'issuer-settlement',
      'one',
      'config-one',
    ]);
    expect(call[5].every((event) => event.createdEventBlob === BLOB && event.synchronizerId === 'sync')).toBe(true);
    expect(
      active.mock.calls.map(([, template, , options]) => [template.entity, options?.includeCreatedEventBlob]),
    ).toEqual([
      ['Pool', true],
      ['PoolConfig', true],
      ['PoolState', true],
      ['VenueDelegation', true],
      ['PoolAccess', false],
      ['KycAttestation', false],
    ]);
    expect(callerReads.mock.calls.map(([call]) => call.token)).toEqual(['quote-token', 'prepare-token']);
  });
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
    expect(active).toHaveBeenCalledTimes(4);
  });

  it('keeps instrument tuples distinct and sums only the trader basic account', async () => {
    const account = { owner: 'trader', provider: null, id: '' };
    const first = { admin: 'dvv:one', id: 'two' };
    const second = { admin: 'dvv', id: 'one:two' };
    const { requests, events } = positionsFixture([
      holding('available-first', account, first, '2.25'),
      holding('locked-first', account, first, '3.75', true),
      holding('available-second', account, second, '1.125'),
      holding('locked-second', account, second, '0.875', true),
      holding('different-admin', account, { admin: 'other', id: first.id }, '999'),
      holding('different-owner', { ...account, owner: 'someone-else' }, first, '999'),
      holding('different-provider', { ...account, provider: 'provider' }, first, '999', true),
    ]);
    for (const [poolId, instrument] of [
      ['one', first],
      ['two', second],
    ] as const) {
      const index = events.findIndex((event) => event.contractId === poolId);
      const original = events[index];
      if (!original) throw new Error('Missing fixture pool');
      events[index] = {
        ...original,
        createArgument: {
          ...record(original.createArgument, 'Fixture pool'),
          lpToken: token(instrument.admin, instrument.id),
        },
      };
    }
    const { items } = await requests.positions(CALLER, 'caller-token');
    expect(items).toMatchObject([
      {
        poolId: 'one',
        lpInstrument: first,
        availableLp: '2.25',
        allocatedLp: '3.75',
        totalLp: '6',
        share: '0.6',
        baseValue: '60',
        quoteValue: '120',
      },
      {
        poolId: 'two',
        lpInstrument: second,
        availableLp: '1.125',
        allocatedLp: '0.875',
        totalLp: '2',
        share: '0.2',
        baseValue: '20',
        quoteValue: '40',
      },
    ]);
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
