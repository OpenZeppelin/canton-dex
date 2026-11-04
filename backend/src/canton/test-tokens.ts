import { pairKey, type Terms } from '../pools/model.js';
import type { Instrument } from '../tokens/model.js';
import { basicAccount, poolTerms, selectInputs } from './pools.js';
import { divideFloor, numericText, numericUnits, sameNumeric } from '../platform/decimal.js';
import { ledgerTime } from '../platform/time.js';
import { completeTogether } from '../platform/parallel.js';
import { nameUuid } from '../platform/uuid.js';
import {
  account,
  encodePoolSettings,
  holdingView,
  pool,
  poolConfig,
  poolSettings,
  poolState,
  sameAccount,
  SETTLEMENT_BATCH_TAG,
  testTokenAmounts,
  venueDelegation,
  VENUE_SETTLE,
  type TestTokenAmount,
  type Token,
} from './contracts.js';
import { optionalString, record, string, strings } from './decode.js';
import {
  create,
  createAndExercise,
  created,
  createdEvents,
  EMPTY_EXTRA_ARGS,
  exercise,
  exercisedEvents,
  interfaceView,
  type Command,
  type CreatedEvent,
  type DisclosedContract,
  type Ledger,
} from './ledger.js';
import { configurationGuard, venueConfigurations, venueContracts } from './operator-succession.js';
import { ensureDelegation } from './pool-ledger.js';
import {
  AllocationInterface,
  DEX_PACKAGE_ID,
  FAUCET_PACKAGE_ID,
  HoldingInterface,
  isExactly,
  isPackageEvent,
  KycAttestation,
  packageOf,
  Pool,
  PoolAccess,
  PoolConfig,
  PoolFactory,
  PoolProposal,
  PoolState,
  TestTokenFaucet,
  TestTokenGrant,
  TestTokenReceipt,
  TOKEN_PACKAGE_ID,
  TokenHolding,
  TokenRules,
  VenueDelegation,
  VenueDelegationProposal,
  type DamlName,
} from './packages.js';

const CLAIM_AMOUNTS: readonly TestTokenAmount[] = [
  { instrumentId: 'USDC', amount: '10000' },
  { instrumentId: 'BTC', amount: '0.1' },
  { instrumentId: 'ETH', amount: '2' },
];
const DECIMALS: Readonly<Record<string, number>> = { USDC: 6, BTC: 8 };
const DEFAULT_DECIMALS = 10;
const LP_DECIMALS = 10;
const QUOTE = 'USDC';
const CLAIM_GRANT = 'TestTokenGrant_Claim';
const FEE_BPS = '30';
const RULES_MAX_TTL_MICROS = '3600000000';
const RULES_LOCK_GRACE_MICROS = '300000000';
const DEPOSIT_DEADLINE_SECONDS = 1_800;
/** Packages of the current contract generation; older versions are not reused. */
const CURRENT_PACKAGES = new Set([TOKEN_PACKAGE_ID, DEX_PACKAGE_ID, FAUCET_PACKAGE_ID]);

/** Stores fixture configuration and pool records with idempotent writes. */
export interface FixtureStore {
  savedConfiguration(): Promise<SavedConfiguration | undefined>;
  savedRegistry(admin: string): Promise<string | undefined>;
  saveConfiguration(
    configuration: SavedConfiguration & { readonly rulesBlob: string; readonly synchronizerId: string },
  ): Promise<void>;
  saveRegistry(admin: string, rules: DisclosedContract): Promise<void>;
  saveInstrument(admin: string, instrumentId: string, symbol: string, decimals: number): Promise<void>;
  saveTestInstrument(symbol: string, decimals: number, initialClaimAmount: string): Promise<void>;
  storePool(
    poolId: string,
    configId: string,
    stateId: string,
    packageId: string,
    name: string,
    terms: Terms,
  ): Promise<void>;
  savePoolPair(pair: string, poolId: string): Promise<void>;
  savePairClaim(pairKey: string, poolId: string): Promise<void>;
}

export interface SavedConfiguration {
  readonly issuerPartyId: string;
  readonly rulesId: string;
  readonly packageId: string;
  readonly faucetFactoryId: string;
}

