import { createHash } from 'node:crypto';
import { EMPTY_EXTRA_ARGS, getPoolProposalError, isSameAmount, PoolProposalReview } from '@canton-dex/shared';
import { Value } from '@sinclair/typebox/value';
import { createCachedLoader, requireObject, requireText } from '../canton/helpers.js';
import { scanHistory } from '../canton/history.js';
import {
  createExerciseCommand,
  createLedgerForCaller,
  createServiceTokens,
  getChoiceExercises,
  Ledger,
  listActiveContracts,
  type Contract,
  type Transaction,
} from '../canton/ledger.js';
import { dvvCredentials, ledgerApiUrl } from '../platform/config.js';
import type { PoolAcceptanceCommand, PoolCreation } from '../platform/database.js';
import { HttpError } from '../platform/errors.js';
import { isSameProposal, minDeadlineMs, parsePoolInstrument } from './helpers.js';
import { loadPackages } from './packages.js';
import { parseFeeBps, parseTokenDecimals } from './pools.js';
import { getProposalFactories, loadProposalVenue, verifyPoolAvailable } from './proposal-ledger.js';
import { createSeedSettlement, findProposalCid, verifySeedAllocations } from './seed.js';
import type { ProposalRow } from './store.js';

export const acceptChoice = 'PoolProposal_Accept';
export const rejectChoice = 'PoolProposal_Reject';
const assetArgs = { allocation: EMPTY_EXTRA_ARGS, settlement: EMPTY_EXTRA_ARGS };

export const loadDvvLedger = createCachedLoader(async () => {
  if (!dvvCredentials) throw new HttpError(503, 'The pool authority is not configured');
  const token = await createServiceTokens(dvvCredentials).getAccessToken();
  const api = createLedgerForCaller(ledgerApiUrl, token);
  const { user } = await api.get('/v2/authenticated-user', { query: {} });
  return new Ledger(ledgerApiUrl, { ...dvvCredentials, userId: user.id });
});

function parseProposal(contract: Contract) {
  const { value } = contract;
  const settings = requireObject(value.settings);
  const seed = requireObject(value.seed);
  const amounts = requireObject(seed.terms);
  const token = (raw: unknown, amount: unknown) => ({
    ...parsePoolInstrument(raw),
    decimals: parseTokenDecimals(raw),
    amount: requireText(amount),
  });
  const config = { ...contract, value: settings };
  const factories = getProposalFactories(config);
  const terms = {
    operator: requireText(value.venueOperator),
    dvv: requireText(settings.dvv),
    factoryCid: requireText(value.factoryCid),
    registryCid: requireText(factories[0]),
    base: token(settings.baseToken, amounts.baseAmount),
    quote: token(settings.quoteToken, amounts.quoteAmount),
    feeBps: parseFeeBps(config),
    settlementDeadline: new Date(requireText(amounts.settlementDeadline)).toISOString(),
  };
  return { terms, seed, factories, requestId: requireText(settings.poolId), provider: requireText(seed.provider) };
}

/** Only a proposal created through this factory can be accepted. A manual creation looks identical in the ACS. */
async function hasFactoryOrigin(ledger: Ledger, review: PoolProposalReview, beginOffset: number) {
  const history = await scanHistory(
    ledger,
    beginOffset,
    () => ({ scope: 'parties', parties: [review.dvv] }),
    [],
    (tx) =>
      tx.events.some((event) => 'CreatedEvent' in event && event.CreatedEvent.contractId === review.proposalCid)
        ? tx
        : undefined,
  );
  return history.outcome === 'found' && (await findProposalCid(history.result, review)) === review.proposalCid;
}

