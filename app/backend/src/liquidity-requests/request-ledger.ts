import type {
  HoldingCandidate,
  LiquidityRequestKind,
  LiquidityWalletCommand,
  PartyTopology,
  SettlementId,
} from '@canton-dex/shared';
import { TokenStandardService } from '@canton-network/core-token-standard-service';
import type { Static, TSchema } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import { requireObject, requireText, signingWindowMs, toDisclosedContract } from '../canton/helpers.js';
import { scanHistory } from '../canton/history.js';
import { listHoldingContracts } from '../canton/holdings.js';
import { executeSubmission, prepareSubmission } from '../canton/interactive-submission.js';
import {
  createLedgerForCaller,
  findActiveContractEvent,
  getChoiceExercises,
  isRecordTimePast,
  type Command,
  type Contract,
  type Transaction,
} from '../canton/ledger.js';
import type { Caller } from '../iam/authentication.js';
import { ledgerApiUrl } from '../platform/config.js';
import { HttpError } from '../platform/errors.js';
import { loadPackages } from '../venue/packages.js';
import { listVenueContracts, loadSynchronizerId, loadVenueDvv, operatorLedger } from '../venue/pools.js';

/** The trader holds no single available holding that covers the amount of the request kind. */
export const createHoldingMissing = (kind: LiquidityRequestKind, amount: string, instrumentId: string) =>
  new HttpError(409, `This ${kind} needs one available holding of at least ${amount} ${instrumentId}`);

type SnapCommand = Pick<LiquidityWalletCommand, 'partyId' | 'synchronizerId' | 'disclosedContracts'>;

/** The trader's verified party, with the key that signs for a Snap wallet. */
export type SigningParty = Pick<PartyTopology, 'partyId'> &
  ({ wallet: 'snap'; publicKey: string } | { wallet: 'cip103' });

/** Reads the grant, pool, configuration and reserves from the same snapshot with the DVV's rights. */
async function findRequestPool(partyId: string, poolId: string) {
  const [dvv, { pool, config, state, access }] = await Promise.all([
    operatorLedger.loadPrimaryParty().then(loadVenueDvv),
    loadPackages(),
  ]);
  if (!dvv) throw new HttpError(503, 'The venue cannot read the pool');
  const contracts = await listVenueContracts(dvv, [pool, config, state, access]);
  const current = contracts.filter(({ value }) => value.poolCid === poolId);
  const grant = current.find(({ templateId, value }) => templateId === access.id && value.trader === partyId);
  if (!grant) return undefined;
  const selected = contracts.find(({ templateId, contractId }) => templateId === pool.id && contractId === poolId);
  const findUniqueContract = (id: string) => {
    const [contract, duplicate] = current.filter(({ templateId }) => templateId === id);
    return duplicate ? undefined : contract;
  };
  const configuration = findUniqueContract(config.id);
  const reserves = findUniqueContract(state.id);
  if (!selected || !configuration || !reserves || configuration.value.venueOperator !== reserves.value.venueOperator)
    throw new HttpError(409, 'The venue cannot identify the current pool configuration and reserves');
  const parsePoolToken = (value: unknown) => {
    const { instrument, decimals } = requireObject(value);
    const { admin, id } = requireObject(instrument);
    return { admin: requireText(admin), id: requireText(id), decimals: Number(requireText(decimals)) };
  };
  const base = parsePoolToken(selected.value.baseToken);
  const quote = parsePoolToken(selected.value.quoteToken);
  const lp = parsePoolToken(selected.value.lpToken);
  return {
    dvv,
    grant,
    pool: selected,
    config: configuration,
    base,
    quote,
    lp,
    state: reserves,
    stateCid: reserves.contractId,
    baseDecimals: base.decimals,
    quoteDecimals: quote.decimals,
    baseReserve: requireText(reserves.value.baseReserve),
    quoteReserve: requireText(reserves.value.quoteReserve),
    lpTokenSupply: requireText(reserves.value.lpTokenSupply),
  };
}