/** Keeps fixture command IDs stable across retries. */
function command(action: string, key: string): string {
  return nameUuid(`canton-dex:${DEX_PACKAGE_ID}:${action}:${key}`);
}

function sameAmounts(left: readonly TestTokenAmount[], right: readonly TestTokenAmount[]): boolean {
  return (
    left.length === right.length &&
    left.every((item, index) => {
      const other = right[index];
      return other !== undefined && item.instrumentId === other.instrumentId && sameNumeric(item.amount, other.amount);
    })
  );
}

function single(events: readonly CreatedEvent[], label: string): CreatedEvent {
  const [only] = events;
  if (events.length !== 1 || !only) throw new Error(`Expected one ${label}, found ${String(events.length)}`);
  return only;
}

interface AllocationSummary {
  readonly settlementId: string;
  readonly admin: string;
  readonly settlementDeadline: string | undefined;
  readonly fundedInstruments: readonly string[];
}

function allocation(event: CreatedEvent): AllocationSummary {
  const view = record(interfaceView(event, AllocationInterface), 'AllocationView');
  const specification = record(view.allocation, 'AllocationView.allocation');
  const funding = specification.nextIterationFunding;
  return {
    settlementId: string(record(view.settlement, 'AllocationView.settlement').id, 'settlement.id'),
    admin: string(specification.admin, 'allocation.admin'),
    settlementDeadline: optionalString(specification.settlementDeadline, 'allocation.settlementDeadline'),
    fundedInstruments:
      funding === null || funding === undefined ? [] : Object.keys(record(funding, 'nextIterationFunding')),
  };
}

/**
 * Creates local test instruments, the issuer's faucet and registry, and the DVV's LP registry.
 * Optionally initializes BTC/USDC and ETH/USDC pools. Repeated runs reuse active fixture contracts
 * and preserve funded reserves. Changing the configured initial operator can replace the faucet;
 * pool operator handover keeps it.
 */
export class TestTokenFixture {
  private rules: DisclosedContract | undefined;
  private lpRules: DisclosedContract | undefined;

  private constructor(
    private readonly store: FixtureStore,
    private readonly issuerLedger: Ledger,
    private readonly authority: Ledger,
    private readonly operatorLedger: Ledger,
    private readonly issuer: string,
    private readonly dvv: string,
    private readonly operator: string,
  ) {}

  static async create(
    store: FixtureStore,
    issuerLedger: Ledger,
    authority: Ledger,
    operatorLedger: Ledger,
  ): Promise<TestTokenFixture> {
    const [issuer, dvv, operator] = await completeTogether([
      issuerLedger.primaryParty(),
      authority.primaryParty(),
      operatorLedger.primaryParty(),
    ]);
    return new TestTokenFixture(store, issuerLedger, authority, operatorLedger, issuer, dvv, operator);
  }

  async initialize(operators?: ReadonlyMap<string, Ledger>, poolsEnabled = true): Promise<void> {
    await completeTogether([this.prepareOperator(), this.lpRegistry()]);
    if (!poolsEnabled) return;
    await this.pool('BTC', 8, '5', '300000', operators);
    await this.pool('ETH', 10, '100', '300000', operators);
  }

  /** Activates an operator's development faucet and pool factory without funding pools. */
  async prepareOperator(): Promise<void> {
    await this.registry();
    await this.factory();
  }

  /** Prepares an operator's pool factory while preserving the venue's faucet identity. */
  async preparePoolOperator(): Promise<void> {
    await this.factory();
  }

  private get rulesDisclosure(): DisclosedContract {
    if (!this.rules) throw new Error('The test-token registry is not initialized');
    return this.rules;
  }

  private get lpRulesDisclosure(): DisclosedContract {
    if (!this.lpRules) throw new Error('The LP token registry is not initialized');
    return this.lpRules;
  }

