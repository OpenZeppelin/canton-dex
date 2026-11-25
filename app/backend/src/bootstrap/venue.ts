import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { sql } from 'kysely';
import { array, create, exercise, object, text, type Command, type Contract, type JsonObject, type Ledger, type Template } from '../canton/ledger.js';
import type { Packages } from '../canton/packages.js';
import type { Db } from '../platform/database.js';

const EXTRA_ARGS = { context: { values: {} }, meta: { values: {} } };
const ASSET_ARGS = { allocation: EXTRA_ARGS, settlement: EXTRA_ARGS };
const RESERVE_AMOUNT = '1000.0000000000';
const SEED_DURATION_MS = 15 * 60_000;

/** Saved funding deadline and ledger offset shared by retries for one pool. */
export interface BootstrapIntent {
  readonly deadline: string;
  readonly beginOffset: number;
}

/**
 * Creates or loads the pool's bootstrap intent. `initialOffset` is saved only on
 * the first call; later calls keep it and renew the funding deadline only after
 * it expires. Throws if the saved offset is not a safe non-negative integer.
 */
export async function loadBootstrapIntent(db: Db, poolId: string, initialOffset: number): Promise<BootstrapIntent> {
  const deadline = new Date(Date.now() + SEED_DURATION_MS).toISOString();
  const { rows } = await sql<{ deadline: string; beginOffset: string }>`
    INSERT INTO venue_bootstrap (pool_id, settlement_deadline, begin_offset)
    VALUES (${poolId}, ${deadline}, ${String(initialOffset)})
    ON CONFLICT (pool_id) DO UPDATE SET settlement_deadline = CASE
      WHEN venue_bootstrap.settlement_deadline <= now()
      THEN EXCLUDED.settlement_deadline ELSE venue_bootstrap.settlement_deadline END
    RETURNING settlement_deadline AS deadline, begin_offset AS "beginOffset"`.execute(db);
  const saved = rows[0];
  if (!saved) throw new Error('The bootstrap intent was not persisted');
  const beginOffset = Number(saved.beginOffset);
  if (!Number.isSafeInteger(beginOffset) || beginOffset < 0) throw new Error('Invalid bootstrap deduplication offset');
  return { deadline: new Date(saved.deadline).toISOString(), beginOffset };
}

/** Returns the only match, or undefined for none. Throws when the choice is ambiguous. */
function one(contracts: readonly Contract[], label: string): Contract | undefined {
  if (contracts.length > 1) throw new Error(`Found more than one ${label}; inspect the venue before starting`);
  return contracts[0];
}

function expired(timestamp: unknown): boolean {
  return Date.parse(text(timestamp)) <= Date.now();
}

function hasRight(rights: readonly unknown[], right: unknown): boolean {
  return rights.some((held) => isDeepStrictEqual(held, right));
}

async function userRights(ledger: Ledger, userId: string): Promise<unknown[]> {
  return array(object(await ledger.provider.request({
    method: 'ledgerApi', params: {
      requestMethod: 'get', resource: '/v2/users/{user-id}/rights', path: { 'user-id': userId },
    },
  })).rights);
}

/**
 * Reuses or allocates the hinted party on this participant, without granting
 * user rights. Requires permission to read and allocate parties. Rejects a
 * returned party hosted elsewhere; retry after an allocation error to recover
 * a creation whose response was lost.
 */
export async function ensureParty(ledger: Ledger, hint: string): Promise<string> {
  // An empty userId keeps SDK allocation from granting permanent CanActAs rights.
  const party = await (await ledger.sdk()).party.internal.allocate({ partyHint: hint, userId: '' });
  const response = object(await ledger.provider.request({
    method: 'ledgerApi', params: {
      requestMethod: 'get', resource: '/v2/parties/{party}', path: { party },
      query: { 'identity-provider-id': '', parties: [party] },
    },
  }));
  const details = array(response.partyDetails).map(object).find((entry) => entry.party === party);
  if (!party.startsWith(`${hint}::`) || details?.isLocal !== true) {
    throw new Error('The bootstrap party is not local to this participant');
  }
  return party;
}

/** Builds the CanActAs payload used by Ledger API grant and revoke calls. */
export function actAs(party: string): JsonObject {
  return { kind: { CanActAs: { value: { party } } } };
}

