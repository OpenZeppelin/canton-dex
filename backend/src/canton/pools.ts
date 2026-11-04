import type { PoolDetail, Terms } from '../pools/model.js';
import { divideHalfUp, NUMERIC_SCALE, numericUnits, plainText, trimmedText } from '../platform/decimal.js';
import { Conflict } from '../platform/errors.js';
import { clockNanos, instantText } from '../platform/time.js';
import type { Reserves } from '../settlements/model.js';
import { sameInstrument, type Instrument } from '../tokens/model.js';
import {
  access,
  attestation,
  holdingView,
  pool,
  poolConfig,
  poolState,
  sameAccount,
  venueDelegation,
  type DamlAccount,
  type PoolConfigContract,
  type PoolContract,
  type PoolStateContract,
  type VenueDelegationContract,
} from './contracts.js';
import { interfaceView, type CreatedEvent, type DisclosedContract, type Ledger } from './ledger.js';
import {
  DEX_PACKAGE_ID,
  HoldingInterface,
  KycAttestation,
  isExactly,
  packageOf,
  Pool,
  PoolAccess,
  PoolConfig,
  PoolState,
  VenueDelegation,
  type DamlName,
} from './packages.js';
import { mergeDisclosures, type CantonTokenRegistry } from './token-registry.js';

const POOL_UNAVAILABLE = 'POOL_UNAVAILABLE';
/** The Daml limit on the holdings one allocation may spend. */
const MAX_INPUT_HOLDINGS = 16;

/** An active access contract linked to the same trader's active KYC from this operator. */
export function currentPoolAccess(
  grants: readonly CreatedEvent[],
  attestations: readonly CreatedEvent[],
  trader: string,
  operator: string,
  poolId: string,
): CreatedEvent | undefined {
  return grants.find((event) => {
    if (!isExactly(event.templateId, PoolAccess)) return false;
    const grant = access(event.createArgument);
    return (
      grant.trader === trader &&
      grant.poolCid === poolId &&
      grant.venueOperator === operator &&
      attestations.some((event) => {
        if (!isExactly(event.templateId, KycAttestation) || event.contractId !== grant.attestationCid) return false;
        const kyc = attestation(event.createArgument);
        return kyc.trader === trader && kyc.venueOperator === operator && kyc.pools.includes(poolId);
      })
    );
  });
}

function validateComponents(value: PoolContract, config: PoolConfigContract, state: PoolStateContract): void {
  if (config.poolCid !== state.poolCid || value.dvv !== config.dvv || value.dvv !== state.dvv) {
    throw new Error('Pool components differ');
  }
}

/** The stored pool settings of a coherent pool, config and state. */
export function poolTerms(value: PoolContract, config: PoolConfigContract, state: PoolStateContract): Terms {
  validateComponents(value, config, state);
  const reserveAccount = (reserve: DamlAccount) => {
    if (reserve.owner === null) throw new Error('Pool reserve account has no owner');
    return { owner: reserve.owner, provider: reserve.provider, id: reserve.id };
  };
  return {
    dvv: value.dvv,
    baseInstrumentId: value.baseToken.instrument,
    quoteInstrumentId: value.quoteToken.instrument,
    baseAccount: reserveAccount(value.baseAccount),
    quoteAccount: reserveAccount(value.quoteAccount),
    lpTokenInstrumentId: value.lpToken.instrument,
    feeBps: config.feeBps,
    baseReserve: state.baseReserve,
    quoteReserve: state.quoteReserve,
    lpTokenSupply: state.lpTokenSupply,
    initialRatio: config.initialRatio,
  };
}

/** A coherent pool, configuration and state, with fresh catalog metadata. */
export interface PoolComponents {
  readonly poolId: string;
  readonly paused: boolean;
  readonly pausedAt: string | null;
  readonly name: string;
  readonly offset: bigint;
  readonly observedAt: string;
  readonly poolEvent: CreatedEvent;
  readonly pool: PoolContract;
  readonly configEvent: CreatedEvent;
  readonly config: PoolConfigContract;
  readonly stateEvent: CreatedEvent;
  readonly state: PoolStateContract;
}

/** A coherent ledger read of one pool, with its settlement health. */
export interface PoolSnapshot extends PoolComponents {
  readonly delegationEvent: CreatedEvent | null;
  readonly health: string;
  readonly reason: string | null;
}