  /** Active contracts of the current packages that satisfy the predicate. */
  private async find(
    ledger: Ledger,
    party: string,
    template: DamlName,
    predicate: (payload: unknown) => boolean,
  ): Promise<CreatedEvent[]> {
    return (await ledger.activeContracts(party, template)).filter(
      (event) => CURRENT_PACKAGES.has(packageOf(event.templateId)) && predicate(event.createArgument),
    );
  }

  private async disclosure(ledger: Ledger, event: CreatedEvent): Promise<DisclosedContract> {
    if (event.createdEventBlob === '') throw new Error('Fixture disclosure is missing');
    return {
      contractId: event.contractId,
      templateId: event.templateId,
      createdEventBlob: event.createdEventBlob,
      synchronizerId: await ledger.singleSynchronizer(),
    };
  }

  private async rulesOf(ledger: Ledger, admin: string): Promise<CreatedEvent[]> {
    return this.find(
      ledger,
      admin,
      TokenRules,
      (payload) => record(record(payload, 'TokenRules').config, 'RegistryConfig').admin === admin,
    );
  }

  private async createRules(ledger: Ledger, action: string, admin: string): Promise<CreatedEvent[]> {
    await ledger.submit(
      command(action, admin),
      admin,
      [],
      [
        create(TokenRules, {
          config: {
            admin,
            maxTTL: { microseconds: RULES_MAX_TTL_MICROS },
            lockGrace: { microseconds: RULES_LOCK_GRACE_MICROS },
          },
        }),
      ],
    );
    return this.rulesOf(ledger, admin);
  }

  private async registry(): Promise<void> {
    const saved = await this.store.savedConfiguration();
    const candidates = await this.rulesOf(this.issuerLedger, this.issuer);
    let rules: CreatedEvent;
    if (saved) {
      if (saved.issuerPartyId !== this.issuer || saved.packageId !== TOKEN_PACKAGE_ID) {
        throw new Error(
          'Test-token registry identity changed; recreate the local participant and application databases',
        );
      }
      const configured = candidates.find((event) => event.contractId === saved.rulesId);
      if (!configured) throw new Error('Configured test-token rules are inactive');
      rules = configured;
    } else if (candidates.length === 0) {
      rules = single(await this.createRules(this.issuerLedger, 'rules', this.issuer), 'test-token rules');
    } else {
      rules = single(candidates, 'test-token rules');
    }
    if (rules.createdEventBlob === '') throw new Error('Registry disclosure is missing');
    this.rules = await this.disclosure(this.issuerLedger, rules);
    const faucet = await this.faucet(saved, rules.contractId);
    await this.store.saveConfiguration({
      issuerPartyId: this.issuer,
      rulesId: rules.contractId,
      packageId: TOKEN_PACKAGE_ID,
      faucetFactoryId: faucet.contractId,
      rulesBlob: rules.createdEventBlob,
      synchronizerId: this.rulesDisclosure.synchronizerId,
    });
    await this.store.saveRegistry(this.issuer, this.rulesDisclosure);
    for (const token of CLAIM_AMOUNTS) {
      const decimals = DECIMALS[token.instrumentId] ?? DEFAULT_DECIMALS;
      await this.store.saveInstrument(this.issuer, token.instrumentId, token.instrumentId, decimals);
      await this.store.saveTestInstrument(token.instrumentId, decimals, token.amount);
    }
  }