/**
 * Lets the API sign as the operator and read DVV-signed grants. Existing
 * installations may also have an explicit read right for the operator.
 */
export async function ensureOperatorUser(ledger: Ledger, userId: string, party: string, dvv: string): Promise<void> {
  const sdk = await ledger.sdk();
  const readAs = (reader: string) => ({ kind: { CanReadAs: { value: { party: reader } } } });
  const rights = [readAs(dvv), actAs(party)];
  const requiredRights = { readAs: [dvv], actAs: [party] };
  const user = await sdk.user.create({ userId, primaryParty: party, userRights: requiredRights });
  if (user.id !== userId || user.primaryParty !== party || user.isDeactivated === true || user.identityProviderId) {
    throw new Error('The operator Ledger API user does not match this venue');
  }
  const existing = await userRights(ledger, userId);
  if (existing.some((right) => !hasRight([...rights, readAs(party)], right))) {
    throw new Error('The operator service has unexpected Ledger API rights');
  }
  if (rights.some((right) => !hasRight(existing, right))) {
    await sdk.user.rights.grant({ userId, userRights: requiredRights });
  }
}

/**
 * Revokes the temporary CanActAs rights recorded for `ledger.identity.userId`.
 * Deletes their journal rows only after Canton confirms revocation, leaving
 * failed or uncertain revocations available for the next cleanup attempt.
 * Requires permission to revoke that user's rights. Call before a new bootstrap
 * and during cleanup, while no other bootstrap is using the same identity.
 */
export async function recoverBootstrapRights(ledger: Ledger, db: Db): Promise<void> {
  const userId = ledger.identity.userId;
  const { rows } = await sql<{ partyId: string }>`
    SELECT party_id AS "partyId" FROM bootstrap_grants WHERE user_id=${userId} ORDER BY party_id`.execute(db);
  if (!rows.length) return;
  await (await ledger.sdk()).user.rights.revoke({
    userId, userRights: { actAs: rows.map((row) => row.partyId) },
  });
  await sql`DELETE FROM bootstrap_grants WHERE user_id=${userId}
    AND party_id IN (${sql.join(rows.map((row) => row.partyId))})`.execute(db);
}

/**
 * Runs `run` with any missing CanActAs rights for `parties`, preserving rights
 * the user already has. Records new grants before requesting them and attempts
 * cleanup after success or failure. Returns the callback's result after cleanup;
 * throws AggregateError when both the operation and cleanup fail.
 *
 * The Ledger identity must be allowed to manage its own rights. The caller must
 * serialize bootstrap runs and recover leftover grants before calling this.
 */
export async function withBootstrapRights<T>(ledger: Ledger, db: Db, parties: readonly string[], run: () => Promise<T>): Promise<T> {
  const userId = ledger.identity.userId;
  const sdk = await ledger.sdk();
  const existing = await userRights(ledger, userId);
  const added = parties.filter((party) => !hasRight(existing, actAs(party)));
  if (added.length) {
    await sql`INSERT INTO bootstrap_grants (user_id, party_id)
      VALUES ${sql.join(added.map((party) => sql`(${userId},${party})`))}
      ON CONFLICT (user_id,party_id) DO NOTHING`.execute(db);
  }
  let result: T;
  try {
    if (added.length) await sdk.user.rights.grant({ userId, userRights: { actAs: added } });
    result = await run();
  } catch (error) {
    await recoverBootstrapRights(ledger, db).catch((cleanupError: unknown) => {
      throw new AggregateError([error, cleanupError], 'Bootstrap and temporary-permission cleanup both failed', { cause: cleanupError });
    });
    throw error;
  }
  await recoverBootstrapRights(ledger, db);
  return result;
}

interface Actors {
  readonly operator: string;
  readonly dvv: string;
  readonly registrar: string;
}

// Canton omits the fractional part for whole seconds.
function ledgerTime(iso: string): string {
  return iso.replace(/\.000Z$/, 'Z');
}

