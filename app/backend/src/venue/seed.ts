import { isDeepStrictEqual } from 'node:util';
import {
  ALLOCATION_CANCEL_CHOICE,
  ALLOCATION_WITHDRAW_CHOICE,
  createAllocationWithdrawalExercise,
  EMPTY_EXTRA_ARGS,
  findHolding,
  isSameAmount,
  toSettlementId,
  type PoolProposalTerms,
  type SeedRecovery,
} from '@canton-dex/shared';
import { EventFilterBySetup } from '@canton-network/core-ledger-client-types';
import { TokenStandardService } from '@canton-network/core-token-standard-service';
import {
  AllocationInstructionV2,
  AllocationV2,
  type AllocationInstructionResult_Output as Output,
} from '@canton-network/core-token-standard-v2';
import { ledgerTimeToleranceMs, parseEpochNanos } from '../canton/helpers.js';
import { listHoldingContracts } from '../canton/holdings.js';
import {
  createExerciseCommand,
  findRecordTime,
  getChoiceExercises,
  listActiveEvents,
  type Transaction,
} from '../canton/ledger.js';
import { HttpError } from '../platform/errors.js';
import { loadPackages } from './packages.js';
import { loadSynchronizerId, operatorLedger } from './pools.js';
import type { DvvSnapshot } from './proposal-ledger.js';