  private async faucet(saved: SavedConfiguration | undefined, rulesId: string): Promise<CreatedEvent> {
    const faucets = (await this.issuerLedger.activeContracts(this.issuer, TestTokenFaucet)).filter((event) => {
      if (!isPackageEvent(event, TestTokenFaucet)) return false;
      const fields = record(event.createArgument, 'TestTokenFaucet');
      return (
        event.signatories.length === 1 &&
        event.signatories[0] === this.issuer &&
        fields.issuer === this.issuer &&
        fields.rulesCid === rulesId &&
        sameAmounts(testTokenAmounts(fields.amounts, 'TestTokenFaucet.amounts'), CLAIM_AMOUNTS)
      );
    });
    const current = faucets.filter(
      (event) => record(event.createArgument, 'TestTokenFaucet').operator === this.operator,
    );
    const configured = faucets.find((event) => event.contractId === saved?.faucetFactoryId);
    if (saved && !configured && current.length === 0) throw new Error('Configured test-token faucet is inactive');
    const faucet = current.length > 0 ? single(current, 'test-token faucet') : undefined;
    if (faucet && (!configured || configured.contractId === faucet.contractId)) return faucet;
    const commands: Command[] = [];
    if (!faucet) {
      commands.push(
        create(TestTokenFaucet, {
          issuer: this.issuer,
          operator: this.operator,
          rulesCid: rulesId,
          amounts: CLAIM_AMOUNTS,
        }),
      );
    }
    if (configured && configured.contractId !== faucet?.contractId) {
      commands.push(exercise(TestTokenFaucet, configured.contractId, 'Archive', {}));
    }
    const tx = await this.issuerLedger.submit(
      command('faucet', `${rulesId}:${this.operator}:${configured?.contractId ?? ''}`),
      this.issuer,
      [],
      commands,
    );
    return faucet ?? created(tx, TestTokenFaucet);
  }

  private async lpRegistry(): Promise<void> {
    const configured = await this.store.savedRegistry(this.dvv);
    let matches = await this.rulesOf(this.authority, this.dvv);
    if (configured) {
      matches = matches.filter((event) => event.contractId === configured);
      if (matches.length === 0) throw new Error('Configured LP token rules are inactive');
    } else if (matches.length === 0) matches = await this.createRules(this.authority, 'lp-rules', this.dvv);
    this.lpRules = await this.disclosure(this.authority, single(matches, 'LP token rules'));
    await this.store.saveRegistry(this.dvv, this.lpRulesDisclosure);
  }

  private token(id: string, decimals: number): Token {
    return {
      instrument: { admin: this.issuer, id },
      allocationFactory: this.rulesDisclosure.contractId,
      settlementFactory: this.rulesDisclosure.contractId,
      decimals: BigInt(decimals),
    };
  }

  private async poolsWithLpToken(fixtureId: string, strict: boolean): Promise<CreatedEvent[]> {
    return this.find(this.authority, this.dvv, Pool, (payload) => {
      const value = pool(payload);
      const sameLp = value.lpToken.instrument.id === `lp:${fixtureId}`;
      return strict ? sameLp && value.dvv === this.dvv : sameLp;
    });
  }

  private async pool(
    base: string,
    decimals: number,
    baseReserve: string,
    quoteReserve: string,
    operators?: ReadonlyMap<string, Ledger>,
  ): Promise<void> {
    const pair = `${base}/${QUOTE}`;
    const fixtureId = command('fixture-pool', pair);
    const matches = await this.poolsWithLpToken(fixtureId, true);
    const poolEvent =
      matches.length === 0
        ? await this.createPool(fixtureId, base, decimals, baseReserve, quoteReserve)
        : single(matches, `fixture pool ${pair}`);
    const poolId = poolEvent.contractId;
    const value = pool(poolEvent.createArgument);
    let configEvent = single(
      await this.find(this.authority, this.dvv, PoolConfig, (payload) => poolConfig(payload).poolCid === poolId),
      'pool configuration',
    );
    let stateEvent = await this.state(poolId);
    await this.storePool(poolEvent, configEvent, stateEvent, pair);
    await this.store.savePoolPair(pair, poolId);
    if (numericUnits(poolState(stateEvent.createArgument).lpTokenSupply) === 0n) {
      const currentOperator = poolConfig(configEvent.createArgument).venueOperator;
      if (currentOperator !== this.operator) {
        const ledger = operators?.get(currentOperator);
        if (!ledger) throw new Error('An unfunded fixture pool has no configured operator identity');
        const fixture = new TestTokenFixture(
          this.store,
          this.issuerLedger,
          this.authority,
          ledger,
          this.issuer,
          this.dvv,
          currentOperator,
        );
        fixture.rules = this.rules;
        fixture.lpRules = this.lpRules;
        await fixture.pool(base, decimals, baseReserve, quoteReserve);
        return;
      }
      const delegationId = await this.delegation(poolId);
      configEvent = single(
        await this.find(this.authority, this.dvv, PoolConfig, (payload) => poolConfig(payload).poolCid === poolId),
        'pool configuration',
      );
      await this.seed(poolEvent, configEvent, stateEvent, delegationId, baseReserve, quoteReserve);
      stateEvent = await this.state(poolId);
    }
    const terms = await this.storePool(poolEvent, configEvent, stateEvent, pair);
    await this.store.savePairClaim(pairKey(terms.baseInstrumentId, terms.quoteInstrumentId), poolId);
    await this.store.saveInstrument(this.dvv, value.lpToken.instrument.id, `LP-${base}-${QUOTE}`, LP_DECIMALS);
  }