function seedFunding(actors: Actors, poolId: string, factoryCid: string, deadline: string, symbol: string) {
  const units = RESERVE_AMOUNT.replace('.', '');
  const settlement = {
    executors: [actors.dvv], id: `seed:${poolId}:${units}:${units}:${String(BigInt(Date.parse(deadline)) * 1_000n)}`,
    cid: factoryCid, meta: { values: {} },
  };
  const allocation = {
    admin: actors.registrar, authorizer: { owner: actors.operator, provider: null, id: '' },
    transferLegSides: [], settlementDeadline: ledgerTime(deadline), nextIterationFunding: { [symbol]: RESERVE_AMOUNT },
    committed: true, meta: { values: {} },
  };
  return { settlement, allocation };
}

function fundsSeed(state: JsonObject | undefined, funding: ReturnType<typeof seedFunding>): boolean {
  if (!state || !isDeepStrictEqual(state.settlement, funding.settlement)) return false;
  const allocation = object(state.allocation);
  return typeof allocation.settlementDeadline === 'string' && isDeepStrictEqual({
    ...allocation, settlementDeadline: ledgerTime(allocation.settlementDeadline),
  }, funding.allocation);
}

/** Creates or resumes the local venue and its funded BASE/QUOTE pool. */
export class VenueBootstrap {
  /** Keeps the selected packages, parties and saved intent for this bootstrap attempt. */
  constructor(
    private readonly ledger: Ledger, private readonly p: Packages, private readonly actors: Actors,
    private readonly intent: BootstrapIntent,
  ) {}

  private submit(action: string, actors: readonly string[], readers: readonly string[], commands: readonly Command[]) {
    const commandId = createHash('sha256').update(action).digest('hex');
    return this.ledger.submit(actors, readers, commands, { commandId, deduplicationOffset: this.intent.beginOffset });
  }

  private async matching(owner: string, template: Template, matches: (contract: Contract) => boolean = () => true) {
    return (await this.ledger.contracts(owner, [template])).filter(matches);
  }

  private async ensureContract(template: Template, owner: string, value: JsonObject): Promise<Contract> {
    const existing = one(await this.matching(owner, template), template.query);
    if (existing) {
      if (!isDeepStrictEqual(existing.value, value)) throw new Error(`Existing ${template.query} differs from this venue`);
      return existing;
    }
    await this.submit(`create:${template.id}:${owner}`, [owner], [], [create(template, value)]);
    const created = one(await this.matching(owner, template), template.query);
    if (!created) throw new Error(`The participant did not return ${template.query} after creation`);
    return created;
  }

