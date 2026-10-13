import { Banner, LoadingButton as Button } from '@openzeppelin/ui-components';
import { useEffect, useId, useRef, useState } from 'react';
import { useDexClient } from '../../app/runtime';
import { pollingInterval } from '../../app/polling';
import { useAction, useAsync, useLive } from '../../app/useAsync';
import type { PoolProposalDecision, PoolProposalRecord } from '../../lib/api/types';
import { formatExact, isLedgerDecimal, parseDecimal } from '../../lib/decimal';
import { TextControl } from '../../ui/Field';
import { Card, CardHeader, DataList } from '../../ui/Card';
import { FlowSteps } from '../../ui/FlowSteps';
import { PageHeader } from '../../ui/PageHeader';
import { AsyncSection, EmptyState } from '../../ui/States';
import { hasPendingPoolProposalOperation, isOpenPoolProposal, PoolProposalCard } from './PoolProposalCard';
import { PoolSetupSummary } from './PoolSetupSummary';
import './pools.css';

export function NewPoolProposals() {
  const client = useDexClient();
  const proposals = useAsync((signal) => client.governance.listPoolProposals({ signal }), [client], {
    pollWhile: () => true,
    intervalMs: (list) => pollingInterval(list?.some(hasPendingPoolProposalOperation) ?? false),
  });
  const [all, setAll] = useState(false);
  const [completedDecision, setCompletedDecision] = useState(0);
  const decisionFocus = useRef<{ proposalId: string; row: HTMLElement } | null>(null);

  useEffect(() => {
    const origin = decisionFocus.current;
    if (!origin || !proposals.data) return;
    const active = document.activeElement;
    if (active && active !== document.body && active.isConnected && !origin.row.contains(active)) {
      decisionFocus.current = null;
      return;
    }
    const proposal = proposals.data.find((item) => item.proposalId === origin.proposalId);
    if (proposal && (all || isOpenPoolProposal(proposal))) {
      if (proposal.status === 'PENDING' && !proposal.decisionPending) return;
      if (active === document.body || !active?.isConnected) {
        origin.row.querySelector<HTMLButtonElement>('button[aria-expanded]')?.focus();
      }
      if (!isOpenPoolProposal(proposal)) decisionFocus.current = null;
      return;
    }
    decisionFocus.current = null;
    setCompletedDecision((value) => value + 1);
  }, [proposals.data, all]);

  return (
    <div className="pools-page fade-in">
      <PageHeader
        focusKey={completedDecision}
        title="New pool proposals"
        description="Review the proposed pair and fee, then set the pool's initial price."
      />
      <section className="pool-catalogue-section" aria-label="Proposals">
        <div className="pool-collection-toolbar">
          <div className="pool-segments" role="group" aria-label="Proposal filter">
            <Button size="sm" variant="ghost" aria-pressed={!all} onClick={() => setAll(false)}>
              Open
            </Button>
            <Button size="sm" variant="ghost" aria-pressed={all} onClick={() => setAll(true)}>
              All
            </Button>
          </div>
          <span className="text-muted-foreground text-xs">
            {proposals.data ? `${proposals.data.filter(isOpenPoolProposal).length} open` : 'Pool proposals'}
          </span>
        </div>
        <AsyncSection result={proposals} label="Loading pool proposals" rows={3}>
          {(list) => {
            const shown = all ? list : list.filter(isOpenPoolProposal);
            return (
              <div className="pool-proposal-rows">
                {shown.length === 0 ? (
                  <EmptyState title={all ? 'No pool proposals' : 'No new pool proposals'} />
                ) : (
                  shown.map((proposal) => (
                    <PoolReview
                      key={proposal.proposalId}
                      proposal={proposal}
                      onDecisionStarted={(row) => {
                        if (row.contains(document.activeElement)) {
                          decisionFocus.current = { proposalId: proposal.proposalId, row };
                        }
                      }}
                      onChanged={proposals.reload}
                    />
                  ))
                )}
              </div>
            );
          }}
        </AsyncSection>
      </section>
    </div>
  );
}

