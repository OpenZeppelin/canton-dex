import {
  createDepositExercise,
  decimalToUnits,
  REQUEST_LIQUIDITY_DEPOSIT_CHOICE,
  toDepositSettlementId,
  DepositTerms,
  type DepositWalletCommand,
  type PartyTopology,
} from '@canton-dex/shared';
import { Value } from '@sinclair/typebox/value';
import { TokenStandardService } from '@canton-network/core-token-standard-service';
import { isSameAccount } from '@canton-network/core-token-standard-v2';
import { requireObject, requireText, signingWindowMs, toDisclosedContract } from '../canton/helpers.js';
import { scanHistory } from '../canton/history.js';
import { listHoldingContracts } from '../canton/holdings.js';
import { executeSubmission, prepareSubmission } from '../canton/interactive-submission.js';
import {
  createLedgerForCaller,
  findActiveContractEvent,
  hasRecordedAfter,
  type Contract,
  type Transaction,
} from '../canton/ledger.js';
import type { Caller } from '../iam/authentication.js';
import { ledgerApiUrl } from '../platform/config.js';
import { HttpError } from '../platform/errors.js';
import { loadPackages } from '../venue/packages.js';
import { listVenueContracts, loadVenueDvv, operatorLedger } from '../venue/pools.js';

/** Reads the grant, pool, configuration and reserves from the same snapshot with the DVV's rights. */
async function findDepositPool(partyId: string, poolId: string) {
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
  return {
    dvv,
    grant,
    pool: selected,
    config: configuration,
    base,
    quote,
    stateCid: reserves.contractId,
    baseDecimals: base.decimals,
    quoteDecimals: quote.decimals,
    baseReserve: requireText(reserves.value.baseReserve),
    quoteReserve: requireText(reserves.value.quoteReserve),
    lpTokenSupply: requireText(reserves.value.lpTokenSupply),
  };
}

type DepositPool = NonNullable<Awaited<ReturnType<typeof findDepositPool>>>;
export type DepositParty = Pick<PartyTopology, 'partyId' | 'synchronizerId'> &
  ({ wallet: 'snap'; publicKey: string } | { wallet: 'cip103' });

/** Discloses the configured factories used by the command and any reserve holdings it spends. */
export async function listDepositTokenDisclosures(
  dvv: string,
  config: Contract,
  factoryKinds: readonly ('allocationFactory' | 'settlementFactory')[],
  holdingCids: readonly string[] = [],
) {
  const factories = requireObject(config.value.factories);
  const factoryCids = [factories.base, factories.quote, factories.lp].flatMap((leg) =>
    factoryKinds.map((kind) => requireText(requireObject(leg)[kind])),
  );
  return Promise.all(
    [...new Set([...factoryCids, ...holdingCids])].map(async (id) => {
      const event = await findActiveContractEvent(operatorLedger.api, id, dvv, true);
      if (!event?.createdEventBlob) throw new HttpError(409, 'The venue cannot disclose a deposit token contract');
      return toDisclosedContract(event);
    }),
  );
}