  /**
   * Returns the existing or newly funded pool's contract ID. Returns null without
   * changing contracts when an existing venue lacks its factory or delegation,
   * or those contracts name different parties. Rejects ambiguous contract matches
   * and incompatible registry state.
   *
   * Requires ledger access for the operator, DVV and registrar, including CanActAs
   * for submissions. The caller must serialize attempts and arrange permission
   * cleanup. A failed request may already have committed; retry with the saved
   * intent so submissions keep their command IDs and original deduplication offset.
   */
  async initialize(poolId: string): Promise<string | null> {
    const { dvv, operator, registrar } = this.actors;
    const venue = { dvv, venueOperator: operator };
    const isPool = (c: Contract) => object(object(c.value.lpToken).instrument).id === `lp:${poolId}`;
    const venueContracts = async (templates: readonly Template[]) =>
      (await this.ledger.contracts(dvv, templates)).filter((c) => c.value.dvv === dvv);
    const contracts = await venueContracts([this.p.factory, this.p.delegation, this.p.pool]);
    let factory = one(contracts.filter((c) => c.templateId === this.p.factory.id), 'venue factory');
    const delegation = one(contracts.filter((c) => c.templateId === this.p.delegation.id), 'venue delegation');
    const existing = one(contracts.filter((c) => c.templateId === this.p.pool.id && isPool(c)), 'demo pool');
    if (factory || delegation || existing) {
      if (!factory || !delegation) {
        console.log('Venue authority was revoked; startup leaves its contracts unchanged.');
        return null;
      }
      if (!isDeepStrictEqual(factory.value, venue) || !isDeepStrictEqual(delegation.value, venue)) {
        console.log('The venue has a different operator; startup leaves its contracts unchanged.');
        return null;
      }
      if (existing) return existing.contractId;
    } else {
      await this.submit(`venue:${this.p.dexId}:${dvv}`, [dvv], [], [create(this.p.factory, venue), create(this.p.delegation, venue)]);
      factory = one(await venueContracts([this.p.factory]), 'venue factory');
      if (!factory) throw new Error('The venue factory is missing after creation');
    }
    const rules = (admin: string) => this.ensureContract(this.p.rules, admin, {
      config: { admin, maxTTL: { microseconds: '86400000000' }, lockGrace: { microseconds: '3600000000' } },
    });
    const registry = await rules(registrar);
    const lpRegistry = await rules(dvv);
    const factories = (contractId: string) => ({ allocationFactory: contractId, settlementFactory: contractId });
    const settings = {
      dvv, poolId,
      baseToken: { instrument: { admin: registrar, id: 'BASE' }, decimals: '6' },
      quoteToken: { instrument: { admin: registrar, id: 'QUOTE' }, decimals: '6' },
      factories: { base: factories(registry.contractId), quote: factories(registry.contractId), lp: factories(lpRegistry.contractId) },
      feeBps: '30.0000000000',
    };
    const factoryCid = factory.contractId;
    const pendingProposal = async () => {
      const candidates = await this.matching(dvv, this.p.proposal, ({ value }) => value.venueOperator === operator
        && value.factoryCid === factoryCid && isDeepStrictEqual(value.settings, settings));
      if (!candidates.length) return undefined;
      const allocations = new Map((await this.ledger.contracts(operator, [this.p.allocation]))
        .map((c) => [c.contractId, object(c.value.state)]));
      return one(candidates.filter(({ value }) => {
        const seed = object(value.seed);
        const terms = object(seed.terms);
        const deadline = text(terms.settlementDeadline);
        if (seed.provider !== operator || terms.baseAmount !== RESERVE_AMOUNT || terms.quoteAmount !== RESERVE_AMOUNT
          || (!expired(deadline) && ledgerTime(deadline) !== ledgerTime(this.intent.deadline))) return false;
        return fundsSeed(allocations.get(text(seed.baseAllocation)), seedFunding(this.actors, poolId, factoryCid, deadline, 'BASE'))
          && fundsSeed(allocations.get(text(seed.quoteAllocation)), seedFunding(this.actors, poolId, factoryCid, deadline, 'QUOTE'));
      }), 'demo pool proposal');
    };
    let proposal = await pendingProposal();
    if (proposal && expired(object(object(proposal.value.seed).terms).settlementDeadline)) {
      await this.submit(`reject:${proposal.contractId}`, [dvv], [registrar], [exercise(this.p.proposal, proposal.contractId, 'PoolProposal_Reject', { cancelArgs: EXTRA_ARGS })]);
      proposal = undefined;
    }
    if (!proposal) {
      const seed = await this.seed(poolId, factory.contractId, registry.contractId);
      await this.submit(`propose:${factory.contractId}:${this.intent.deadline}`, [operator], [dvv], [exercise(this.p.factory, factory.contractId, 'PoolFactory_ProposePool', { settings, seed })]);
      proposal = await pendingProposal();
    }
    if (!proposal) throw new Error('The pool proposal is missing after submission');
    await this.submit(`accept:${proposal.contractId}`, [dvv], [registrar], [exercise(this.p.proposal, proposal.contractId, 'PoolProposal_Accept', {
      seedArgs: { base: ASSET_ARGS, quote: ASSET_ARGS },
    })]);
    const pool = one((await venueContracts([this.p.pool])).filter(isPool), 'demo pool');
    if (!pool) throw new Error('The funded pool is missing after acceptance');
    return pool.contractId;
  }