/** The pool catalog and venue authority that a ledger read is checked against. */
export interface PoolCatalog {
  pool(id: string, packageId: string): Promise<PoolDetail>;
  dvv(): Promise<string>;
}

/** One informational operation's ledger reads, shared only at its fixed offset and identity. */
export interface PoolObservations {
  pool(poolId: string): Promise<PoolContract>;
  components(poolId: string): Promise<PoolComponents>;
  read(poolId: string): Promise<PoolSnapshot>;
}

type ContractRead = (party: string, template: DamlName) => Promise<CreatedEvent[]>;
type HoldingRead = (party: string) => Promise<CreatedEvent[]>;
interface PoolReadIdentity {
  readonly operator: string;
  readonly dvv: string;
}
interface PoolReads {
  readonly contracts: ContractRead;
  readonly holdings: HoldingRead;
  readonly indexes?: PoolIndexes;
}
interface PoolObservationCache extends PoolReadIdentity, PoolReads {
  readonly offset: bigint;
}
interface DecodedContract<T> {
  readonly event: CreatedEvent;
  readonly value: T;
}
interface PoolIndexes {
  pool(poolId: string): Promise<DecodedContract<PoolContract>>;
  configurations(poolId: string): Promise<readonly DecodedContract<PoolConfigContract>[]>;
  states(poolId: string): Promise<readonly DecodedContract<PoolStateContract>[]>;
  delegations(poolId: string): Promise<readonly DecodedContract<VenueDelegationContract>[]>;
}

function sharedRead<T>(entries: Map<string, Promise<T>>, key: string, read: () => Promise<T>): Promise<T> {
  let pending = entries.get(key);
  if (!pending) {
    pending = read().catch((error: unknown) => {
      if (entries.get(key) === pending) entries.delete(key);
      throw error;
    });
    entries.set(key, pending);
  }
  return pending;
}

/** The pool state's reserves, LP supply, spot price (quote per base, half up at scale 10) and invariant. */
export function poolReserves(
  stateId: string,
  state: Pick<PoolStateContract, 'baseReserve' | 'quoteReserve' | 'lpTokenSupply'>,
): Reserves {
  const base = numericUnits(state.baseReserve);
  const quote = numericUnits(state.quoteReserve);
  return {
    stateId,
    baseReserve: trimmedText(base),
    quoteReserve: trimmedText(quote),
    lpTokenSupply: trimmedText(numericUnits(state.lpTokenSupply)),
    spotPrice: base === 0n ? null : trimmedText(divideHalfUp(quote, base)),
    invariant: plainText(base * quote, 2 * NUMERIC_SCALE),
  };
}

/** Identifies the state, configuration and operator delegation used by a settlement snapshot. */
export function snapshotVersion(snapshot: PoolSnapshot): string {
  return `${snapshot.stateEvent.contractId}:${snapshot.configEvent.contractId}:${snapshot.delegationEvent?.contractId ?? ''}`;
}

/** Allows READY and EMPTY pool health so deposits can initialize an empty pool. */
export function requireLiquidityReady(snapshot: PoolSnapshot): void {
  if (snapshot.health !== 'READY' && snapshot.health !== 'EMPTY') {
    throw new Conflict(snapshot.reason ?? '', snapshot.health);
  }
}

export function requireReady(snapshot: PoolSnapshot): void {
  if (snapshot.health !== 'READY') throw new Conflict(snapshot.reason ?? '', snapshot.health);
}

/** The trader's own account: no provider and no account id. */
export function basicAccount(party: string): DamlAccount {
  return { owner: party, provider: null, id: '' };
}

/**
 * Selects holdings that cover `amount`, prioritizing unlocked holdings and then larger amounts.
 * Contract IDs break ties. The token factory enforces lock policy.
 */