  private async createPool(
    fixtureId: string,
    base: string,
    decimals: number,
    baseReserve: string,
    quoteReserve: string,
  ): Promise<CreatedEvent> {
    const factory = await this.factory();
    if (!factory) throw new Error('Pool creation is unavailable while operator authority is revoked');
    let proposals = await this.find(this.authority, this.dvv, PoolProposal, (payload) => {
      const fields = record(payload, 'PoolProposal');
      return fields.factoryCid === factory.contractId && poolSettings(fields.settings).poolId === fixtureId;
    });
    if (proposals.length === 0) {
      const settings = {
        dvv: this.dvv,
        poolId: fixtureId,
        baseToken: this.token(base, decimals),
        quoteToken: this.token(QUOTE, DECIMALS[QUOTE] ?? DEFAULT_DECIMALS),
        feeBps: FEE_BPS,
      };
      const proposed = await this.operatorLedger.submit(
        command('propose', fixtureId),
        this.operator,
        [],
        [
          exercise(PoolFactory, factory.contractId, 'PoolFactory_ProposePool', {
            settings: encodePoolSettings(settings),
          }),
        ],
      );
      proposals = [created(proposed, PoolProposal)];
    }
    const initialRatio = numericText(divideFloor(numericUnits(quoteReserve), numericUnits(baseReserve)));
    const accepted = await this.authority.submit(
      command('accept', fixtureId),
      this.dvv,
      [],
      [
        exercise(PoolProposal, single(proposals, 'fixture proposal').contractId, 'PoolProposal_Accept', {
          initialRatio,
          lpAllocationFactory: this.lpRulesDisclosure.contractId,
          lpSettlementFactory: this.lpRulesDisclosure.contractId,
        }),
      ],
      [this.rulesDisclosure, this.lpRulesDisclosure],
    );
    const createdPoolId = created(accepted, Pool).contractId;
    const poolEvent = single(await this.poolsWithLpToken(fixtureId, false), 'created fixture pool');
    if (poolEvent.contractId !== createdPoolId) throw new Error('Fixture pool identity differs');
    return poolEvent;
  }

  private async storePool(
    poolEvent: CreatedEvent,
    configEvent: CreatedEvent,
    stateEvent: CreatedEvent,
    pair: string,
  ): Promise<Terms> {
    const terms = poolTerms(
      pool(poolEvent.createArgument),
      poolConfig(configEvent.createArgument),
      poolState(stateEvent.createArgument),
    );
    await this.store.storePool(
      poolEvent.contractId,
      configEvent.contractId,
      stateEvent.contractId,
      packageOf(poolEvent.templateId),
      `${pair} test pool`,
      terms,
    );
    return terms;
  }

