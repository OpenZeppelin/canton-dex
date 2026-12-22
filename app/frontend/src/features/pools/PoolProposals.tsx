import type {
  DexClient,
  PoolSummary,
  PoolProposal,
  PoolProposalDecision,
  PoolProposalOptions,
  PoolProposalReview,
  PoolProposalTerms,
  SeedState,
  SeedRecovery,
} from '@canton-dex/client';
import {
  DAML_DECIMAL_PLACES,
  getPoolProposalError,
  isPositiveDecimal,
  isSameAmount,
  unitsToDecimal,
} from '@canton-dex/shared';
import {
  Button,
  Card,
  Input,
  LoadingButton,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@openzeppelin/ui-components';
import { useEffect, useState, type SubmitEvent } from 'react';
import { ErrorBanner, useAction, useAsync } from '../../app/async';
import { LocalTime } from '../../app/LocalTime';
import { DefinitionList } from './DefinitionList';
import {
  isAccessRefused,
  findImpliedPrice,
  findSuggestedSeedAmount,
  formatOpeningPrice,
  formatTimeLeft,
  SECOND_MS,
  formatBasisPoints,
  toImpliedQuoteAmount,
} from './helpers';
import { PoolProposalTable, type ProposalStatusView } from './PoolProposalTable';
import { usePermittedRead } from './usePermittedRead';
import { useTimeReached } from './useTimeReached';

type Admin = DexClient['admin'];

const seedLockNotice = 'If the DVV accepts, both amounts stay locked permanently. The provider receives no LP tokens.';
const sides = ['Base', 'Quote'] as const;
type Side = (typeof sides)[number];
/** What the operator closes after the deadline: one token of the seed, or the expired proposal. */
type ClosingStep = { kind: 'seed-recovery'; side: SeedRecovery['side'] } | { kind: 'proposal-withdrawal' };
type SeedChoice = Record<Side, { id: string; amount: string }>;

/** What each proposal status means to the operator. */
const proposalStatuses: Record<PoolProposal['status'], ProposalStatusView> = {
  UNPUBLISHED: { label: 'Not published yet', tone: 'warning' },
  REFUSED: { label: 'Refused by Canton', tone: 'danger' },
  PENDING: { label: 'Awaiting the DVV', tone: 'warning' },
  CREATED: { label: 'Pool created', tone: 'success' },
  REJECTED: { label: 'Rejected by the DVV', tone: 'danger' },
  WITHDRAWN: { label: 'Withdrawn', tone: 'neutral' },
  EXPIRED: { label: 'Expired', tone: 'neutral' },
};
/**
 * Whether the DVV can decide a listed proposal: its review window closed, it has no review the DVV can decide, or it
 * waits for the decision. The review window ends before the seed deadline.
 */
type ReviewState = 'closed' | 'read-only' | 'pending';

/** The review state of a listed proposal at `nowMs`. */
function getReviewState({ reviewId, reviewUntilMs }: PoolProposalReview, nowMs: number): ReviewState {
  if (nowMs >= reviewUntilMs) return 'closed';
  return reviewId ? 'pending' : 'read-only';
}

const reviewStatuses: Record<ReviewState, ProposalStatusView> = {
  closed: { label: 'Review closed', tone: 'neutral' },
  'read-only': { label: 'Read only', tone: 'neutral' },
  pending: { label: 'Pending', tone: 'warning' },
};

/** The first review window of `reviews` that closes after `nowMs`, if any. */
function findNextReviewEndMs(reviews: readonly PoolProposalReview[] | undefined, nowMs: number) {
  const endsMs = reviews?.map(({ reviewUntilMs }) => reviewUntilMs).filter((untilMs) => untilMs > nowMs) ?? [];
  return endsMs.length > 0 ? Math.min(...endsMs) : undefined;
}
const reviewClosed = 'The review window has closed.';

function ProposalTerms({
  terms,
  provider,
  references = [],
}: {
  terms: PoolProposalTerms;
  provider?: string;
  /** The full IDs of a listed proposal, after its terms. */
  references?: readonly (readonly [string, string])[];
}) {
  const { base, quote, operator, feeBps, settlementDeadline } = terms;
  const otherProvider = provider && provider !== operator;
  return (
    <DefinitionList
      rows={[
        ['Base seed', `${base.amount} ${base.id}`],
        ['Base admin', base.admin],
        ['Quote seed', `${quote.amount} ${quote.id}`],
        ['Quote admin', quote.admin],
        ['Opening price (rounded down)', `${formatOpeningPrice(terms)} ${quote.id} per ${base.id}`],
        ['Swap fee', `${String(feeBps)} bps (${formatBasisPoints(feeBps)} of each swap)`],
        [otherProvider ? 'Operator' : 'Operator (seed provider)', operator],
        ...(otherProvider ? [['Seed provider', provider] as const] : []),
        ['Seed deadline', <LocalTime time={settlementDeadline} />],
        ...references,
      ]}
    />
  );
}

/**
 * Suggests a seed for the chosen tokens from the venue's pools: a base amount, and the quote amount at the price both
 * tokens have against a token they share.
 */
function SeedSuggestion({
  pools,
  side,
  seed,
  tokens,
  onUse,
}: {
  pools: readonly PoolSummary[];
  side: Side;
  seed: SeedChoice;
  tokens: PoolProposalOptions['tokens'];
  onUse: (amount: string) => void;
}) {
  const { Base: base, Quote: quote } = seed;
  const baseToken = tokens.find(({ id }) => id === base.id);
  const quoteToken = tokens.find(({ id }) => id === quote.id);
  const token = side === 'Base' ? baseToken : quoteToken;
  if (!token) return null;
  if (side === 'Base') {
    const suggested = findSuggestedSeedAmount(pools, token, token.decimals);
    if (!suggested || base.amount) return null;
    return (
      <p className="text-sm text-muted-foreground">
        A tenth of the largest {base.id} reserve at the venue.{' '}
        <Button
          variant="link"
          type="button"
          className="h-auto p-0"
          onClick={() => {
            onUse(suggested);
          }}
        >
          Use {suggested} {base.id}
        </Button>
      </p>
    );
  }
  const price = baseToken ? findImpliedPrice(pools, baseToken, token) : undefined;
  if (!price) return null;
  const unitPrice = toImpliedQuoteAmount('1', price, DAML_DECIMAL_PLACES) ?? `<${unitsToDecimal(1n)}`;
  const suggested = isPositiveDecimal(base.amount)
    ? toImpliedQuoteAmount(base.amount, price, token.decimals)
    : undefined;
  return (
    <p className="text-sm text-muted-foreground">
      The venue prices {base.id} at {unitPrice} {quote.id} through its {price.through.id} pools.{' '}
      {suggested && !(isPositiveDecimal(quote.amount) && isSameAmount(suggested, quote.amount)) && (
        <Button
          variant="link"
          type="button"
          className="h-auto p-0"
          onClick={() => {
            onUse(suggested);
          }}
        >
          Use {suggested} {quote.id}
        </Button>
      )}
    </p>
  );
}

function NewPool({
  admin,
  pools,
  onClose,
  onProposed,
  onChange,
  proposals,
}: {
  admin: Admin;
  pools: readonly PoolSummary[];
  /** Closes the form without a proposal. */
  onClose: () => void;
  /** Closes the form once Canton funds the proposal or the list shows it after a lost response. */
  onProposed: () => void;
  onChange: () => void;
  proposals: readonly PoolProposal[] | undefined;
}) {
  const [seed, setSeed] = useState<SeedChoice>({ Base: { id: '', amount: '' }, Quote: { id: '', amount: '' } });
  function onSeedChange(side: Side, change: Partial<SeedChoice[Side]>) {
    setSeed((current) => ({ ...current, [side]: { ...current[side], ...change } }));
  }
  const [review, setReview] = useState<{ requestId: string; terms: PoolProposalTerms }>();
  const check = useAction((terms: PoolProposalTerms, settings: PoolProposalOptions) => {
    const message = getPoolProposalError(terms, settings);
    if (message) throw new Error(message);
    return admin.reviewPoolProposal(crypto.randomUUID(), terms).then(({ requestId }) => {
      setReview({ requestId, terms });
    });
  });
  const options = useAsync((signal) => admin.loadPoolProposalOptions({ signal }), {
    enabled: !review && !check.pending,
  });
  const expired = useTimeReached(options.data?.reviewUntilMs);
  const authorize = useAction(async () => {
    if (!review || !options.data || Date.now() >= options.data.reviewUntilMs) return;
    try {
      await admin.authorizePoolProposal(review.requestId, review.terms);
      onProposed();
    } finally {
      onChange();
    }
  });
  useEffect(() => {
    if (authorize.error && proposals?.some((proposal) => proposal.requestId === review?.requestId)) onProposed();
  }, [authorize.error, proposals, review, onProposed]);

  function onReview(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!options.data || review) return;
    const { tokens, reviewUntilMs, ...venue } = options.data;
    if (Date.now() >= reviewUntilMs) return;
    const fields = new FormData(event.currentTarget);
    function findSeedToken(side: string) {
      const token = tokens.find(({ id }) => id === fields.get(side));
      const amount = fields.get(`${side}Amount`);
      if (!token || typeof amount !== 'string') return;
      return { ...token, amount: amount.trim() };
    }
    const base = findSeedToken('Base');
    const quote = findSeedToken('Quote');
    if (!base || !quote) return;
    const terms = { ...venue, base, quote, feeBps: Number(fields.get('feeBps')) };
    void check.perform(terms, options.data);
  }

  function onEditTerms() {
    authorize.clearError();
    setReview(undefined);
  }

  return (
    <Card className="pool-catalogue-card">
      <div className="flex items-center justify-between">
        <h3>{review ? 'Review pool' : 'New pool'}</h3>
        <Button variant="ghost" disabled={check.pending || authorize.pending} onClick={onClose}>
          Cancel
        </Button>
      </div>
      <ErrorBanner error={options.error} title="Could not load pool settings" onRetry={options.reload} />
      {!options.data && !options.error && <p role="status">Loading pool settings…</p>}
      {options.data && !options.error && (
        <form hidden={!!review} onChange={check.clearError} onSubmit={onReview}>
          <p className="mb-4 text-sm">
            The seed opens the pool: its two amounts set the opening price, and you fund them from your own holdings.
          </p>
          <fieldset disabled={check.pending} className="grid gap-4 sm:grid-cols-2">
            {sides.map((side) => (
              <div key={side} className="liquidity-amount-panel">
                <div className="grid gap-2 text-sm">
                  {side} token
                  <Select
                    name={side}
                    required
                    value={seed[side].id}
                    onValueChange={(id) => {
                      check.clearError();
                      onSeedChange(side, { id });
                    }}
                  >
                    <SelectTrigger aria-label={`${side} token`}>
                      <SelectValue placeholder="Choose a token" />
                    </SelectTrigger>
                    <SelectContent>
                      {options.data?.tokens.map(({ id }) => (
                        <SelectItem key={id} value={id}>
                          {id}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                <label className="grid gap-2 text-sm">
                  {side} amount for seed
                  <Input
                    name={`${side}Amount`}
                    required
                    inputMode="decimal"
                    placeholder="0.00"
                    value={seed[side].amount}
                    onChange={(event) => {
                      onSeedChange(side, { amount: event.target.value });
                    }}
                  />
                </label>
                <SeedSuggestion
                  pools={pools}
                  side={side}
                  seed={seed}
                  tokens={options.data?.tokens ?? []}
                  onUse={(amount) => {
                    onSeedChange(side, { amount });
                  }}
                />
              </div>
            ))}
            <label className="grid gap-2 text-sm">
              Swap fee (bps)
              <Input name="feeBps" type="number" required defaultValue="30" />
              <span className="text-muted-foreground">100 bps is 1% of each swap.</span>
            </label>
            <LoadingButton type="submit" className="self-end" loading={check.pending} disabled={expired}>
              Review terms
            </LoadingButton>
          </fieldset>
          <ErrorBanner error={check.error} title="Could not review the pool" />
        </form>
      )}
      {review && (
        <>
          <ProposalTerms terms={review.terms} />
          <p className="text-sm">
            Funding locks the seed before the proposal is published. The DVV can accept until{' '}
            {options.data ? <LocalTime time={options.data.reviewUntilMs} /> : 'the seed deadline'}. If the proposal
            fails or expires, you recover the seed after the deadline. {seedLockNotice}
          </p>
          <div className="flex flex-wrap gap-2">
            <Button variant="outline" disabled={authorize.pending} onClick={onEditTerms}>
              Edit terms
            </Button>
            <LoadingButton loading={authorize.pending} disabled={expired} onClick={() => void authorize.perform()}>
              Fund and propose
            </LoadingButton>
          </div>
          <ErrorBanner error={authorize.error} title="Could not confirm the proposal" />
        </>
      )}
      {expired && (
        <p role="status">
          {reviewClosed}{' '}
          {review ? (
            'Edit the terms to refresh it.'
          ) : (
            <Button variant="link" onClick={options.reload}>
              Refresh deadline
            </Button>
          )}
        </p>
      )}
    </Card>
  );
}

/** The operator's last closing step of one proposal, which its error belongs to. */
interface ProposalClosing {
  requestId: string;
  step: ClosingStep;
}

/** Runs the closing steps of the operator's proposals one at a time and reads the proposals again after each. */
function useProposalClosing(admin: Admin, onChange: () => void) {
  const [last, setLast] = useState<ProposalClosing>();
  const closing = useAction(async ({ requestId, step }: ProposalClosing) => {
    setLast({ requestId, step });
    try {
      if (step.kind === 'seed-recovery') await admin.recoverPoolSeed(requestId, { side: step.side });
      else await admin.withdrawPoolProposal(requestId);
    } finally {
      onChange();
    }
  });
  return { ...closing, last };
}

type Closing = ReturnType<typeof useProposalClosing>;

function ProposalSeed({ proposal, seed, closing }: { proposal: PoolProposal; seed: SeedState; closing: Closing }) {
  const { requestId, status } = proposal;
  const { canRecover } = seed;
  const canWithdrawProposal = status === 'EXPIRED';
  const lastStep = closing.last?.requestId === requestId ? closing.last.step : undefined;
  const failed =
    lastStep && (lastStep.kind === 'seed-recovery' ? seed[lastStep.side] !== 'recovered' : canWithdrawProposal);
  return (
    <div className="grid gap-3">
      {!canRecover && (
        <p className="text-sm">
          Recovery opens after <LocalTime time={seed.recoverAfterMs} /> once Canton confirms the deadline.
        </p>
      )}
      {(['base', 'quote'] as const).map((side) => {
        const state = seed[side];
        if (state === 'unfunded') return null;
        const { amount, id } = proposal[side];
        return (
          <div key={side} className="flex flex-wrap items-center justify-between gap-2">
            <span>
              {amount} {id} · {state === 'recovered' ? 'Recovered' : 'Locked'}
            </span>
            {state === 'locked' && canRecover && (
              <Button
                variant="outline"
                disabled={closing.pending}
                onClick={() => void closing.perform({ requestId, step: { kind: 'seed-recovery', side } })}
              >
                Recover {id}
              </Button>
            )}
          </div>
        );
      })}
      {canWithdrawProposal && (
        <>
          <p className="text-sm">Withdraw the expired proposal to free the pair. Recover each amount separately.</p>
          <Button
            variant="outline"
            disabled={closing.pending}
            onClick={() => void closing.perform({ requestId, step: { kind: 'proposal-withdrawal' } })}
          >
            Withdraw proposal
          </Button>
        </>
      )}
      {failed && (
        <ErrorBanner
          error={closing.error}
          title={lastStep.kind === 'seed-recovery' ? 'Could not recover the seed' : 'Could not withdraw the proposal'}
        />
      )}
    </div>
  );
}

/** The details of one of the operator's proposals: its terms and IDs, then where its seed stands and what closes it. */
function OperatorProposalDetails({ proposal, closing }: { proposal: PoolProposal; closing: Closing }) {
  return (
    <div className="grid gap-4">
      <ProposalTerms terms={proposal} references={[['Request ID', proposal.requestId]]} />
      {proposal.status === 'UNPUBLISHED' && (
        <p className="text-sm">
          Canton has not confirmed this proposal yet. If it is never published, recover the seed after the deadline.
        </p>
      )}
      {proposal.seed && <ProposalSeed proposal={proposal} seed={proposal.seed} closing={closing} />}
    </div>
  );
}

/**
 * The operator's pool proposals, with the new pool form above them while `creating`. The list reads only while
 * `active`, and reads again when it shows. The form and a closing step in progress keep their state while the list is
 * hidden or its details are closed. A new proposal clears the search, so the list shows it. A read that the venue
 * refused hides the list until a later read succeeds.
 */
export function PoolProposals({
  admin,
  pools,
  active,
  creating,
  onNewPoolClose,
}: {
  admin: Admin;
  pools: readonly PoolSummary[];
  active: boolean;
  creating: boolean;
  onNewPoolClose: () => void;
}) {
  const proposals = usePermittedRead(
    useAsync((signal) => admin.listPoolProposals({ signal }), { pollWhile: () => true, enabled: active }),
  );
  const closing = useProposalClosing(admin, proposals.reload);
  const [proposedCount, setProposedCount] = useState(0);

  function onProposed() {
    setProposedCount((count) => count + 1);
    onNewPoolClose();
  }

  return (
    <div className="grid gap-6">
      {creating && (
        <NewPool
          admin={admin}
          pools={pools}
          onClose={onNewPoolClose}
          onProposed={onProposed}
          onChange={proposals.reload}
          proposals={proposals.data}
        />
      )}
      <PoolProposalTable<PoolProposal>
        proposals={proposals.data}
        error={proposals.error}
        onRefresh={proposals.reload}
        inactive={!active}
        searchResetKey={proposedCount}
        getRowKey={({ requestId }) => requestId}
        getStatus={({ status }) => proposalStatuses[status]}
        getSearchFields={() => []}
        empty="No pool proposals yet."
        renderDetails={(proposal) => <OperatorProposalDetails proposal={proposal} closing={closing} />}
      />
    </div>
  );
}

function ReviewCountdown({ untilMs }: { untilMs: number }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => {
      setNow(Date.now());
    }, SECOND_MS);
    return () => {
      clearInterval(timer);
    };
  }, []);
  return <p className="text-sm">{formatTimeLeft(untilMs - now)} left to decide.</p>;
}