export function selectInputs(
  candidates: readonly CreatedEvent[],
  trader: string,
  instrument: Instrument,
  amount: bigint,
): string[] {
  const owner = basicAccount(trader);
  const available = candidates
    .map((event) => ({ id: event.contractId, holding: holdingView(interfaceView(event, HoldingInterface)) }))
    .filter(({ holding }) => sameInstrument(holding.instrumentId, instrument) && sameAccount(holding.account, owner))
    .map(({ id, holding }) => ({ id, amount: numericUnits(holding.amount), locked: holding.locked }))
    .sort(
      (left, right) =>
        Number(left.locked) - Number(right.locked) ||
        (right.amount > left.amount ? 1 : right.amount < left.amount ? -1 : 0) ||
        (left.id < right.id ? -1 : left.id > right.id ? 1 : 0),
    );
  let total = 0n;
  const selected: string[] = [];
  for (const input of available) {
    total += input.amount;
    selected.push(input.id);
    if (selected.length > MAX_INPUT_HOLDINGS) {
      throw new Conflict(
        'This input needs more than sixteen holdings; consolidate the wallet holdings first',
        'TOO_MANY_HOLDINGS',
      );
    }
    if (total >= amount) return selected;
  }
  throw new Conflict('Available token balance is too small', 'INSUFFICIENT_BALANCE');
}

function disclosure(event: CreatedEvent, synchronizerId: string): DisclosedContract {
  return {
    templateId: event.templateId,
    contractId: event.contractId,
    createdEventBlob: event.createdEventBlob,
    synchronizerId,
  };
}

function single<T>(events: readonly T[], name: string): T {
  const [only] = events;
  if (events.length !== 1 || only === undefined)
    throw new Conflict(`${name} is missing or ambiguous`, POOL_UNAVAILABLE);
  return only;
}

/** The pool's holdings match its reserve: the exact contracts, account, instrument and total. */
function backed(
  holdings: readonly CreatedEvent[],
  ids: readonly string[],
  owner: DamlAccount,
  instrument: Instrument,
  reserve: string,
): boolean {
  const expected = new Set(ids);
  if (expected.size !== ids.length) return false;
  let total = 0n;
  let count = 0;
  for (const event of holdings) {
    if (!expected.has(event.contractId)) continue;
    const holding = holdingView(interfaceView(event, HoldingInterface));
    if (
      !sameAccount(holding.account, owner) ||
      holding.instrumentId.admin !== instrument.admin ||
      holding.instrumentId.id !== instrument.id
    ) {
      return false;
    }
    total += numericUnits(holding.amount);
    count += 1;
  }
  return count === ids.length && total === numericUnits(reserve);
}

/**
 * Reads pool components and DVV reserve holdings at one ledger offset through the operator's
 * read-only access to the DVV party.
 */
export class CantonPools {
  private observation: PoolObservationCache | undefined;
  private observationSequence = 0;
  private publishedObservationSequence = 0;

  constructor(
    private readonly ledger: Ledger,
    private readonly catalog: PoolCatalog,
    private readonly registry: CantonTokenRegistry,
  ) {}

  dvv(): Promise<string> {
    return this.catalog.dvv();
  }

  /** Reads pool components and delegation at one offset, then adds catalog metadata and health. */
  async read(poolId: string, offset?: bigint): Promise<PoolSnapshot> {
    const at = offset ?? (await this.ledger.ledgerEnd());
    return this.readAt(
      poolId,
      at,
      (party, template) => this.contracts(party, template, at),
      (party) => this.holdings(party, at),
    );
  }

  /** Reads current pool health and reserves without disclosure payloads. */
  async observe(poolId: string): Promise<PoolSnapshot> {
    const sequence = ++this.observationSequence;
    return this.readObserved(poolId, await this.ledger.ledgerEnd(), sequence);
  }

  /**
   * Shares lean ACS collections only at the latest observed offset and service identity. Every
   * operation rechecks service read rights before reuse; catalog and registry data stay fresh.
   * Caller holdings and the complete disclosures needed for preparation never use this cache.
   */
  observeAt(offset: bigint): PoolObservations {
    return {
      pool: async (poolId) => {
        const sequence = ++this.observationSequence;
        const identity = await this.readIdentity();
        const { contracts, indexes } = await this.observationReads(offset, identity, sequence);
        if (indexes) return (await indexes.pool(poolId)).value;
        return this.poolValue(await this.findPool(poolId, identity.dvv, contracts), identity.dvv);
      },
      components: async (poolId) => {
        const sequence = ++this.observationSequence;
        const identity = await this.readIdentity();
        const { contracts, indexes } = await this.observationReads(offset, identity, sequence);
        return this.componentsAt(poolId, offset, identity.dvv, contracts, indexes);
      },
      read: (poolId) => this.readObserved(poolId, offset, ++this.observationSequence),
    };
  }