  private async seed(
    poolEvent: CreatedEvent,
    configEvent: CreatedEvent,
    stateEvent: CreatedEvent,
    delegationId: string,
    baseAmount: string,
    quoteAmount: string,
  ): Promise<void> {
    const poolId = poolEvent.contractId;
    const value = pool(poolEvent.createArgument);
    const config = poolConfig(configEvent.createArgument);
    const requestId = command('initial-liquidity', poolId);
    const deposits = async () =>
      (await this.issuerLedger.activeInterfaceContracts(this.issuer, AllocationInterface)).filter((event) =>
        allocation(event).settlementId.startsWith(`deposit:${requestId}:`),
      );
    let allocations = await deposits();
    let access: CreatedEvent;
    let deadline: string;
    if (allocations.length === 0) {
      [access] = await completeTogether([
        this.seedAccess(poolId),
        this.claim(`pool:${poolId}:base`, value.baseToken.instrument.id, baseAmount),
        this.claim(`pool:${poolId}:quote`, value.quoteToken.instrument.id, quoteAmount),
      ]);
      deadline = ledgerTime(Date.now() + DEPOSIT_DEADLINE_SECONDS * 1_000);
      // Both instruments are selected before this submission mutates any holdings.
      const holdings = await this.seedHoldings();
      await this.issuerLedger.submit(
        command('deposit', requestId),
        this.issuer,
        [],
        [
          exercise(PoolAccess, access.contractId, 'PoolAccess_RequestLiquidityDeposit', {
            configCid: configEvent.contractId,
            terms: this.seedTerms(requestId, baseAmount, quoteAmount, config.initialRatio, deadline),
            requestedAt: ledgerTime(Date.now() - 1_000),
            baseHoldingCids: selectInputs(holdings, this.issuer, value.baseToken.instrument, numericUnits(baseAmount)),
            quoteHoldingCids: selectInputs(
              holdings,
              this.issuer,
              value.quoteToken.instrument,
              numericUnits(quoteAmount),
            ),
            baseAllocationArgs: EMPTY_EXTRA_ARGS,
            quoteAllocationArgs: EMPTY_EXTRA_ARGS,
            lpAllocationArgs: EMPTY_EXTRA_ARGS,
          }),
        ],
        [
          this.rulesDisclosure,
          this.lpRulesDisclosure,
          await this.disclosure(this.authority, poolEvent),
          await this.disclosure(this.authority, configEvent),
        ],
      );
      allocations = await deposits();
    } else {
      access = await this.seedAccess(poolId);
      const first = allocations[0];
      const stored = first === undefined ? undefined : allocation(first).settlementDeadline;
      if (stored === undefined) throw new Error('Initial liquidity allocation has no deadline');
      deadline = stored;
    }
    if (allocations.length !== 3 || Date.now() >= Date.parse(deadline)) {
      throw new Error(`Initial liquidity requires three live allocations: ${poolId}`);
    }
    const request = {
      poolCid: poolId,
      trader: this.issuer,
      terms: this.seedTerms(requestId, baseAmount, quoteAmount, config.initialRatio, deadline),
      baseAllocation: this.seedAllocation(allocations, value.baseToken.instrument),
      quoteAllocation: this.seedAllocation(allocations, value.quoteToken.instrument),
      lpAllocation: single(
        allocations.filter((event) => allocation(event).admin === this.dvv),
        'LP receipt allocation',
      ).contractId,
    };
    await this.operatorLedger.submit(
      command('settle-initial-liquidity', requestId),
      this.operator,
      [this.dvv],
      [
        exercise(VenueDelegation, delegationId, VENUE_SETTLE, {
          configCid: configEvent.contractId,
          stateCid: stateEvent.contractId,
          accessCids: [access.contractId],
          batch: {
            tag: SETTLEMENT_BATCH_TAG.deposit,
            value: [
              {
                request,
                tokenArgs: {
                  baseAllocationArgs: EMPTY_EXTRA_ARGS,
                  quoteAllocationArgs: EMPTY_EXTRA_ARGS,
                  lpAllocationArgs: EMPTY_EXTRA_ARGS,
                  baseSettlementArgs: EMPTY_EXTRA_ARGS,
                  quoteSettlementArgs: EMPTY_EXTRA_ARGS,
                  lpSettlementArgs: EMPTY_EXTRA_ARGS,
                },
              },
            ],
          },
        }),
      ],
      [this.rulesDisclosure, this.lpRulesDisclosure],
    );
  }

  private seedTerms(requestId: string, base: string, quote: string, ratio: string, deadline: string) {
    return {
      requestId,
      mode: 'InitializeOnly',
      maxBaseAmount: base,
      maxQuoteAmount: quote,
      minLpOut: '0',
      minRatio: ratio,
      maxRatio: ratio,
      settlementDeadline: deadline,
    };
  }

