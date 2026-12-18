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
  calculateLiquidityRatio,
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
  findImpliedPrice,
  findSuggestedSeedAmount,
  formatTimeLeft,
  SECOND_MS,
  formatBasisPoints,
  toImpliedQuoteAmount,
} from './helpers';
import { useTimeReached } from './useTimeReached';

type Admin = DexClient['admin'];

const seedLockNotice = 'If the DVV accepts, both amounts stay locked permanently. The provider receives no LP tokens.';
const sides = ['Base', 'Quote'] as const;
type Side = (typeof sides)[number];
/** What the operator closes after the deadline: one token of the seed, or the expired proposal. */
type ClosingStep = { kind: 'seed-recovery'; side: SeedRecovery['side'] } | { kind: 'proposal-withdrawal' };
type SeedChoice = Record<Side, { id: string; amount: string }>;

/** What each proposal status means to the operator. */
const proposalStatusLabels: Record<PoolProposal['status'], string> = {
  UNPUBLISHED: 'Not published yet',
  REFUSED: 'Refused by Canton',
  PENDING: 'Awaiting the DVV',
  CREATED: 'Pool created',
  REJECTED: 'Rejected by the DVV',
  WITHDRAWN: 'Withdrawn',
  EXPIRED: 'Expired',
};
const proposalLoadError = 'Could not load pool proposals';
const reviewClosed = 'The review window has closed.';

function ProposalTerms({ terms, provider }: { terms: PoolProposalTerms; provider?: string }) {
  const { base, quote, operator, feeBps, settlementDeadline } = terms;
  const otherProvider = provider && provider !== operator;
  const price = calculateLiquidityRatio(DAML_DECIMAL_PLACES, 'down', '1', quote.amount, base.amount);
  const shownPrice = isSameAmount(price, '0') ? `<${unitsToDecimal(1n)}` : price;
  return (
    <DefinitionList
      rows={[
        ['Base seed', `${base.amount} ${base.id}`],
        ['Base admin', base.admin],
        ['Quote seed', `${quote.amount} ${quote.id}`],
        ['Quote admin', quote.admin],
        ['Opening price (rounded down)', `${shownPrice} ${quote.id} per ${base.id}`],
        ['Swap fee', `${String(feeBps)} bps (${formatBasisPoints(feeBps)} of each swap)`],
        [otherProvider ? 'Operator' : 'Operator (seed provider)', operator],
        ...(otherProvider ? [['Seed provider', provider] as const] : []),
        ['Seed deadline', <LocalTime time={settlementDeadline} />],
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
  onChange,
  proposals,
}: {
  admin: Admin;
  pools: readonly PoolSummary[];
  onClose: () => void;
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
      onClose();
    } finally {
      onChange();
    }
  });
  useEffect(() => {
    // An unpublished proposal still needs this card to finish; any other status means the ledger decided.
    const listed = proposals?.find((proposal) => proposal.requestId === review?.requestId);
    if (authorize.error && listed && listed.status !== 'UNPUBLISHED') onClose();
  }, [authorize.error, proposals, review, onClose]);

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

function ProposalSeed({
  admin,
  proposal,
  seed,
  onChange,
}: {
  admin: Admin;
  proposal: PoolProposal;
  seed: SeedState;
  onChange: () => void;
}) {
  const { requestId, status } = proposal;
  const { canRecover } = seed;
  const canWithdrawProposal = status === 'EXPIRED';
  const [lastStep, setLastStep] = useState<ClosingStep>();
  const closing = useAction(async (step: ClosingStep) => {
    setLastStep(step);
    try {
      if (step.kind === 'seed-recovery') await admin.recoverPoolSeed(requestId, { side: step.side });
      else await admin.withdrawPoolProposal(requestId);
    } finally {
      onChange();
    }
  });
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
                onClick={() => void closing.perform({ kind: 'seed-recovery', side })}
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
            onClick={() => void closing.perform({ kind: 'proposal-withdrawal' })}
          >
            Withdraw proposal
          </Button>
        </>
      )}
      {(lastStep?.kind === 'seed-recovery' ? seed[lastStep.side] !== 'recovered' : canWithdrawProposal) && (
        <ErrorBanner
          error={closing.error}
          title={lastStep?.kind === 'seed-recovery' ? 'Could not recover the seed' : 'Could not withdraw the proposal'}
        />
      )}
    </div>
  );
}

/** Authorizes an unpublished proposal again under its request ID, which resumes where the last call stopped. */
function ResumeProposal({ admin, proposal, onChange }: { admin: Admin; proposal: PoolProposal; onChange: () => void }) {
  const resume = useAction(async () => {
    const { requestId, operator, dvv, factoryCid, registryCid, settlementDeadline, base, quote, feeBps } = proposal;
    const terms = { operator, dvv, factoryCid, registryCid, settlementDeadline, base, quote, feeBps };
    try {
      await admin.authorizePoolProposal(requestId, terms);
    } finally {
      onChange();
    }
  });
  return (
    <div className="grid gap-2">
      <p className="text-sm">
        The last attempt stopped before Canton confirmed the proposal. Resume it to finish funding and publishing.
      </p>
      <LoadingButton className="justify-self-start" loading={resume.pending} onClick={() => void resume.perform()}>
        Resume proposal
      </LoadingButton>
      <ErrorBanner error={resume.error} title="Could not confirm the proposal" />
    </div>
  );
}