  private async readObserved(poolId: string, offset: bigint, sequence: number): Promise<PoolSnapshot> {
    const identity = await this.readIdentity();
    const { contracts, holdings, indexes } = await this.observationReads(offset, identity, sequence);
    return this.readAt(poolId, offset, contracts, holdings, identity, indexes);
  }

  private async readIdentity(): Promise<PoolReadIdentity> {
    return { operator: await this.ledger.primaryParty(), dvv: await this.catalog.dvv() };
  }

  private async observationReads(offset: bigint, identity: PoolReadIdentity, sequence: number): Promise<PoolReads> {
    const cached = this.observation;
    if (cached?.offset === offset && cached.operator === identity.operator && cached.dvv === identity.dvv) {
      this.publishedObservationSequence = Math.max(this.publishedObservationSequence, sequence);
      try {
        if (await this.ledger.canReadAs([identity.operator, identity.dvv])) return cached;
      } catch (error) {
        if (this.observation === cached) this.observation = undefined;
        throw error;
      }
      if (this.observation === cached) this.observation = undefined;
      // Let the participant authorize the original read, including its original error response.
      return {
        contracts: (party, template) => this.contracts(party, template, offset, false),
        holdings: (party) => this.holdings(party, offset),
      };
    }
    const templates = new Map<string, Promise<CreatedEvent[]>>();
    const holdings = new Map<string, Promise<CreatedEvent[]>>();
    const contracts: ContractRead = (party, template) => {
      const key = JSON.stringify([party, template.packageName, template.packageId, template.module, template.entity]);
      return sharedRead(templates, key, () => this.contracts(party, template, offset, false));
    };
    const snapshot = {
      ...identity,
      offset,
      contracts,
      holdings: (party: string) => sharedRead(holdings, party, () => this.holdings(party, offset)),
      indexes: this.observationIndexes(contracts, identity),
    };
    // An old offset or identity request may finish after a newer observation selected its snapshot.
    if (sequence >= this.publishedObservationSequence) {
      this.observation = snapshot;
      this.publishedObservationSequence = sequence;
    }
    return snapshot;
  }

  /** Selection and decoding are immutable too; retain duplicate candidates and retry failed indexes. */
  private observationIndexes(contracts: ContractRead, identity: PoolReadIdentity): PoolIndexes {
    const index = <T>(
      party: string,
      template: DamlName,
      entry: (event: CreatedEvent) => { readonly poolId: string; readonly value: T },
    ): ((poolId: string) => Promise<readonly T[]>) => {
      let pending: Promise<ReadonlyMap<string, readonly T[]>> | undefined;
      return async (poolId) => {
        if (!pending) {
          const read = contracts(party, template).then((events) => {
            const groups = new Map<string, T[]>();
            for (const event of events) {
              const { poolId, value } = entry(event);
              const group = groups.get(poolId);
              if (group) group.push(value);
              else groups.set(poolId, [value]);
            }
            return groups;
          });
          pending = read.catch((error: unknown) => {
            pending = undefined;
            throw error;
          });
        }
        return (await pending).get(poolId) ?? [];
      };
    };
    const pools = index(identity.dvv, Pool, (event) => ({ poolId: event.contractId, value: event }));
    const poolValues = new Map<string, Promise<DecodedContract<PoolContract>>>();
    return {
      // Decode only requested pools: an unrelated malformed pool did not block this read before indexing.
      pool: (poolId) =>
        sharedRead(poolValues, poolId, async () => {
          const event = single(await pools(poolId), 'Pool');
          return { event, value: this.poolValue(event, identity.dvv) };
        }),
      configurations: index(identity.dvv, PoolConfig, (event) => {
        const value = poolConfig(event.createArgument);
        return { poolId: value.poolCid, value: { event, value } };
      }),
      states: index(identity.dvv, PoolState, (event) => {
        const value = poolState(event.createArgument);
        return { poolId: value.poolCid, value: { event, value } };
      }),
      delegations: index(identity.operator, VenueDelegation, (event) => {
        const value = venueDelegation(event.createArgument);
        return { poolId: value.poolCid, value: { event, value } };
      }),
    };
  }