export type RequestPool = NonNullable<Awaited<ReturnType<typeof findRequestPool>>>;

type FactoryKind = 'allocationFactory' | 'settlementFactory';

/** The configuration's factory contract IDs for these pool tokens and kinds, in token order. */
export function getFactoryCids(
  config: Contract,
  tokens: readonly ('base' | 'quote' | 'lp')[],
  factoryKinds: readonly FactoryKind[],
) {
  const factories = requireObject(config.value.factories);
  return tokens.flatMap((token) => factoryKinds.map((kind) => requireText(requireObject(factories[token])[kind])));
}

/** Discloses the configured token factories and any reserve holdings the command spends, once per contract. */
export async function listLiquidityTokenDisclosures(
  dvv: string,
  config: Contract,
  factoryKinds: readonly FactoryKind[],
  undisclosedMessage: string,
  holdingCids: readonly string[] = [],
) {
  const factoryCids = getFactoryCids(config, ['base', 'quote', 'lp'], factoryKinds);
  return Promise.all(
    [...new Set([...factoryCids, ...holdingCids])].map(async (id) => {
      const event = await findActiveContractEvent(operatorLedger.api, id, dvv, true);
      if (!event?.createdEventBlob) throw new HttpError(409, undisclosedMessage);
      return toDisclosedContract(event);
    }),
  );
}

/** The trader's command on their grant, with the pool, configuration, grant and allocation factories disclosed. */
async function loadRequestCommand(party: SigningParty, pool: RequestPool): Promise<LiquidityWalletCommand> {
  const factories = await listLiquidityTokenDisclosures(
    pool.dvv,
    pool.config,
    ['allocationFactory'],
    'The venue cannot disclose the allocation factory',
  );
  return {
    partyId: party.partyId,
    synchronizerId: await loadSynchronizerId(),
    grantTemplateId: pool.grant.templateId,
    grantContractId: pool.grant.contractId,
    disclosedContracts: [...[pool.grant, pool.pool, pool.config].map(toDisclosedContract), ...factories],
    configCid: pool.config.contractId,
  };
}

/** The holdings the trader's own token shows, with the locks the token standard reports. */
async function listTraderHoldings(trader: Caller, partyId: string): Promise<HoldingCandidate[]> {
  const api = createLedgerForCaller(ledgerApiUrl, trader.accessToken);
  return (await listHoldingContracts(api, partyId)).map(({ contractId, createdAt, view }) => ({
    contractId,
    account: view.account,
    instrumentId: view.instrumentId,
    amount: view.amount,
    locked: TokenStandardService.checkLock(view.lock, createdAt),
  }));
}

/**
 * Prepares the exercise as the trader for the Snap wallet. The transaction is signable for the signing window and no
 * later than any deadline, and carries the request ID as its command ID.
 */
async function prepareSnapRequest(
  trader: Caller,
  { partyId, synchronizerId, disclosedContracts }: SnapCommand,
  exercise: Command,
  { requestId, settlementDeadline }: { requestId: string; settlementDeadline?: string },
) {
  const api = createLedgerForCaller(ledgerApiUrl, trader.accessToken);
  const deadlineMs = settlementDeadline === undefined ? Infinity : Date.parse(settlementDeadline);
  const expiresAt = new Date(Math.min(Date.now() + signingWindowMs, deadlineMs)).toISOString();
  const snap = await prepareSubmission(
    api,
    synchronizerId,
    { partyId },
    [exercise],
    disclosedContracts,
    expiresAt,
    requestId,
  );
  return { ...snap, expiresAt };
}

const createHistoryUnavailable = (options?: ErrorOptions) =>
  new HttpError(503, 'The venue cannot verify the request history', undefined, options);

/** What identifies one request in the ledger history: its choice on the grant, its terms and where to start. */
interface RequestAllocationQuery<K extends LiquidityRequestKind = LiquidityRequestKind> {
  choice: string;
  beginOffset: number;
  preparation: {
    requestId: string;
    command: Pick<LiquidityWalletCommand, 'grantContractId' | 'grantTemplateId' | 'partyId'>;
  };
  settlementId: SettlementId<K>;
  /** The settlement ID of terms read from the ledger. Throws on terms of another shape. */
  parseSettlementId: (terms: Record<string, unknown>) => SettlementId<K>;
}