type Decision = 'accept' | 'reject';

/** The details of a proposal that waits for the DVV: its terms and IDs, then its review and decision. */
function ProposalReview({
  proposal,
  state,
  reviewing,
  pending,
  error,
  onReview,
  onDecide,
}: {
  proposal: PoolProposalReview;
  state: ReviewState;
  reviewing: boolean;
  /** A decision on any proposal is in progress. */
  pending: boolean;
  /** The failure of the last decision on this proposal. */
  error: Error | undefined;
  onReview: (decision?: PoolProposalDecision) => void;
  onDecide: (action: Decision) => void;
}) {
  const { proposalCid, requestId, reviewId, reviewUntilMs } = proposal;
  const decision = reviewId ? { proposalCid, reviewId } : undefined;
  function onToggleReview() {
    onReview(reviewing ? undefined : decision);
  }

  return (
    <div className="grid gap-4">
      <ProposalTerms
        terms={proposal}
        provider={proposal.provider}
        references={[
          ['Request ID', requestId],
          ['Proposal contract ID', proposalCid],
        ]}
      />
      {state === 'closed' ? (
        <p role="status">{reviewClosed}</p>
      ) : state === 'read-only' || !decision ? (
        <p>Read only. A decision is unavailable for this proposal.</p>
      ) : !reviewing ? (
        <Button className="justify-self-start" disabled={pending} onClick={onToggleReview}>
          Review proposal
        </Button>
      ) : (
        <>
          <p className="text-sm">
            {seedLockNotice} If rejected, the provider can recover both amounts after the deadline.
          </p>
          <ReviewCountdown untilMs={reviewUntilMs} />
          <div className="flex flex-wrap gap-2">
            <Button variant="ghost" disabled={pending} onClick={onToggleReview}>
              Cancel
            </Button>
            <Button
              variant="outline"
              disabled={pending}
              onClick={() => {
                onDecide('reject');
              }}
            >
              Reject proposal
            </Button>
            <Button
              disabled={pending}
              onClick={() => {
                onDecide('accept');
              }}
            >
              Accept and create pool
            </Button>
          </div>
          {pending && <p role="status">Recording decision…</p>}
        </>
      )}
      <ErrorBanner error={error} title="Could not confirm the proposal decision" />
    </div>
  );
}