  private async componentsAt(
    poolId: string,
    at: bigint,
    dvv: string,
    contracts: ContractRead,
    indexes?: PoolIndexes,
  ): Promise<PoolComponents> {
    const entry = await this.catalog.pool(poolId, DEX_PACKAGE_ID);
    let poolEvent: CreatedEvent;
    let value: PoolContract;
    if (indexes) ({ event: poolEvent, value } = await indexes.pool(poolId));
    else {
      poolEvent = await this.findPool(poolId, dvv, contracts);
      value = this.poolValue(poolEvent, dvv);
    }
    let configurations: readonly DecodedContract<PoolConfigContract>[];
    if (indexes) configurations = (await indexes.configurations(poolId)).filter(({ value }) => value.dvv === dvv);
    else {
      const selected: DecodedContract<PoolConfigContract>[] = [];
      for (const event of await contracts(dvv, PoolConfig)) {
        const value = poolConfig(event.createArgument);
        if (value.poolCid === poolId && value.dvv === dvv) selected.push({ event, value });
      }
      configurations = selected;
    }
    const configuration = single(configurations, 'Pool configuration');
    let states: readonly DecodedContract<PoolStateContract>[];
    if (indexes) states = await indexes.states(poolId);
    else {
      const selected: DecodedContract<PoolStateContract>[] = [];
      for (const event of await contracts(dvv, PoolState)) {
        const value = poolState(event.createArgument);
        if (value.poolCid === poolId) selected.push({ event, value });
      }
      states = selected;
    }
    const currentState = single(states, 'Pool state');
    const { event: configEvent, value: config } = configuration;
    const { event: stateEvent, value: state } = currentState;
    validateComponents(value, config, state);
    return {
      poolId,
      name: entry.name,
      paused: entry.paused,
      pausedAt: entry.pausedAt,
      offset: at,
      observedAt: instantText(clockNanos()),
      poolEvent,
      pool: value,
      configEvent,
      config,
      stateEvent,
      state,
    };
  }

  private async readAt(
    poolId: string,
    at: bigint,
    contracts: ContractRead,
    holdings: HoldingRead,
    identity?: PoolReadIdentity,
    indexes?: PoolIndexes,
  ): Promise<PoolSnapshot> {
    const { operator, dvv } = identity ?? (await this.readIdentity());
    const components = await this.componentsAt(poolId, at, dvv, contracts, indexes);
    const { pool: value, config, state } = components;
    const delegatedHere = (delegation: VenueDelegationContract) =>
      delegation.poolCid === poolId &&
      delegation.dvv === value.dvv &&
      delegation.venueOperator === operator &&
      config.venueOperator === operator;
    let delegations: readonly DecodedContract<VenueDelegationContract>[];
    if (indexes) delegations = (await indexes.delegations(poolId)).filter(({ value }) => delegatedHere(value));
    else {
      const selected: DecodedContract<VenueDelegationContract>[] = [];
      for (const event of await contracts(operator, VenueDelegation)) {
        const value = venueDelegation(event.createArgument);
        if (delegatedHere(value)) selected.push({ event, value });
      }
      delegations = selected;
    }
    if (delegations.length > 1) throw new Error('Multiple settlement delegations for pool');
    const { health, reason } = await this.health(value, state, delegations.length > 0, await holdings(value.dvv));
    return {
      ...components,
      delegationEvent: delegations[0]?.event ?? null,
      health,
      reason,
    };
  }

  private async findPool(poolId: string, dvv: string, contracts: ContractRead): Promise<CreatedEvent> {
    return single(
      (await contracts(dvv, Pool)).filter((event) => event.contractId === poolId),
      'Pool',
    );
  }

  private poolValue(event: CreatedEvent, dvv: string): PoolContract {
    const value = pool(event.createArgument);
    if (value.dvv !== dvv) throw new Error('Pool authority differs from the configured venue');
    return value;
  }

  private holdings(party: string, offset: bigint): Promise<CreatedEvent[]> {
    return this.ledger.activeInterfaceContracts(party, HoldingInterface, offset, { includeCreatedEventBlob: false });
  }

  /**
   * EMPTY or READY by LP supply, unless the reserve holdings, the delegation or a token factory is
   * missing or changed.
   */
  private async health(
    value: PoolContract,
    state: PoolStateContract,
    delegated: boolean,
    holdings: readonly CreatedEvent[],
  ): Promise<{ readonly health: string; readonly reason: string | null }> {
    const isBacked =
      backed(holdings, state.baseHoldingCids, value.baseAccount, value.baseToken.instrument, state.baseReserve) &&
      backed(holdings, state.quoteHoldingCids, value.quoteAccount, value.quoteToken.instrument, state.quoteReserve);
    if (!isBacked) return { health: 'BACKING_MISMATCH', reason: 'Pool holdings do not match reserves' };
    if (!delegated) return { health: 'DELEGATION_MISSING', reason: 'Settlement authority is unavailable' };
    try {
      await this.registry.checkApproved([value.baseToken, value.quoteToken]);
      await this.registry.checkRegistered(value.lpToken);
    } catch (error) {
      if (!(error instanceof Conflict) || error.code === undefined) throw error;
      return { health: error.code, reason: error.message };
    }
    return { health: numericUnits(state.lpTokenSupply) === 0n ? 'EMPTY' : 'READY', reason: null };
  }