export async function listProposalReviews(
  ledger: Ledger,
  operator: string,
  dvv: string,
  rows: readonly ProposalRow[],
  proposalCid?: string,
) {
  const snapshot = { ledger, offset: await ledger.loadLedgerEnd() };
  const { proposal } = await loadPackages();
  const venue = await loadProposalVenue(operator, dvv, snapshot).catch((error: unknown) => {
    if (!(error instanceof HttpError)) throw error;
    return undefined;
  });
  const proposals = venue?.proposals ?? (await listActiveContracts(ledger.api, dvv, [proposal], snapshot.offset));
  const reviews: PoolProposalReview[] = [];
  for (const contract of proposals) {
    if (proposalCid && contract.contractId !== proposalCid) continue;
    let parsed;
    try {
      parsed = parseProposal(contract);
    } catch {
      // A manually created proposal may contain instruments the DEX cannot display.
      continue;
    }
    const { terms, seed, factories, requestId, provider } = parsed;
    if (terms.dvv !== dvv) continue;
    const reviewUntilMs = Date.parse(terms.settlementDeadline) - minDeadlineMs;
    const review: PoolProposalReview = {
      ...terms,
      proposalCid: contract.contractId,
      requestId,
      provider,
      reviewUntilMs,
      reviewId: null,
    };
    if (!Value.Check(PoolProposalReview, review)) continue;
    reviews.push(review);
    const row = rows.find((entry) => entry.proposal_cid === contract.contractId);
    if (!venue || !row?.proposal_command || row.acceptance_command || row.status !== 'PENDING') continue;
    const { base_allocation_cid: baseAllocation, quote_allocation_cid: quoteAllocation } = row;
    if (
      reviewUntilMs <= Date.now() ||
      requestId !== row.request_id ||
      provider !== operator ||
      terms.operator !== operator ||
      !contract.signatories.includes(operator) ||
      !isSameProposal(row.terms, terms) ||
      terms.factoryCid !== venue.options.factoryCid ||
      factories.some((id) => id !== venue.options.registryCid) ||
      getPoolProposalError(terms, venue.options) ||
      !baseAllocation ||
      seed.baseAllocation !== baseAllocation ||
      !quoteAllocation ||
      seed.quoteAllocation !== quoteAllocation
    )
      continue;
    try {
      verifyPoolAvailable(venue, requestId, terms, contract.contractId);
      if (!(await hasFactoryOrigin(ledger, review, row.proposal_command.beginOffset))) continue;
      await verifySeedAllocations(requestId, terms, { baseAllocation, quoteAllocation }, snapshot);
    } catch {
      // Without complete evidence this proposal remains visible, but cannot be signed.
      continue;
    }
    review.reviewId = createHash('sha256')
      .update(JSON.stringify([ledger.identity.userId, review]))
      .digest('hex');
  }
  return reviews;
}

export async function submitProposalDecision(
  ledger: Ledger,
  review: PoolProposalReview,
  command: PoolAcceptanceCommand,
) {
  const { proposal } = await loadPackages();
  const exercise =
    command.decision === 'reject'
      ? createExerciseCommand(proposal, review.proposalCid, rejectChoice, {})
      : createExerciseCommand(proposal, review.proposalCid, acceptChoice, {
          seedArgs: { base: assetArgs, quote: assetArgs },
        });
  const { commandId, beginOffset } = command;
  return ledger.submit([review.dvv], [], [exercise], { commandId, deduplicationOffset: beginOffset });
}

export async function verifyPoolCreation(
  tx: Transaction,
  review: Omit<PoolProposalReview, 'reviewId' | 'reviewUntilMs'>,
): Promise<PoolCreation> {
  const { proposal, pool, config, state, receipt: receiptTemplate } = await loadPackages();
  const [accept, duplicate] = getChoiceExercises(tx, proposal.id, acceptChoice).filter(
    (exercise) => exercise.contractId === review.proposalCid,
  );
  const { dvv, operator, requestId, base, quote } = review;
  if (duplicate || !accept?.consuming || accept.actingParties.length !== 1 || accept.actingParties[0] !== dvv)
    throw new Error('Unexpected pool acceptance');
  const result = requireObject(accept.exerciseResult);
  const poolCid = requireText(result.poolCid);
  const configCid = requireText(result.configCid);
  const stateCid = requireText(result.stateCid);
  const receiptCid = requireText(result.receiptCid);
  const created = (templateId: string, cid: string) => {
    for (const event of tx.events) {
      if (!('CreatedEvent' in event)) continue;
      const c = event.CreatedEvent;
      if (
        c.contractId !== cid ||
        c.templateId !== templateId ||
        !c.signatories.includes(dvv) ||
        !(accept.nodeId < c.nodeId && c.nodeId <= accept.lastDescendantNodeId)
      )
        continue;
      const value = requireObject(c.createArgument);
      if (value.dvv === dvv && value.venueOperator === operator && (cid === poolCid || value.poolCid === poolCid))
        return value;
    }
    throw new Error('Missing pool contract in the acceptance');
  };
  const initial = created(pool.id, poolCid);
  created(config.id, configCid);
  const reserves = created(state.id, stateCid);
  const receipt = created(receiptTemplate.id, receiptCid);
  const outcome = requireObject(receipt.outcome);
  const seeded = requireObject(outcome.value);
  const supply = requireText(initial.lockedSupply);
  if (
    receipt.stateCid != null ||
    receipt.trader !== review.provider ||
    receipt.requestId !== createSeedSettlement(requestId, review).id ||
    outcome.tag !== 'LiquiditySeeded' ||
    !isSameAmount(requireText(seeded.baseAmount), base.amount) ||
    !isSameAmount(requireText(seeded.quoteAmount), quote.amount) ||
    !isSameAmount(requireText(reserves.baseReserve), base.amount) ||
    !isSameAmount(requireText(reserves.quoteReserve), quote.amount) ||
    !isSameAmount(requireText(seeded.lockedSupply), supply) ||
    !isSameAmount(requireText(reserves.lpTokenSupply), supply)
  )
    throw new Error('Unexpected seed receipt or initial reserves');
  return { updateId: tx.updateId, offset: tx.offset, nodeId: accept.nodeId, poolCid, configCid, stateCid, receiptCid };
}
