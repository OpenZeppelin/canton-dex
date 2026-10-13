import {
  proposalOf,
  sameProposalTerms,
  type LedgerPool,
  type PendingProposal,
  type PendingDecision,
  type PoolDecision,
  type Proposal,
  type ProposalTerms,
} from '../pools/model.js';
import {
  PoolDecisionObsolete,
  PoolRejected,
  type PoolAuthorityLedger,
  type PoolConfirmation,
  type PoolLedger,
} from '../pools/ports.js';
import { Conflict, Unavailable } from '../platform/errors.js';
import { sameNumeric } from '../platform/decimal.js';
import type { Instrument, RegisteredInstrument } from '../tokens/model.js';
import type { TokenSource } from '../tokens/registry-store.js';
import {
  encodePoolSettings,
  pool,
  poolConfig,
  poolFactory,
  poolProposal,
  poolState,
  venueDelegation,
  type PoolSettings,
  type Token,
} from './contracts.js';
import { record, string } from './decode.js';
import { definitelyRejected } from './http.js';
import {
  create,
  createdEvents,
  exercise,
  exercisedEvents,
  type CreatedEvent,
  type DisclosedContract,
  type Ledger,
  type Transaction,
} from './ledger.js';
import {
  DEX_PACKAGE_ID,
  isExactly,
  packageOf,
  Pool,
  PoolConfig,
  PoolFactory,
  PoolProposal,
  PoolState,
  VenueDelegation,
  VenueDelegationProposal,
  type DamlName,
} from './packages.js';
import { poolTerms } from './pools.js';
import { configurationGuard, venueConfigurations, venueContracts } from './operator-succession.js';
import { mergeDisclosures, type CantonTokenRegistry } from './token-registry.js';

const ACCEPT = 'PoolProposal_Accept';
const REJECT = 'PoolProposal_Reject';
const WITHDRAW = 'PoolProposal_Withdraw';
const DECISIONS = new Set([ACCEPT, REJECT, WITHDRAW]);
const CREATE_POOL = 'PoolFactory_CreatePool';
const ARCHIVE = 'Archive';
const LP_DECIMALS = 10;

/** The registry facts that pool commands encode, and the runtime LP instrument registration. */
export interface PoolRegistry {
  source(admin: string): Promise<TokenSource | undefined>;
  instruments(): Promise<readonly RegisteredInstrument[]>;
  registerInstrument(admin: string, id: string, symbol: string, decimals: number): Promise<void>;
}

/** Submits a pool command; only a definite participant rejection becomes PoolRejected. */
export async function submitPoolCommand(submission: () => Promise<Transaction>): Promise<Transaction> {
  try {
    return await submission();
  } catch (error) {
    if (definitelyRejected(error)) throw new PoolRejected(error);
    throw error;
  }
}

