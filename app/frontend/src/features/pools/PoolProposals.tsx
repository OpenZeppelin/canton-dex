import type {
  DexClient,
  PoolProposalDecision,
  PoolProposalOptions,
  PoolProposalReview,
  PoolProposalTerms,
} from '@canton-dex/client';
import {
  calculateLiquidityRatio,
  DAML_DECIMAL_PLACES,
  getPoolProposalError,
  isSameAmount,
  unitsToDecimal,
} from '@canton-dex/shared';
import { Button, Card, Input, LoadingButton } from '@openzeppelin/ui-components';
import { useEffect, useState, type SubmitEvent } from 'react';
import { ErrorBanner, useAction, useAsync } from '../../app/async';
import { LocalTime } from '../../app/LocalTime';
import { DefinitionList } from './DefinitionList';
import { formatTolerance } from './helpers';
import { useTimeReached } from './useTimeReached';

type Admin = DexClient['admin'];

const seedLock = 'If the DVV accepts, both amounts stay locked permanently. The provider receives no LP tokens.';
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
        ['Base', `${base.amount} ${base.id}`],
        ['Base admin', base.admin],
        ['Quote', `${quote.amount} ${quote.id}`],
        ['Quote admin', quote.admin],
        ['Price (rounded down)', `${shownPrice} ${quote.id} per ${base.id}`],
        ['Fee', `${String(feeBps)} bps (${formatTolerance(feeBps)})`],
        [otherProvider ? 'Operator' : 'Operator (provider)', operator],
        ...(otherProvider ? [['Provider', provider] as const] : []),
        ['Settlement deadline', <LocalTime time={settlementDeadline} />],
      ]}
    />
  );
}

function NewPool({ admin, onClose, onProposed }: { admin: Admin; onClose: () => void; onProposed: () => void }) {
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
    await admin.authorizePoolProposal(review.requestId, review.terms);
    onProposed();
    onClose();
  });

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
          <fieldset disabled={check.pending} className="grid gap-4 sm:grid-cols-2">
            {['Base', 'Quote'].map((side) => (
              <div key={side} className="liquidity-amount-panel">
                <label className="grid gap-2 text-sm">
                  {side} token
                  <select name={side} className="h-10 rounded-md border bg-background px-3" required defaultValue="">
                    <option value="" disabled>
                      Choose a token
                    </option>
                    {options.data?.tokens.map(({ id }) => (
                      <option key={id} value={id}>
                        {id}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="grid gap-2 text-sm">
                  {side} amount
                  <Input name={`${side}Amount`} required inputMode="decimal" placeholder="0.00" />
                </label>
              </div>
            ))}
            <label className="grid gap-2 text-sm">
              Fee (bps)
              <Input name="feeBps" type="number" required defaultValue="30" />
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
            Funding happens before submission. If it fails, you can withdraw any locked funds only after the deadline.{' '}
            {seedLock}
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

export function PoolProposals({ admin }: { admin: Admin }) {
  const [creating, setCreating] = useState(false);
  const proposals = useAsync((signal) => admin.listPoolProposals({ signal }), {
    pollWhile: (rows) => rows.some(({ status }) => status === 'PENDING'),
  });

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
      {creating && <NewPool admin={admin} onClose={onClose} onProposed={proposals.reload} />}
      <ErrorBanner error={proposals.error} title={proposalLoadError} onRetry={proposals.reload} />
      {!proposals.error &&
        proposals.data?.map((proposal) => (
          <Card key={proposal.requestId} className="pool-catalogue-card">
            <h3>{`${proposal.base.id}/${proposal.quote.id} · ${proposal.status}`}</h3>
            <ProposalTerms terms={proposal} />
          </Card>
        ))}
    </section>
  );
}

const SECOND_MS = 1_000;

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
  return <p className="text-sm">{Math.ceil((untilMs - now) / SECOND_MS)} s left to accept.</p>;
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
          <p className="text-sm">{seedLock}</p>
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
  const rows = reviews.error ? undefined : reviews.data;
  const current =
    selected && rows?.find((row) => row.proposalCid === selected.proposalCid && row.reviewId === selected.reviewId);
  if (selected && !current) setSelected(undefined);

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