/**
 * Finds the three allocations the request choice returned. The DVV signs the grant and sees its nonconsuming exercise
 * even when the trader submits on a remote participant.
 */
async function findRequestAllocations<K extends LiquidityRequestKind>({
  choice,
  preparation,
  beginOffset,
  settlementId,
  parseSettlementId,
}: RequestAllocationQuery<K>) {
  const { partyId, grantContractId, grantTemplateId } = preparation.command;
  const { access } = await loadPackages();
  function matchRequest(tx: Transaction) {
    for (const exercise of getChoiceExercises(tx, grantTemplateId, choice)) {
      if (
        exercise.contractId !== grantContractId ||
        exercise.actingParties.length !== 1 ||
        exercise.actingParties[0] !== partyId
      )
        continue;
      const request = requireObject(exercise.exerciseResult);
      const terms = requireObject(request.terms);
      if (request.trader !== partyId || terms.requestId !== preparation.requestId) continue;
      if (parseSettlementId(terms) !== settlementId) continue;
      // These are the three CIDs the pinned Daml choice returned after successfully allocating each leg.
      const allocations = {
        baseAllocation: requireText(request.baseAllocation),
        quoteAllocation: requireText(request.quoteAllocation),
        lpAllocation: requireText(request.lpAllocation),
      };
      if (new Set(Object.values(allocations)).size !== 3) throw new Error('Expected three distinct allocations');
      return { ...allocations, updateId: tx.updateId, ledgerOffset: tx.offset, nodeId: exercise.nodeId };
    }
  }
  const result = await scanHistory(
    operatorLedger,
    beginOffset,
    async () => {
      const dvv = await loadVenueDvv(await operatorLedger.loadPrimaryParty());
      return { scope: 'parties', parties: [requireText(dvv)] };
    },
    // Canton filters by package name. The exercise above must match the exact package the trader approved.
    [access.query],
    matchRequest,
  ).catch((cause: unknown) => {
    throw createHistoryUnavailable({ cause });
  });
  if (result.outcome === 'incomplete') throw createHistoryUnavailable();
  return result.outcome === 'found' ? result.result : undefined;
}

/**
 * The kind's parser of the settlement ID of terms read from the ledger, which throws on terms of another shape, and the
 * search for the allocations its request choice returned.
 */
export function createRequestHistory<K extends LiquidityRequestKind, T extends TSchema>(
  kind: K,
  choice: string,
  termsSchema: T,
  toSettlementId: (terms: Static<T>) => SettlementId<K>,
) {
  function parseSettlementId(terms: Record<string, unknown>) {
    if (!Value.Check(termsSchema, terms)) throw new Error(`Invalid ${kind} terms in the ledger history`);
    return toSettlementId(terms);
  }
  return {
    parseSettlementId,
    findAllocations: (query: Omit<RequestAllocationQuery<K>, 'choice' | 'parseSettlementId'>) =>
      findRequestAllocations({ ...query, choice, parseSettlementId }),
  };
}

/** Reads pools, prepares and executes the trader's requests, and observes their allocations as the venue. */
export const requestLedger = {
  findRequestPool,
  loadRequestCommand,
  listTraderHoldings,
  prepareSnapRequest,
  loadLedgerEnd: () => operatorLedger.loadLedgerEnd(),
  executeRequest: (
    trader: Caller,
    party: Pick<PartyTopology, 'partyId' | 'publicKey'>,
    prepared: string,
    signature: string,
  ) => executeSubmission(createLedgerForCaller(ledgerApiUrl, trader.accessToken), party, prepared, signature),
  isRecordTimePast: async (deadline: string) =>
    isRecordTimePast(operatorLedger.api, await loadSynchronizerId(), deadline),
};