async function prepareDeposit(trader: Caller, party: DepositParty, pool: DepositPool, terms: DepositTerms) {
  // Linking a CIP-0103 party by Ping grants no read rights. Its holdings must be visible to the DVV.
  const { api, reader } =
    party.wallet === 'snap'
      ? { api: createLedgerForCaller(ledgerApiUrl, trader.accessToken), reader: party.partyId }
      : { api: operatorLedger.api, reader: pool.dvv };
  const [holdings, factories] = await Promise.all([
    listHoldingContracts(api, reader),
    listDepositTokenDisclosures(pool.dvv, pool.config, ['allocationFactory']),
  ]);
  const account = { owner: party.partyId, provider: null, id: '' };
  function requireHolding(instrument: DepositPool['base'], amount: string) {
    const budget = decimalToUnits(amount);
    const holding = holdings.find(
      ({ view, createdAt }) =>
        isSameAccount(view.account, account) &&
        view.instrumentId.admin === instrument.admin &&
        view.instrumentId.id === instrument.id &&
        decimalToUnits(view.amount) >= budget &&
        !TokenStandardService.checkLock(view.lock, createdAt),
    );
    if (!holding)
      throw new HttpError(409, `This deposit needs one available holding of at least ${amount} ${instrument.id}`);
    return holding.contractId;
  }
  const command: DepositWalletCommand = {
    partyId: party.partyId,
    synchronizerId: party.synchronizerId,
    grantTemplateId: pool.grant.templateId,
    grantContractId: pool.grant.contractId,
    disclosedContracts: [...[pool.grant, pool.pool, pool.config].map(toDisclosedContract), ...factories],
    configCid: pool.config.contractId,
    baseHoldingCid: requireHolding(pool.base, terms.maxBaseAmount),
    quoteHoldingCid: requireHolding(pool.quote, terms.maxQuoteAmount),
  };
  if (party.wallet === 'cip103') return { wallet: party.wallet, command } as const;
  const expiresAt = new Date(
    Math.min(Date.now() + signingWindowMs, Date.parse(terms.settlementDeadline)),
  ).toISOString();
  const commands = [createDepositExercise(command, terms)];
  const snap = await prepareSubmission(api, party, commands, command.disclosedContracts, expiresAt, terms.requestId);
  return { wallet: party.wallet, command, snap: { ...snap, expiresAt } } as const;
}

interface DepositAllocationQuery {
  beginOffset: number;
  preparation: {
    requestId: string;
    command: Pick<DepositWalletCommand, 'grantContractId' | 'grantTemplateId' | 'partyId'>;
  };
  settlementId: string;
}

/** The DVV signs the grant and sees its nonconsuming exercise even when the trader submits on a remote participant. */
async function findDepositAllocations({ preparation, beginOffset, settlementId }: DepositAllocationQuery) {
  const { partyId, grantContractId, grantTemplateId } = preparation.command;
  const { access } = await loadPackages();
  function matchDeposit(tx: Transaction) {
    for (const event of tx.events) {
      if (!('ExercisedEvent' in event)) continue;
      const exercise = event.ExercisedEvent;
      if (
        exercise.templateId !== grantTemplateId ||
        exercise.contractId !== grantContractId ||
        exercise.choice !== REQUEST_LIQUIDITY_DEPOSIT_CHOICE ||
        exercise.actingParties.length !== 1 ||
        exercise.actingParties[0] !== partyId
      )
        continue;
      const request = requireObject(exercise.exerciseResult);
      const terms = requireObject(request.terms);
      if (request.trader !== partyId || terms.requestId !== preparation.requestId) continue;
      if (!Value.Check(DepositTerms, terms)) throw new Error('Invalid deposit terms in the ledger history');
      if (toDepositSettlementId(terms) !== settlementId) continue;
      // These are the three CIDs the pinned Daml choice returned after successfully allocating each leg.
      const allocations = {
        baseAllocation: requireText(request.baseAllocation),
        quoteAllocation: requireText(request.quoteAllocation),
        lpAllocation: requireText(request.lpAllocation),
      };
      if (new Set(Object.values(allocations)).size !== 3)
        throw new Error('Expected three distinct deposit allocations');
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
    matchDeposit,
  ).catch(() => undefined);
  if (!result || result.outcome === 'incomplete')
    throw new HttpError(503, 'The venue cannot verify the deposit history');
  return result.outcome === 'found' ? result.result : undefined;
}

/** Quotes and prepares the trader's deposit, and observes confirmed allocations as the venue. */
export const depositLedger = {
  findDepositPool,
  loadDepositOffset: () => operatorLedger.loadLedgerEnd(),
  prepareDeposit,
  executeDeposit: (
    trader: Caller,
    party: Extract<DepositParty, { wallet: 'snap' }>,
    prepared: string,
    signature: string,
  ) => executeSubmission(createLedgerForCaller(ledgerApiUrl, trader.accessToken), party, prepared, signature),
  findDepositAllocations,
  hasRecordedAfter: (synchronizerId: string, deadline: string) =>
    hasRecordedAfter(operatorLedger.api, synchronizerId, deadline),
};