/**
 * The DVV's pool proposals that the ledger still lists. The list reads only while `active`, and reads again when it
 * shows. Each
 * proposal shows whether the DVV can decide it, and a local timer closes its review when the window ends, without a
 * read. One decision runs at a time, and it keeps its state while the list is hidden or its details are closed. A
 * decided proposal leaves the list at once. A read that the venue refused hides the list and ends the review in
 * progress until a later read succeeds.
 */
export function PoolProposalReviews({
  governance,
  active,
  onCreated,
}: {
  governance: DexClient['governance'];
  active: boolean;
  onCreated: (poolId: string) => void;
}) {
  const reviews = usePermittedRead(
    useAsync((signal) => governance.listPoolProposalReviews({ signal }), { pollWhile: () => true, enabled: active }),
  );
  const [selected, setSelected] = useState<PoolProposalDecision>();
  const [decided, setDecided] = useState<ReadonlySet<string>>(new Set());
  const [lastDecided, setLastDecided] = useState<string>();
  // A transient failure of a refresh keeps the last list and the review in progress.
  const rows = reviews.data?.filter(({ proposalCid }) => !decided.has(proposalCid));
  const current =
    selected && rows?.find((row) => row.proposalCid === selected.proposalCid && row.reviewId === selected.reviewId);
  const refused = reviews.error !== undefined && isAccessRefused(reviews.error);
  if (selected && (refused || (rows && !current))) setSelected(undefined);
  const nowMs = Date.now();
  useTimeReached(findNextReviewEndMs(rows, nowMs));

  const decide = useAction(async (decision: PoolProposalDecision, action: Decision) => {
    setLastDecided(decision.proposalCid);
    try {
      if (action === 'reject') await governance.rejectPoolProposal(decision);
      else {
        const { poolId } = await governance.acceptPoolProposal(decision);
        onCreated(poolId);
      }
      setDecided((previous) => new Set(previous).add(decision.proposalCid));
    } finally {
      setSelected((shown) => (shown === selected ? undefined : shown));
      reviews.reload();
    }
  });

  function onDecide(proposal: PoolProposalReview, action: Decision) {
    const { proposalCid, reviewId } = proposal;
    if (!reviewId || getReviewState(proposal, Date.now()) !== 'pending') return;
    void decide.perform({ proposalCid, reviewId }, action);
  }

  function onReview(decision?: PoolProposalDecision) {
    decide.clearError();
    setSelected(decision);
  }

  return (
    <PoolProposalTable<PoolProposalReview>
      proposals={rows}
      error={reviews.error}
      onRefresh={reviews.reload}
      inactive={!active}
      getRowKey={({ proposalCid }) => proposalCid}
      getStatus={(proposal) => reviewStatuses[getReviewState(proposal, nowMs)]}
      getSearchFields={({ proposalCid, provider }) => [proposalCid, provider]}
      empty="No pending proposals."
      renderDetails={(proposal) => (
        <ProposalReview
          proposal={proposal}
          state={getReviewState(proposal, nowMs)}
          reviewing={current === proposal}
          pending={decide.pending}
          error={lastDecided === proposal.proposalCid ? decide.error : undefined}
          onReview={onReview}
          onDecide={(action) => {
            onDecide(proposal, action);
          }}
        />
      )}
    />
  );
}