export function PoolProposals({ admin, pools }: { admin: Admin; pools: readonly PoolSummary[] }) {
  const [creating, setCreating] = useState(false);
  const proposals = useAsync((signal) => admin.listPoolProposals({ signal }), { pollWhile: () => true });

  function onNewPool() {
    setCreating(true);
  }

  function onClose() {
    setCreating(false);
  }

  return (
    <section className="grid gap-4">
      <div className="flex items-center justify-between">
        <h2>Pool proposals</h2>
        {!creating && <Button onClick={onNewPool}>New pool</Button>}
      </div>
      {creating && (
        <NewPool admin={admin} pools={pools} onClose={onClose} onChange={proposals.reload} proposals={proposals.data} />
      )}
      <ErrorBanner error={proposals.error} title={proposalLoadError} onRetry={proposals.reload} />
      {/* A failed refresh keeps the last list, so a recovery in progress stays on screen. */}
      {proposals.data?.map((proposal) => (
        <Card key={proposal.requestId} className="pool-catalogue-card">
          <h3>{`${proposal.base.id}/${proposal.quote.id} · ${proposalStatusLabels[proposal.status]}`}</h3>
          <ProposalTerms terms={proposal} />
          {proposal.status === 'UNPUBLISHED' && (
            <ResumeProposal admin={admin} proposal={proposal} onChange={proposals.reload} />
          )}
          {proposal.seed && (
            <ProposalSeed admin={admin} proposal={proposal} seed={proposal.seed} onChange={proposals.reload} />
          )}
        </Card>
      ))}
    </section>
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
  return <p className="text-sm">{formatTimeLeft(untilMs - now)} left to accept.</p>;
}

function ProposalReview({
  proposal,
  reviewing,
  onReview,
  onAccept,
}: {
  proposal: PoolProposalReview;
  reviewing: boolean;
  onReview: (decision?: PoolProposalDecision) => void;
  onAccept: (decision: PoolProposalDecision) => Promise<void>;
}) {
  const { proposalCid, reviewId, reviewUntilMs } = proposal;
  const decision = reviewId ? { proposalCid, reviewId } : undefined;
  const [accepted, setAccepted] = useState(false);
  const expired = useTimeReached(reviewUntilMs);
  const accept = useAction(async () => {
    if (!decision || Date.now() >= reviewUntilMs) return;
    await onAccept(decision);
    setAccepted(true);
  });
  function onToggleReview() {
    accept.clearError();
    onReview(reviewing ? undefined : decision);
  }

  if (accepted) return null;
  return (
    <Card className="pool-catalogue-card">
      <h3>{`${proposal.base.id}/${proposal.quote.id}`}</h3>
      <ProposalTerms terms={proposal} provider={proposal.provider} />
      {expired ? (
        <p role="status">{reviewClosed}</p>
      ) : !decision ? (
        <p>Read only. Acceptance is unavailable for this proposal.</p>
      ) : !reviewing ? (
        <Button onClick={onToggleReview}>Review proposal</Button>
      ) : (
        <>
          <p className="text-sm">{seedLockNotice}</p>
          <ReviewCountdown untilMs={reviewUntilMs} />
          <div className="flex flex-wrap gap-2">
            <Button variant="outline" disabled={accept.pending} onClick={onToggleReview}>
              Cancel
            </Button>
            <LoadingButton loading={accept.pending} onClick={() => void accept.perform()}>
              Accept and create pool
            </LoadingButton>
          </div>
        </>
      )}
      <ErrorBanner error={accept.error} title="Could not confirm pool creation" />
    </Card>
  );
}

export function PoolProposalReviews({
  governance,
  onCreated,
}: {
  governance: DexClient['governance'];
  onCreated: (poolId: string) => void;
}) {
  const reviews = useAsync((signal) => governance.listPoolProposalReviews({ signal }), { pollWhile: () => true });
  const [selected, setSelected] = useState<PoolProposalDecision>();
  // A failed refresh keeps the last list and the review in progress.
  const rows = reviews.data;
  const current =
    selected && rows?.find((row) => row.proposalCid === selected.proposalCid && row.reviewId === selected.reviewId);
  if (selected && rows && !current) setSelected(undefined);

  async function onAccept(decision: PoolProposalDecision) {
    try {
      const { poolId } = await governance.acceptPoolProposal(decision);
      onCreated(poolId);
    } finally {
      setSelected((active) => (active === selected ? undefined : active));
      reviews.reload();
    }
  }

  return (
    <section className="grid gap-4">
      <h2>Pending pool proposals</h2>
      <ErrorBanner error={reviews.error} title={proposalLoadError} onRetry={reviews.reload} />
      {rows?.length === 0 && <p>No pending proposals.</p>}
      {rows?.map((proposal) => (
        <ProposalReview
          key={proposal.proposalCid}
          proposal={proposal}
          reviewing={current === proposal}
          onReview={setSelected}
          onAccept={onAccept}
        />
      ))}
    </section>
  );
}