  private seedAllocation(allocations: readonly CreatedEvent[], token: Instrument): string {
    return single(
      allocations.filter((event) => {
        const summary = allocation(event);
        return summary.admin === token.admin && summary.fundedInstruments.includes(token.id);
      }),
      `${token.id} funding allocation`,
    ).contractId;
  }

  private async seedAccess(poolId: string): Promise<CreatedEvent> {
    let attestations = await this.find(this.operatorLedger, this.operator, KycAttestation, (payload) => {
      const fields = record(payload, 'KycAttestation');
      const pools = strings(fields.pools, 'KycAttestation.pools');
      return (
        fields.venueOperator === this.operator &&
        fields.trader === this.issuer &&
        pools.length === 1 &&
        pools[0] === poolId
      );
    });
    if (attestations.length === 0) {
      const tx = await this.operatorLedger.submit(
        command('seed-kyc', poolId),
        this.operator,
        [],
        [create(KycAttestation, { venueOperator: this.operator, trader: this.issuer, pools: [poolId] })],
      );
      attestations = [created(tx, KycAttestation)];
    }
    const attestationId = single(attestations, 'initial LP attestation').contractId;
    const accesses = await this.find(this.operatorLedger, this.operator, PoolAccess, (payload) => {
      const fields = record(payload, 'PoolAccess');
      return (
        fields.venueOperator === this.operator &&
        fields.trader === this.issuer &&
        fields.poolCid === poolId &&
        fields.attestationCid === attestationId
      );
    });
    if (accesses.length > 0) return single(accesses, 'initial LP access');
    const tx = await this.operatorLedger.submit(
      command('seed-access', poolId),
      this.operator,
      [],
      [
        create(PoolAccess, {
          venueOperator: this.operator,
          trader: this.issuer,
          poolCid: poolId,
          attestationCid: attestationId,
        }),
      ],
    );
    return created(tx, PoolAccess);
  }

  private async seedHoldings(): Promise<CreatedEvent[]> {
    return (await this.issuerLedger.activeInterfaceContracts(this.issuer, HoldingInterface)).filter(
      (event) =>
        isExactly(event.templateId, TokenHolding) && !holdingView(interfaceView(event, HoldingInterface)).locked,
    );
  }

  private async factory(): Promise<CreatedEvent | undefined> {
    const offset = await this.authority.ledgerEnd();
    const factories = (await venueContracts(this.authority, this.dvv, PoolFactory, offset)).filter(
      (event) => record(event.createArgument, 'PoolFactory').venueOperator === this.operator,
    );
    const [first, ...others] = factories;
    if (first === undefined) {
      const retiredAt = await this.factoryRetirement(offset);
      const [configs, grants, proposals] = await Promise.all([
        venueConfigurations(this.authority, this.dvv, offset),
        venueContracts(this.authority, this.dvv, VenueDelegation, offset),
        venueContracts(this.authority, this.dvv, VenueDelegationProposal, offset),
      ]);
      const currentGrants = grants.map((event) => ({ event, value: venueDelegation(event.createArgument) }));
      const config = configs.find((candidate) => {
        const poolGrants = currentGrants.filter(
          (grant) => grant.value.dvv === this.dvv && grant.value.poolCid === candidate.poolId,
        );
        const grant = poolGrants[0];
        return (
          candidate.value.venueOperator === this.operator &&
          poolGrants.length === 1 &&
          grant?.value.venueOperator === this.operator &&
          (retiredAt === undefined || grant.event.offset > retiredAt) &&
          !proposals.some(
            (proposal) => record(proposal.createArgument, 'operator proposal').poolCid === candidate.poolId,
          )
        );
      });
      if ((configs.length > 0 || retiredAt !== undefined) && !config) {
        return undefined;
      }
      const tx = await this.authority.submit(
        command('factory', `${this.dvv}:${this.operator}:${config?.event.contractId ?? 'initial'}`),
        this.dvv,
        [],
        [
          ...(config ? [configurationGuard(config)] : []),
          create(PoolFactory, { dvv: this.dvv, venueOperator: this.operator }),
        ],
      );
      return created(tx, PoolFactory);
    }
    return others.reduce((lowest, event) => (event.contractId < lowest.contractId ? event : lowest), first);
  }