  /** The pool contract at an offset. */
  async poolEvent(poolId: string, offset: bigint): Promise<CreatedEvent> {
    const dvv = await this.catalog.dvv();
    return single(
      (await this.contracts(dvv, Pool, offset)).filter((event) => event.contractId === poolId),
      'Pool',
    );
  }

  /** The current configuration, including the pool's current operator. */
  async configurationEvent(poolId: string, offset: bigint): Promise<CreatedEvent> {
    const dvv = await this.catalog.dvv();
    return single(
      (await this.contracts(dvv, PoolConfig, offset)).filter((event) => {
        const config = poolConfig(event.createArgument);
        return config.poolCid === poolId && config.dvv === dvv;
      }),
      'Pool configuration',
    );
  }

  /** The trader's active access and KYC, issued by the pool's current operator. */
  async access(trader: string, configEvent: CreatedEvent, offset: bigint): Promise<CreatedEvent> {
    const { venueOperator: operator, poolCid } = poolConfig(configEvent.createArgument);
    const candidates = await this.contracts(operator, PoolAccess, offset, false);
    const attestations = await this.contracts(operator, KycAttestation, offset, false);
    const valid = currentPoolAccess(candidates, attestations, trader, operator, poolCid);
    if (!valid) throw new Conflict('Current KYC and access to this pool are required', 'POOL_ACCESS_REQUIRED');
    return valid;
  }

  /** The trader's input holdings, read with the trader's own token. */
  async inputs(
    trader: string,
    instrument: Instrument,
    amount: bigint,
    offset: bigint,
    accessToken: string,
  ): Promise<string[]> {
    const candidates = await this.ledger
      .forCaller(accessToken)
      .activeInterfaceContracts(trader, HoldingInterface, offset, { includeCreatedEventBlob: false });
    return selectInputs(candidates, trader, instrument, amount);
  }

  /**
   * Adds the pool and current configuration to the token disclosures so request and recovery
   * choices can check the trader's access against the current operator.
   */
  async requestDisclosures(
    poolEvent: CreatedEvent,
    configEvent: CreatedEvent,
    tokenDisclosures: readonly DisclosedContract[],
  ): Promise<DisclosedContract[]> {
    const synchronizer = await this.ledger.singleSynchronizer();
    return mergeDisclosures([
      ...tokenDisclosures,
      disclosure(poolEvent, synchronizer),
      disclosure(configEvent, synchronizer),
    ]);
  }

  /** Pool components and reserve holdings are read as DVV and disclosed to the current operator. */
  async settlementDisclosures(
    snapshot: PoolSnapshot,
    tokenDisclosures: readonly DisclosedContract[],
  ): Promise<DisclosedContract[]> {
    const synchronizer = await this.ledger.singleSynchronizer();
    const reserves = new Set([...snapshot.state.baseHoldingCids, ...snapshot.state.quoteHoldingCids]);
    const holdings = await this.ledger.activeInterfaceContracts(snapshot.pool.dvv, HoldingInterface, snapshot.offset);
    return mergeDisclosures([
      ...tokenDisclosures,
      ...[snapshot.poolEvent, snapshot.configEvent, snapshot.stateEvent].map((event) =>
        disclosure(event, synchronizer),
      ),
      ...holdings.filter((event) => reserves.has(event.contractId)).map((event) => disclosure(event, synchronizer)),
    ]);
  }

  /** Active contracts of the current DEX package. */
  private async contracts(
    party: string,
    template: DamlName,
    offset: bigint,
    includeCreatedEventBlob = true,
  ): Promise<CreatedEvent[]> {
    return (await this.ledger.activeContracts(party, template, offset, { includeCreatedEventBlob })).filter(
      (event) => packageOf(event.templateId) === DEX_PACKAGE_ID,
    );
  }
}