function PoolReview({
  proposal,
  onDecisionStarted,
  onChanged,
}: {
  proposal: PoolProposalRecord;
  onDecisionStarted: (row: HTMLElement) => void;
  onChanged: () => void;
}) {
  const client = useDexClient();
  const live = useLive();
  const [price, setPrice] = useState('');
  const [reviewed, setReviewed] = useState<PoolProposalDecision>();
  const reasonId = useId();
  const locked = useRef(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const decision = useAction((input: PoolProposalDecision) =>
    client.governance.decidePoolProposal(proposal.proposalId, input),
  );
  const ratio = price.trim();
  const valid = isLedgerDecimal(ratio) && (parseDecimal(ratio)?.units ?? 0n) > 0n;
  const actionable = proposal.status === 'PENDING' && !proposal.decisionPending;
  const stage = reviewed?.action ?? 'configure';
  const previousStage = useRef(stage);
  useEffect(() => {
    if (previousStage.current === stage) return;
    previousStage.current = stage;
    if (!heading.current?.closest('[hidden]')) heading.current?.focus();
  }, [stage]);
  useEffect(() => {
    if (!actionable) setReviewed(undefined);
  }, [actionable]);

  async function decide(input: PoolProposalDecision) {
    if (locked.current || !actionable) return;
    locked.current = true;
    // Notification refresh can remove this row before the response returns.
    const row = heading.current?.closest<HTMLElement>('article');
    if (row) onDecisionStarted(row);
    try {
      await decision.perform(input);
      if (live()) onChanged();
    } finally {
      locked.current = false;
    }
  }

  return (
    <PoolProposalCard proposal={proposal} authority summary={null}>
      {decision.error ? (
        <Banner variant="error" size="compact" dismissible={false}>
          {decision.error.message}
        </Banner>
      ) : null}
      <div className="pool-flow-layout pool-decision-layout">
        <PoolSetupSummary
          name={proposal.name}
          base={proposal.settings.baseInstrumentId}
          quote={proposal.settings.quoteInstrumentId}
          feeBps={proposal.settings.feeBps}
          proposedBy={proposal.proposedBy}
          initialRatio={
            reviewed?.action === 'accept' ? reviewed.initialRatio : reviewed ? undefined : valid ? ratio : undefined
          }
        >
          <p>Review the operator's settings and decide whether to create the pool.</p>
        </PoolSetupSummary>
        {actionable ? (
          <Card className="pool-decision-form">
            <CardHeader
              title={
                reviewed ? (reviewed.action === 'accept' ? 'Review acceptance' : 'Review rejection') : 'Pool decision'
              }
              titleRef={heading}
              titleTabIndex={-1}
            />
            <form
              key={reviewed ? 'review' : 'configure'}
              className="flex flex-col gap-5"
              onSubmit={(event) => {
                event.preventDefault();
                if (reviewed) void decide(reviewed);
                else if (valid) {
                  decision.clearError();
                  setReviewed({ action: 'accept', initialRatio: ratio });
                }
              }}
            >
              <FlowSteps label="Decision progress" steps={['Configure', 'Review']} stage={reviewed ? 1 : 0} />
              {reviewed ? (
                <>
                  <DataList
                    items={[
                      {
                        label: 'Decision',
                        value: reviewed.action === 'accept' ? 'Accept proposal' : 'Reject proposal',
                      },
                      { label: 'Pool name', value: proposal.name },
                      ...(reviewed.action === 'accept'
                        ? [
                            {
                              label: 'Initial price',
                              value: `${formatExact(reviewed.initialRatio)} ${proposal.settings.quoteInstrumentId.id} per ${proposal.settings.baseInstrumentId.id}`,
                            },
                          ]
                        : []),
                    ]}
                  />
                  <p className="pool-context-note">
                    {reviewed.action === 'accept'
                      ? 'Acceptance creates an empty pool at this price. Traders can then add liquidity.'
                      : 'Rejection closes this proposal.'}
                  </p>
                  <div className="pool-proposal-actions">
                    <Button
                      type="submit"
                      loading={decision.pending}
                      disabled={decision.pending}
                      onClick={(event) => {
                        // The second click that opened this review must not confirm it.
                        if (event.detail > 1) event.preventDefault();
                      }}
                    >
                      {reviewed.action === 'accept' ? 'Confirm acceptance' : 'Confirm rejection'}
                    </Button>
                    <Button
                      type="button"
                      variant="ghost"
                      disabled={decision.pending}
                      onClick={() => {
                        decision.clearError();
                        setReviewed(undefined);
                      }}
                    >
                      Edit decision
                    </Button>
                  </div>
                </>
              ) : (
                <>
                  <p className="pool-context-note">Set the initial price to accept this proposal, or reject it.</p>
                  <TextControl
                    label="Initial price"
                    hint={`${proposal.settings.quoteInstrumentId.id} per ${proposal.settings.baseInstrumentId.id}`}
                    inputMode="decimal"
                    value={price}
                    disabled={decision.pending}
                    error={
                      ratio !== '' && !valid ? 'Enter a positive decimal with up to 10 decimal places.' : undefined
                    }
                    onChange={(event) => setPrice(event.target.value)}
                  />
                  <div className="pool-proposal-actions">
                    <Button
                      type="submit"
                      loading={decision.pending}
                      disabled={decision.pending || !valid}
                      aria-describedby={!valid ? reasonId : undefined}
                    >
                      Accept
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      disabled={decision.pending}
                      onClick={() => {
                        decision.clearError();
                        setReviewed({ action: 'reject' });
                      }}
                    >
                      Reject
                    </Button>
                  </div>
                  {!valid ? (
                    <p id={reasonId} className="basis-full text-muted-foreground text-xs">
                      Enter a valid initial price to accept.
                    </p>
                  ) : null}
                </>
              )}
            </form>
          </Card>
        ) : null}
      </div>
    </PoolProposalCard>
  );
}