function sameList(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function sameSet(left: readonly string[], right: readonly string[]): boolean {
  const expected = new Set(right);
  return new Set(left).size === expected.size && left.every((value) => expected.has(value));
}

/** Requires exactly one created contract of the requested DEX template. */
function exact(events: readonly CreatedEvent[], template: DamlName): CreatedEvent {
  const found = events.filter((event) => isExactly(event.templateId, template));
  const [only] = found;
  if (found.length !== 1 || !only) throw new Error('Unexpected pool transaction templates');
  return only;
}

function proposalTermsOf(settings: PoolSettings): ProposalTerms {
  return {
    dvv: settings.dvv,
    baseInstrumentId: settings.baseToken.instrument,
    quoteInstrumentId: settings.quoteToken.instrument,
    feeBps: settings.feeBps,
  };
}

/** Builds a catalog pool from matching pool, configuration and state contracts. */
function ledgerPool(
  poolEvent: CreatedEvent,
  configEvent: CreatedEvent,
  stateEvent: CreatedEvent,
  name: string,
): LedgerPool {
  const config = poolConfig(configEvent.createArgument);
  const state = poolState(stateEvent.createArgument);
  if (config.poolCid !== poolEvent.contractId || state.poolCid !== poolEvent.contractId) {
    throw new Error('Pool component references differ');
  }
  return {
    poolId: poolEvent.contractId,
    name,
    settings: poolTerms(pool(poolEvent.createArgument), config, state),
    configId: configEvent.contractId,
    stateId: stateEvent.contractId,
    packageId: packageOf(poolEvent.templateId),
    createdAt: poolEvent.createdAt,
  };
}

function createPoolArgument(argument: unknown): string {
  return string(record(argument, CREATE_POOL).proposalCid, `${CREATE_POOL}.proposalCid`);
}

/**
 * Verifies the accepted approval, the factory call that used it and its consumption. The created
 * pool, configuration and state must match the approved settings and have DVV authority.
 */
export function acceptedPool(
  tx: Transaction,
  proposalId: string,
  settings: ProposalTerms,
  factoryId: string,
  name: string,
  operator: string,
): LedgerPool {
  const events = createdEvents(tx);
  const approvalEvent = exact(events, PoolProposal);
  const approval = poolProposal(approvalEvent.createArgument);
  if (
    !approval.accepted ||
    approval.settings.poolId !== proposalId ||
    approval.factoryCid !== factoryId ||
    approval.venueOperator !== operator ||
    !sameProposalTerms(proposalTermsOf(approval.settings), settings) ||
    !sameSet(approvalEvent.signatories, [operator, settings.dvv])
  ) {
    throw new Error('Approved pool proposal differs from submitted settings');
  }
  const poolEvent = exact(events, Pool);
  const configEvent = exact(events, PoolConfig);
  const stateEvent = exact(events, PoolState);
  for (const event of [poolEvent, configEvent, stateEvent]) {
    if (!sameList(event.signatories, [settings.dvv])) {
      throw new Error('Pool authority differs');
    }
  }
  if (poolConfig(configEvent.createArgument).venueOperator !== operator || !configEvent.observers.includes(operator)) {
    throw new Error('Pool operator differs from its approval');
  }
  const result = ledgerPool(poolEvent, configEvent, stateEvent, name);
  if (!sameProposalTerms(proposalOf(result.settings), settings)) throw new Error('Created pool settings differ');
  const exercised = exercisedEvents(tx);
  const factoryCall = exercised.some(
    (event) =>
      event.contractId === factoryId &&
      isExactly(event.templateId, PoolFactory) &&
      event.choice === CREATE_POOL &&
      !event.consuming &&
      sameSet(event.actingParties, [settings.dvv, operator]) &&
      createPoolArgument(event.choiceArgument) === approvalEvent.contractId,
  );
  if (!factoryCall) throw new Error('Matching factory call is missing');
  const approvalConsumed = exercised.some(
    (event) =>
      event.contractId === approvalEvent.contractId &&
      isExactly(event.templateId, PoolProposal) &&
      event.choice === ARCHIVE &&
      event.consuming &&
      sameSet(event.actingParties, [settings.dvv, operator]),
  );
  if (!approvalConsumed) throw new Error('Pool approval was not consumed');
  return result;
}

function confirmedDecision(tx: Transaction, proposal: Proposal, operator: string): PoolConfirmation | undefined {
  const event = exercisedEvents(tx).find(
    (event) =>
      event.contractId === proposal.proposalCid &&
      isExactly(event.templateId, PoolProposal) &&
      event.consuming &&
      DECISIONS.has(event.choice),
  );
  if (!event) return undefined;
  const actor = event.choice === WITHDRAW ? operator : proposal.settings.dvv;
  if (!sameList(event.actingParties, [actor])) throw new Error('Unexpected pool decision actor');
  const proposalCid = event.contractId;
  if (event.choice === ACCEPT) {
    const created = acceptedPool(
      tx,
      proposal.proposalId,
      proposal.settings,
      proposal.factoryId,
      proposal.name,
      operator,
    );
    return { proposalCid, status: 'CREATED', updateId: tx.updateId, pool: created };
  }
  return { proposalCid, status: event.choice === REJECT ? 'REJECTED' : 'WITHDRAWN', updateId: tx.updateId, pool: null };
}

/** Collects disclosures for the issuer factories validated during proposal acceptance. */
async function proposalDisclosures(terms: ProposalTerms, registry: CantonTokenRegistry): Promise<DisclosedContract[]> {
  const disclosures: DisclosedContract[] = [];
  for (const issuer of new Set([terms.baseInstrumentId.admin, terms.quoteInstrumentId.admin, terms.dvv])) {
    disclosures.push(...(await registry.inlineAllocation(issuer)).disclosures);
    disclosures.push(...(await registry.inlineSettlement(issuer)).disclosures);
  }
  return mergeDisclosures(disclosures);
}

/** Creates the pool's first DVV grant; an archived grant must not be restored here. */
export async function ensureDelegation(
  ledger: Ledger,
  poolId: string,
  dvv: string,
  operator: string,
  proposalId: string,
): Promise<void> {
  const offset = await ledger.ledgerEnd();
  const poolEvent = (await ledger.activeContracts(dvv, Pool, offset)).find(
    (event) => event.contractId === poolId && isExactly(event.templateId, Pool),
  );
  if (!poolEvent) throw new Error('Approved pool is not active');
  const value = pool(poolEvent.createArgument);
  const config = (await venueConfigurations(ledger, dvv, offset)).find((config) => config.poolId === poolId);
  if (value.dvv !== dvv || !config) {
    throw new Conflict('Pool authority differs from its approval');
  }
  const delegations = (await venueContracts(ledger, dvv, VenueDelegation, offset))
    .map((event) => venueDelegation(event.createArgument))
    .filter((delegation) => delegation.poolCid === poolId);
  if (
    delegations.length > 1 ||
    delegations.some((delegation) => delegation.dvv !== dvv || delegation.venueOperator !== config.value.venueOperator)
  ) {
    throw new Conflict('Approved pool has conflicting settlement delegations');
  }
  if (delegations.length === 0) {
    if (config.value.venueOperator !== operator) {
      throw new Conflict('Pool settlement authority belongs to another venue operator');
    }
    const authorityWasCreated = (await ledger.transactions(poolEvent.offset - 1n, dvv)).some(
      (tx) =>
        tx.offset <= offset &&
        createdEvents(tx).some((event) => {
          if (
            !(isExactly(event.templateId, VenueDelegation) || isExactly(event.templateId, VenueDelegationProposal)) ||
            event.signatories.length !== 1 ||
            event.signatories[0] !== dvv
          ) {
            return false;
          }
          const fields = record(event.createArgument, 'Pool delegation');
          return fields.dvv === dvv && fields.poolCid === poolId;
        }),
    );
    if (authorityWasCreated) throw new Conflict('Pool settlement authority was revoked; propose an operator successor');
    await ledger.submit(
      `pool-delegation-${proposalId}`,
      dvv,
      [],
      [configurationGuard(config), create(VenueDelegation, { dvv, venueOperator: operator, poolCid: poolId })],
    );
  }
}

function proposalOperator(event: CreatedEvent, stored: Proposal, party: string): string {
  if (!isExactly(event.templateId, PoolProposal)) throw new Error('Proposal package mismatch');
  const value = poolProposal(event.createArgument);
  if (
    value.accepted ||
    value.settings.poolId !== stored.proposalId ||
    value.settings.dvv !== party ||
    value.factoryCid !== stored.factoryId ||
    !sameProposalTerms(proposalTermsOf(value.settings), stored.settings) ||
    !sameList(event.signatories, [value.venueOperator]) ||
    !event.observers.includes(party)
  ) {
    throw new Error('Stored and ledger proposal differ');
  }
  return value.venueOperator;
}

/**
 * Submits the DVV's decision or reads an existing decision from history. Every acceptance checks
 * delegation. A missing first grant is created; a missing grant after revocation raises a Conflict
 * requiring an operator successor.
 */
async function decideProposal(
  ledger: Ledger,
  registry: CantonTokenRegistry,
  stored: Proposal,
  decision: PoolDecision,
  beginOffset: bigint,
): Promise<void> {
  const { proposalCid, factoryId, settings: expected, proposalId } = stored;
  const party = await ledger.primaryParty();
  if (expected.dvv !== party) throw new Error('Pool authority differs from the approver');
  const offset = await ledger.ledgerEnd();
  const active = (await ledger.activeContracts(party, PoolProposal, offset)).find(
    (event) => event.contractId === proposalCid,
  );
  let tx: Transaction;
  if (active) {
    const operator = proposalOperator(active, stored, party);
    if (decision.action === 'accept') {
      const factoryEvent = (await ledger.activeContracts(party, PoolFactory, offset)).find(
        (event) => event.contractId === factoryId,
      );
      if (!factoryEvent) throw new PoolDecisionObsolete();
      if (!isExactly(factoryEvent.templateId, PoolFactory)) throw new Error('Pool factory template differs');
      const factory = poolFactory(factoryEvent.createArgument);
      if (factory.dvv !== party || factory.venueOperator !== operator)
        throw new Error('Pool factory differs from its proposal');
    }
    const disclosures = decision.action === 'accept' ? await proposalDisclosures(expected, registry) : [];
    tx =
      decision.action === 'accept'
        ? await submitPoolCommand(() =>
            ledger.submit(
              `pool-accept-${proposalId}`,
              party,
              [],
              [exercise(PoolProposal, active.contractId, ACCEPT, { initialRatio: decision.initialRatio })],
              disclosures,
            ),
          )
        : await submitPoolCommand(() =>
            ledger.submit(
              `pool-reject-${proposalId}`,
              party,
              [],
              [exercise(PoolProposal, active.contractId, REJECT, {})],
            ),
          );
  } else {
    const decided = (await ledger.transactions(beginOffset, party)).find((candidate) =>
      exercisedEvents(candidate).some(
        (event) =>
          event.contractId === proposalCid &&
          isExactly(event.templateId, PoolProposal) &&
          DECISIONS.has(event.choice) &&
          event.consuming &&
          sameList(event.actingParties, [party]),
      ),
    );
    if (!decided) throw new Error('Proposal decision is not confirmed');
    if (
      !exercisedEvents(decided).some(
        (event) =>
          event.contractId === proposalCid && event.choice === (decision.action === 'accept' ? ACCEPT : REJECT),
      )
    ) {
      throw new Conflict('The proposal was already decided by another action');
    }
    tx = decided;
  }
  if (decision.action === 'accept') {
    const operator = poolProposal(exact(createdEvents(tx), PoolProposal).createArgument).venueOperator;
    const created = acceptedPool(tx, proposalId, expected, factoryId, stored.name, operator);
    if (!sameNumeric(created.settings.initialRatio, decision.initialRatio))
      throw new Conflict('The pool was accepted with another initial ratio');
    await ensureDelegation(ledger, created.poolId, party, operator, proposalId);
  }
}

/** Submits and confirms decisions as the configured DVV across operator changes. */
export class CantonPoolAuthority implements PoolAuthorityLedger {
  constructor(
    private readonly ledger: Ledger,
    private readonly registry: PoolRegistry,
    private readonly tokenRegistry: CantonTokenRegistry,
  ) {}

  async decide({ proposal, decision, beginOffset }: PendingDecision): Promise<void> {
    await decideProposal(this.ledger, this.tokenRegistry, proposal, decision, beginOffset);
  }

  async recover({ proposal, beginOffset }: PendingDecision): Promise<PoolConfirmation | undefined> {
    const party = await this.ledger.primaryParty();
    if (proposal.settings.dvv !== party) throw new Error('Pool authority differs from the approver');
    const history = await this.ledger.transactions(beginOffset, party);
    const proposed = history.flatMap(createdEvents).find((event) => event.contractId === proposal.proposalCid);
    if (!proposed) throw new Error('Proposal creation is not confirmed');
    const operator = proposalOperator(proposed, proposal, party);
    for (const tx of history) {
      const result = confirmedDecision(tx, proposal, operator);
      if (result) {
        if (result.pool) {
          const lp = result.pool.settings.lpTokenInstrumentId;
          await this.registry.registerInstrument(lp.admin, lp.id, `LP ${result.pool.name}`, LP_DECIMALS);
        }
        return result;
      }
    }
    return undefined;
  }
}

/** Manages the operator's pool factory and proposals, and registers created pools' LP instruments. */
export class CantonPoolLedger implements PoolLedger {
  readonly packageId = DEX_PACKAGE_ID;
  private catalogueSequence = 0;
  private publishedCatalogueSequence = 0;
  private catalogue:
    | {
        readonly offset: bigint;
        readonly operator: string;
        readonly dvv: string;
        readonly contracts: Promise<{
          readonly pools: readonly CreatedEvent[];
          readonly configs: readonly CreatedEvent[];
          readonly states: readonly CreatedEvent[];
        }>;
      }
    | undefined;

  constructor(
    private readonly ledger: Ledger,
    private readonly registry: PoolRegistry,
    private readonly tokenRegistry: CantonTokenRegistry,
  ) {}

  operator(): Promise<string> {
    return this.ledger.primaryParty();
  }

  offset(): Promise<bigint> {
    return this.ledger.ledgerEnd();
  }

  /** Returns the lowest contract ID among this operator's factories from the requested DVV. */
  async factory(dvv: string): Promise<string> {
    const operator = await this.operator();
    const [first] = (await this.ledger.activeContracts(operator, PoolFactory))
      .filter((event) => isExactly(event.templateId, PoolFactory))
      .filter((event) => {
        const factory = poolFactory(event.createArgument);
        return factory.dvv === dvv && factory.venueOperator === operator;
      })
      .map((event) => event.contractId)
      .sort();
    if (first === undefined) throw new Unavailable('No compatible pool factory is available');
    return first;
  }

  async propose(proposal: Proposal, commandId: string): Promise<PoolConfirmation> {
    const settings = await this.encode(proposal.settings, proposal.proposalId);
    const disclosures = await proposalDisclosures(proposal.settings, this.tokenRegistry);
    const operator = await this.operator();
    const tx = await submitPoolCommand(() =>
      this.ledger.submit(
        commandId,
        operator,
        [],
        [
          exercise(PoolFactory, proposal.factoryId, 'PoolFactory_ProposePool', {
            settings: encodePoolSettings(settings),
          }),
        ],
        disclosures,
      ),
    );
    const proposalCid = await this.proposed(tx, { proposal, commandId, beginOffset: 0n });
    if (proposalCid === undefined) throw new Error('Proposal not confirmed');
    return { proposalCid, status: 'PENDING', updateId: tx.updateId, pool: null };
  }

  async withdraw(proposal: Proposal, commandId: string): Promise<PoolConfirmation> {
    const { proposalCid } = proposal;
    if (proposalCid === null) throw new Error('A proposal without a contract cannot be withdrawn');
    const operator = await this.operator();
    const tx = await submitPoolCommand(() =>
      this.ledger.submit(commandId, operator, [], [exercise(PoolProposal, proposalCid, WITHDRAW, {})]),
    );
    const confirmed = await this.confirmation(tx, proposal);
    if (!confirmed) throw new Error('Withdrawal not confirmed');
    return confirmed;
  }

  /** Recovers proposal creation by command ID, then its decision, from ledger history. */
  async recover(pending: PendingProposal): Promise<PoolConfirmation[]> {
    const result: PoolConfirmation[] = [];
    let proposal = pending.proposal;
    for (const tx of await this.ledger.transactions(pending.beginOffset, await this.operator())) {
      if (proposal.proposalCid === null) {
        const proposalCid = await this.proposed(tx, pending);
        if (proposalCid !== undefined) {
          result.push({ proposalCid, status: 'PENDING', updateId: tx.updateId, pool: null });
          proposal = { ...proposal, status: 'PENDING', proposalCid, poolId: null, updateId: tx.updateId, error: null };
        }
      } else {
        const confirmed = await this.confirmation(tx, proposal);
        if (confirmed) {
          result.push(confirmed);
          break;
        }
      }
    }
    return result;
  }

  /** Reads this operator's current pools for the DVV at one ledger offset and registers their LP instruments. */
  async pools(names: ReadonlyMap<string, string>, dvv: string): Promise<LedgerPool[]> {
    const sequence = ++this.catalogueSequence;
    const operator = await this.operator();
    const offset = await this.ledger.ledgerEnd();
    const contracts = await this.catalogueContracts(operator, dvv, offset, sequence);
    const configs = new Map<string, { readonly event: CreatedEvent; readonly operator: string }[]>();
    for (const event of contracts.configs) {
      const value = poolConfig(event.createArgument);
      const entries = configs.get(value.poolCid) ?? [];
      entries.push({ event, operator: value.venueOperator });
      configs.set(value.poolCid, entries);
    }
    const states = new Map<string, CreatedEvent[]>();
    for (const event of contracts.states) {
      const poolId = poolState(event.createArgument).poolCid;
      const entries = states.get(poolId) ?? [];
      entries.push(event);
      states.set(poolId, entries);
    }
    const result: LedgerPool[] = [];
    for (const event of contracts.pools) {
      const value = pool(event.createArgument);
      if (value.dvv !== dvv) continue;
      const [config, ...otherConfigs] = configs.get(event.contractId) ?? [];
      const [state, ...otherStates] = states.get(event.contractId) ?? [];
      if (!config || !state || otherConfigs.length > 0 || otherStates.length > 0) {
        throw new Error('Pool does not have one current config and state');
      }
      if (config.operator !== operator) continue;
      const name =
        names.get(event.contractId) ?? `${value.baseToken.instrument.id} / ${value.quoteToken.instrument.id}`;
      result.push(ledgerPool(event, config.event, state, name));
    }
    if (result.length > 0) {
      const instruments = await this.registry.instruments();
      const registered = new Set(instruments.map(({ admin, id }) => JSON.stringify([admin, id])));
      for (const detail of result) {
        const { admin, id } = detail.settings.lpTokenInstrumentId;
        const key = JSON.stringify([admin, id]);
        if (registered.has(key)) continue;
        await this.registerLpInstrument(detail);
        registered.add(key);
      }
    }
    return result;
  }

  /** Ledger data is immutable at an offset; off-ledger read rights must still be checked before reuse. */
  private async catalogueContracts(operator: string, dvv: string, offset: bigint, sequence: number) {
    // Identity or ledger-end requests can complete after a later call selected its snapshot.
    if (sequence >= this.publishedCatalogueSequence) this.publishedCatalogueSequence = sequence;
    const previous = this.catalogue;
    if (previous?.offset === offset && previous.operator === operator && previous.dvv === dvv) {
      try {
        if (await this.ledger.canReadAs([dvv])) return await previous.contracts;
      } catch (error) {
        if (this.catalogue === previous && sequence === this.publishedCatalogueSequence) this.catalogue = undefined;
        throw error;
      }
      if (this.catalogue === previous && sequence === this.publishedCatalogueSequence) this.catalogue = undefined;
      // A delayed rights response must not publish an older offset over a newer snapshot.
      return this.readCatalogue(dvv, offset);
    }
    if (sequence < this.publishedCatalogueSequence) return this.readCatalogue(dvv, offset);
    const contracts = this.readCatalogue(dvv, offset);
    const snapshot = { operator, dvv, offset, contracts };
    this.catalogue = snapshot;
    try {
      return await contracts;
    } catch (error) {
      if (this.catalogue === snapshot) this.catalogue = undefined;
      throw error;
    }
  }

  private async readCatalogue(dvv: string, offset: bigint) {
    const current = async (template: DamlName) =>
      (await this.ledger.activeContracts(dvv, template, offset, { includeCreatedEventBlob: false })).filter((event) =>
        isExactly(event.templateId, template),
      );
    const [configs, states, pools] = await Promise.all([current(PoolConfig), current(PoolState), current(Pool)]);
    return { configs, states, pools };
  }

  private async registerLpInstrument(detail: LedgerPool): Promise<void> {
    const lp = detail.settings.lpTokenInstrumentId;
    await this.registry.registerInstrument(lp.admin, lp.id, `LP ${detail.name}`, LP_DECIMALS);
  }

  /** Encodes proposal settings with each issuer's configured factories. */
  private async encode(terms: ProposalTerms, proposalId: string): Promise<PoolSettings> {
    const lp = await this.registry.source(terms.dvv);
    if (!lp) throw new Error('LP issuer registry is unavailable');
    return {
      dvv: terms.dvv,
      poolId: proposalId,
      baseToken: await this.token(terms.baseInstrumentId),
      quoteToken: await this.token(terms.quoteInstrumentId),
      lpAllocationFactory: lp.allocationFactoryId,
      lpSettlementFactory: lp.settlementFactoryId,
      feeBps: terms.feeBps,
    };
  }

  private async token(instrument: Instrument): Promise<Token> {
    const source = await this.registry.source(instrument.admin);
    if (!source) throw new Error('Token registry is unavailable');
    const registered = (await this.registry.instruments()).find(
      (candidate) => candidate.admin === instrument.admin && candidate.id === instrument.id,
    );
    if (!registered) throw new Error('Instrument is not registered');
    return {
      instrument: { admin: instrument.admin, id: instrument.id },
      allocationFactory: source.allocationFactoryId,
      settlementFactory: source.settlementFactoryId,
      decimals: BigInt(registered.decimals),
    };
  }

  /** Finds the proposal created by this command and checks it against the stored settings. */
  private async proposed(tx: Transaction, pending: PendingProposal): Promise<string | undefined> {
    if (tx.commandId !== pending.commandId) return undefined;
    const events = createdEvents(tx).filter((event) => isExactly(event.templateId, PoolProposal));
    const [event] = events;
    if (events.length !== 1 || !event) return undefined;
    const value = poolProposal(event.createArgument);
    const expected = pending.proposal;
    const operator = await this.operator();
    if (
      value.accepted ||
      value.settings.poolId !== expected.proposalId ||
      value.factoryCid !== expected.factoryId ||
      value.venueOperator !== operator ||
      !sameProposalTerms(proposalTermsOf(value.settings), expected.settings) ||
      !sameList(event.signatories, [operator]) ||
      !event.observers.includes(value.settings.dvv)
    ) {
      throw new Error('Proposal confirmation differs from submitted settings');
    }
    return event.contractId;
  }

  private async confirmation(tx: Transaction, proposal: Proposal): Promise<PoolConfirmation | undefined> {
    const result = confirmedDecision(tx, proposal, await this.operator());
    if (result?.pool) await this.registerLpInstrument(result.pool);
    return result;
  }
}