  /** A retired factory needs a later DVV delegation before creation authority can be restored. */
  private async factoryRetirement(offset: bigint): Promise<bigint | undefined> {
    const factories = new Set<string>();
    let retiredAt: bigint | undefined;
    for (const transaction of await this.authority.transactions(0n, this.dvv)) {
      if (transaction.offset > offset) continue;
      for (const event of createdEvents(transaction)) {
        if (!isExactly(event.templateId, PoolFactory)) continue;
        const value = record(event.createArgument, 'PoolFactory');
        if (
          value.dvv === this.dvv &&
          value.venueOperator === this.operator &&
          event.signatories.length === 1 &&
          event.signatories[0] === this.dvv
        )
          factories.add(event.contractId);
      }
      if (
        exercisedEvents(transaction).some(
          (event) => isExactly(event.templateId, PoolFactory) && event.consuming && factories.has(event.contractId),
        )
      )
        retiredAt = transaction.offset;
    }
    return retiredAt;
  }

  private async state(poolId: string): Promise<CreatedEvent> {
    return single(
      await this.find(this.authority, this.dvv, PoolState, (payload) => poolState(payload).poolCid === poolId),
      'pool state',
    );
  }

  /** One immutable funding intent is reused for creation and for grant/receipt evidence. */
  private async claim(grantId: string, instrumentId: string, amount: string): Promise<void> {
    const funding = {
      issuer: this.issuer,
      recipient: this.issuer,
      account: basicAccount(this.issuer),
      amounts: [{ instrumentId, amount }],
    };
    const matches = (payload: unknown, template: string): boolean => {
      const fields = record(payload, template);
      return (
        fields.issuer === funding.issuer &&
        fields.recipient === funding.recipient &&
        sameAccount(account(fields.account, `${template}.account`), funding.account) &&
        fields.rulesCid === this.rulesDisclosure.contractId &&
        sameAmounts(testTokenAmounts(fields.amounts, `${template}.amounts`), funding.amounts)
      );
    };
    const requireReceipt = (event: CreatedEvent): void => {
      if (
        record(event.createArgument, 'TestTokenReceipt').grantId !== grantId ||
        !matches(event.createArgument, 'TestTokenReceipt')
      ) {
        throw new Error('Pool funding receipt differs');
      }
    };
    const byGrant = (template: string) => (payload: unknown) => record(payload, template).grantId === grantId;
    const receipts = await this.find(this.issuerLedger, this.issuer, TestTokenReceipt, byGrant('TestTokenReceipt'));
    if (receipts.length > 0) {
      requireReceipt(single(receipts, 'funding receipt'));
      return;
    }
    const grants = await this.find(this.issuerLedger, this.issuer, TestTokenGrant, byGrant('TestTokenGrant'));
    let operation: Command;
    if (grants.length === 0) {
      operation = createAndExercise(
        TestTokenGrant,
        { ...funding, operator: this.operator, grantId, rulesCid: this.rulesDisclosure.contractId },
        CLAIM_GRANT,
        {},
      );
    } else {
      const grant = single(grants, 'pool funding grant');
      if (!matches(grant.createArgument, 'TestTokenGrant')) throw new Error('Pool funding grant differs');
      operation = exercise(TestTokenGrant, grant.contractId, CLAIM_GRANT, {});
    }
    const claimed = await this.issuerLedger.submit(
      command('claim', grantId),
      this.issuer,
      [],
      [operation],
      [this.rulesDisclosure],
    );
    requireReceipt(created(claimed, TestTokenReceipt));
  }

  private async delegation(poolId: string): Promise<string> {
    await ensureDelegation(this.authority, poolId, this.dvv, this.operator, poolId);
    const delegates = await this.find(this.authority, this.dvv, VenueDelegation, (payload) => {
      const fields = record(payload, 'VenueDelegation');
      return fields.poolCid === poolId && fields.dvv === this.dvv && fields.venueOperator === this.operator;
    });
    const delegationId = single(delegates, 'venue delegation').contractId;
    return delegationId;
  }
}