const { AllocationFactory } = AllocationInstructionV2;
export const allocationFactory = {
  id: AllocationFactory.templateIdWithPackageId.replace(/^#/, ''),
  query: AllocationFactory.templateId,
};
const allocate = AllocationFactory.AllocationFactory_Allocate;
const allocationInterfaceId = AllocationV2.Allocation.templateIdWithPackageId.replace(/^#/, '');
const proposeChoice = 'PoolFactory_ProposePool';
export const withdrawChoice = 'PoolProposal_Withdraw';
type SeedAllocations = { baseAllocation: string; quoteAllocation: string };

export function createSeedSettlement(
  requestId: string,
  { base, quote, settlementDeadline, factoryCid, dvv }: PoolProposalTerms,
) {
  return {
    executors: [dvv],
    id: toSettlementId('seed', { requestId, settlementDeadline }, [base.amount, quote.amount]),
    cid: factoryCid,
    meta: EMPTY_EXTRA_ARGS.meta,
  };
}

function createSeedAllocation(operator: string, settlementDeadline: string, token: PoolProposalTerms['base']) {
  return {
    admin: token.admin,
    authorizer: { owner: operator, provider: null, id: '' },
    transferLegSides: [],
    settlementDeadline,
    nextIterationFunding: { [token.id]: token.amount },
    committed: true,
    meta: EMPTY_EXTRA_ARGS.meta,
  };
}

export async function prepareSeed(requestId: string, terms: PoolProposalTerms) {
  const { operator, dvv, registryCid } = terms;
  const holdings = await listHoldingContracts(operatorLedger.api, operator);
  const candidates = holdings
    .filter(({ signatories }) => signatories.includes(dvv))
    .map(({ contractId, createdAt, view }) => ({
      ...view,
      contractId,
      locked: TokenStandardService.checkLock(view.lock, createdAt),
    }));
  const settlement = createSeedSettlement(requestId, terms);
  const requestedAt = new Date().toISOString();
  return [terms.base, terms.quote].map((token) => {
    const cid = findHolding(candidates, operator, token, token.amount);
    if (!cid) throw new HttpError(409, `This seed needs one available holding of at least ${token.amount} ${token.id}`);
    return createExerciseCommand(allocationFactory, registryCid, allocate.choiceName, {
      settlement,
      allocation: createSeedAllocation(operator, terms.settlementDeadline, token),
      requestedAt,
      inputHoldingCids: [cid],
      actors: [operator],
      extraArgs: EMPTY_EXTRA_ARGS,
    });
  });
}

/** A factory can complete one leg and reject the other. Keep each identifiable CID for recovery. */
export function getSeedAllocations(tx: Transaction, terms: PoolProposalTerms) {
  const outputs = new Map<string, Output | undefined>();
  for (const event of tx.events) {
    if (!('ExercisedEvent' in event)) continue;
    const { interfaceId, choice, contractId, actingParties, choiceArgument, exerciseResult } = event.ExercisedEvent;
    if (interfaceId !== allocationFactory.id || choice !== allocate.choiceName) continue;
    if (contractId !== terms.registryCid || !isDeepStrictEqual(actingParties, [terms.operator])) continue;
    const args = allocate.argumentDecoder.run(choiceArgument);
    const result = allocate.resultDecoder.run(exerciseResult);
    if (!args.ok || !result.ok) continue;
    const [id, other] = Object.keys(args.result.allocation.nextIterationFunding ?? {});
    if (id && !other) outputs.set(id, outputs.has(id) ? undefined : result.result.output);
  }
  const base = outputs.get(terms.base.id);
  const quote = outputs.get(terms.quote.id);
  const getCid = (output?: Output): string | null =>
    output?.tag === 'AllocationInstructionResult_Completed' ? output.value.allocationCid : null;
  const baseAllocation = getCid(base);
  const quoteAllocation = getCid(quote);
  if (baseAllocation && quoteAllocation) return { outcome: 'funded', baseAllocation, quoteAllocation } as const;
  const pending = [base, quote].some((leg) => !getCid(leg) && leg?.tag !== 'AllocationInstructionResult_Failed');
  return { outcome: pending ? 'pending' : 'rejected', baseAllocation, quoteAllocation } as const;
}

export async function verifySeedAllocations(
  requestId: string,
  terms: PoolProposalTerms,
  { baseAllocation, quoteAllocation }: SeedAllocations,
  snapshot?: DvvSnapshot,
) {
  if (baseAllocation === quoteAllocation) throw new HttpError(409, 'The seed needs two distinct allocations');
  await verifySeedFunding(
    requestId,
    terms,
    [
      [baseAllocation, terms.base],
      [quoteAllocation, terms.quote],
    ],
    snapshot,
  );
}

async function verifySeedFunding(
  requestId: string,
  terms: PoolProposalTerms,
  allocations: readonly [string, PoolProposalTerms['base']][],
  snapshot?: DvvSnapshot,
) {
  const filter = EventFilterBySetup({
    partyId: snapshot ? terms.dvv : terms.operator,
    interfaceIds: [AllocationV2.Allocation.templateId],
    verbose: true,
  });
  const active = await listActiveEvents(
    (snapshot?.ledger ?? operatorLedger).api,
    snapshot?.offset ?? (await operatorLedger.loadLedgerEnd()),
    filter,
  );
  const settlement = createSeedSettlement(requestId, terms);
  for (const [cid, token] of allocations) {
    const event = active.find(({ contractId }) => contractId === cid);
    const view = event?.interfaceViews?.[0];
    if (
      !event?.signatories.includes(token.admin) ||
      !event.signatories.includes(terms.operator) ||
      view?.viewStatus.code !== 0
    )
      throw new HttpError(409, 'Missing active seed allocation or signature');
    const decoded = AllocationV2.AllocationView.decoder.run(view.viewValue);
    if (!decoded.ok) throw new HttpError(409, 'Invalid seed allocation view');
    const { allocation, numIterations } = decoded.result;
    const { nextIterationFunding, settlementDeadline } = allocation;
    const amount = nextIterationFunding?.[token.id];
    if (
      numIterations !== '0' ||
      !isDeepStrictEqual(decoded.result.settlement, settlement) ||
      !amount ||
      !isSameAmount(amount, token.amount) ||
      !settlementDeadline ||
      parseEpochNanos(settlementDeadline) !== parseEpochNanos(terms.settlementDeadline) ||
      !isDeepStrictEqual(
        { ...allocation, meta: EMPTY_EXTRA_ARGS.meta },
        createSeedAllocation(terms.operator, settlementDeadline, { ...token, amount }),
      )
    )
      throw new HttpError(409, 'Seed allocation does not match the reviewed terms');
  }
}

const NANOS_PER_MS = 1_000_000n;

/**
 * When the operator can recover each seed: once Canton's record time passes its deadline by the ledger time tolerance,
 * after which no settlement can use it. Reads the record time once, and only when a deadline passed on this clock.
 */
export async function listSeedAvailability(settlementDeadlines: readonly string[]) {
  const now = Date.now();
  const recoverAfter = settlementDeadlines.map((deadline) => Date.parse(deadline) + ledgerTimeToleranceMs);
  // Without a record time no seed is recoverable yet, but the list still loads.
  const recordTime = recoverAfter.some((ms) => now > ms)
    ? await loadSynchronizerId()
        .then((synchronizerId) => findRecordTime(operatorLedger.api, synchronizerId))
        .catch(() => undefined)
    : undefined;
  return recoverAfter.map((recoverAfterMs) => ({
    recoverAfterMs,
    canRecover: now > recoverAfterMs && recordTime !== undefined && recordTime > BigInt(recoverAfterMs) * NANOS_PER_MS,
  }));
}

export async function loadSeedAvailability(settlementDeadline: string) {
  const [availability] = await listSeedAvailability([settlementDeadline]);
  if (!availability) throw new Error('Expected the availability of one seed');
  return availability;
}

export async function prepareProposalWithdrawal(cid: string) {
  return createExerciseCommand((await loadPackages()).proposal, cid, withdrawChoice, {});
}

export async function prepareSeedRecovery(
  requestId: string,
  terms: PoolProposalTerms,
  side: SeedRecovery['side'],
  cid: string,
) {
  await verifySeedFunding(requestId, terms, [[cid, terms[side]]]);
  return createAllocationWithdrawalExercise(allocationInterfaceId, cid, terms.operator);
}

export function hasSeedRecovery(tx: Transaction, { operator, dvv }: PoolProposalTerms, cid: string) {
  return tx.events.some((event) => {
    if (!('ExercisedEvent' in event)) return false;
    const exercise = event.ExercisedEvent;
    if (exercise.contractId !== cid || exercise.interfaceId !== allocationInterfaceId) return false;
    const cancelled = exercise.choice === ALLOCATION_CANCEL_CHOICE;
    if (!cancelled && exercise.choice !== ALLOCATION_WITHDRAW_CHOICE) return false;
    if (!isDeepStrictEqual(exercise.actingParties, [cancelled ? dvv : operator])) return false;
    const result = AllocationV2.AllocationResult.decoder.run(exercise.exerciseResult);
    return (
      result.ok &&
      result.result.output.tag === (cancelled ? 'AllocationResult_Cancelled' : 'AllocationResult_Withdrawn')
    );
  });
}

export async function prepareProposal(
  poolId: string,
  { operator, dvv, base, quote, registryCid, factoryCid, feeBps, settlementDeadline }: PoolProposalTerms,
  allocations: SeedAllocations,
) {
  const { factory } = await loadPackages();
  const toPoolToken = ({ admin, id, decimals }: PoolProposalTerms['base']) => ({
    instrument: { admin, id },
    decimals: String(decimals),
  });
  const registry = { allocationFactory: registryCid, settlementFactory: registryCid };
  const settings = {
    dvv,
    poolId,
    baseToken: toPoolToken(base),
    quoteToken: toPoolToken(quote),
    feeBps: String(feeBps),
    factories: { base: registry, quote: registry, lp: registry },
  };
  const terms = { baseAmount: base.amount, quoteAmount: quote.amount, settlementDeadline };
  const seed = { provider: operator, terms, ...allocations };
  return createExerciseCommand(factory, factoryCid, proposeChoice, { settings, seed });
}

export async function findProposalCid(tx: Transaction, { operator, factoryCid }: PoolProposalTerms) {
  const { factory, proposal } = await loadPackages();
  const [exercise, other] = getChoiceExercises(tx, factory.id, proposeChoice);
  if (other || exercise?.contractId !== factoryCid || !isDeepStrictEqual(exercise.actingParties, [operator])) return;
  const cid = exercise.exerciseResult;
  if (typeof cid !== 'string' || !cid) return;
  for (const event of tx.events) {
    if (!('CreatedEvent' in event)) continue;
    const { templateId, contractId } = event.CreatedEvent;
    if (templateId === proposal.id && contractId === cid) return cid;
  }
}