  private async seed(poolId: string, factoryCid: string, rulesCid: string): Promise<JsonObject> {
    const { operator, dvv, registrar } = this.actors;
    const { deadline } = this.intent;
    const allocations = await this.ledger.contracts(operator, [this.p.allocation]);
    for (const c of allocations) {
      const state = object(c.value.state);
      const oldDeadline = object(state.allocation).settlementDeadline;
      if (typeof oldDeadline === 'string' && expired(oldDeadline) && ['BASE', 'QUOTE'].some((symbol) =>
        fundsSeed(state, seedFunding(this.actors, poolId, factoryCid, oldDeadline, symbol)))) {
        await this.submit(`cancel:${c.contractId}`, [dvv], [registrar], [exercise(this.p.allocationInterface, c.contractId, 'Allocation_Cancel', { actors: [dvv], extraArgs: EXTRA_ARGS })]);
      }
    }
    const terms = { baseAmount: RESERVE_AMOUNT, quoteAmount: RESERVE_AMOUNT, settlementDeadline: deadline };
    const requestedAt = new Date(Date.parse(deadline) - SEED_DURATION_MS).toISOString();
    const allocate = async (symbol: string): Promise<string> => {
      const funding = seedFunding(this.actors, poolId, factoryCid, deadline, symbol);
      const matches = (c: Contract) => fundsSeed(object(c.value.state), funding);
      const found = one(allocations.filter(matches), `${symbol} seed allocation`);
      if (found) return found.contractId;
      const holding = await this.mint(symbol, rulesCid, requestedAt);
      const input = { ...funding, requestedAt, inputHoldingCids: [holding], actors: [operator], extraArgs: EXTRA_ARGS };
      await this.submit(`allocate:${operator}:${symbol}:${deadline}`, [operator], [registrar], [exercise(this.p.allocationFactory, rulesCid, 'AllocationFactory_Allocate', input)]);
      const allocated = one(await this.matching(operator, this.p.allocation, matches), `${symbol} seed allocation`);
      if (!allocated) throw new Error('The allocation is missing after submission');
      return allocated.contractId;
    };
    const baseAllocation = await allocate('BASE');
    const quoteAllocation = await allocate('QUOTE');
    return { provider: operator, terms, baseAllocation, quoteAllocation };
  }

  private async mint(symbol: string, rulesCid: string, requestedAt: string): Promise<string> {
    const { operator, registrar } = this.actors;
    const { deadline } = this.intent;
    const matches = (value: unknown) => {
      const instrument = object(value);
      return instrument.admin === registrar && instrument.id === symbol;
    };
    const isHolding = (c: Contract) => {
      const holding = object(c.value.holding);
      const account = object(holding.account);
      return matches(holding.instrumentId) && account.owner === operator && account.provider === null && account.id === ''
        && holding.lock === null && Number(holding.amount) === Number(RESERVE_AMOUNT);
    };
    const isOffer = (c: Contract) => {
      const transfer = object(object(c.value.state).transfer);
      const receiver = object(transfer.receiver);
      return matches(transfer.instrumentId) && object(transfer.sender).owner === null
        && receiver.owner === operator && receiver.provider === null && receiver.id === ''
        && Number(transfer.amount) === Number(RESERVE_AMOUNT);
    };
    const holding = one(await this.matching(operator, this.p.holding, isHolding), `${symbol} bootstrap holding`);
    if (holding) return holding.contractId;
    for (const offer of await this.matching(operator, this.p.transfer, isOffer)) {
      if (expired(object(object(offer.value.state).transfer).executeBefore)) {
        await this.submit(`expire:${offer.contractId}`, [registrar], [], [exercise(this.p.transfer, offer.contractId, 'TokenTransferInstruction_Expire', {})]);
      }
    }
    let offer = one(await this.matching(operator, this.p.transfer, isOffer), `${symbol} mint offer`);
    if (!offer) {
      await this.submit(`mint:${operator}:${symbol}:${deadline}`, [registrar], [], [exercise(this.p.rules, rulesCid, 'TokenRules_OfferMint', {
        receiver: { owner: operator, provider: null, id: '' }, instrumentId: symbol, amount: RESERVE_AMOUNT,
        requestedAt, executeBefore: deadline, reason: 'Initial venue liquidity',
      })]);
      offer = one(await this.matching(operator, this.p.transfer, isOffer), `${symbol} mint offer`);
    }
    if (!offer) throw new Error('The mint offer is missing after submission');
    await this.submit(`accept-mint:${offer.contractId}`, [operator], [], [exercise(this.p.transferInterface, offer.contractId, 'TransferInstruction_Accept', {
      actors: [operator], extraArgs: EXTRA_ARGS,
    })]);
    const minted = one(await this.matching(operator, this.p.holding, isHolding), `${symbol} minted holding`);
    if (!minted) throw new Error('The holding is missing after mint acceptance');
    return minted.contractId;
  }
}
