import { Banner, LoadingButton as Button } from '@openzeppelin/ui-components';
import { useId, useRef, useState } from 'react';
import { useDexClient } from '../../app/runtime';
import { useAction, useAsync, useLive } from '../../app/useAsync';
import type { PoolProposalDecision, PoolProposalRecord } from '../../lib/api/types';
import { isLedgerDecimal, parseDecimal } from '../../lib/decimal';
import { TextControl } from '../../ui/Field';
import { PageHeader } from '../../ui/PageHeader';
import { AsyncSection, EmptyState } from '../../ui/States';
import { isOpenPoolProposal, PoolProposalCard } from './PoolProposalCard';
import './pools.css';

export function NewPoolProposals() {
  const client = useDexClient();
  const proposals = useAsync((signal) => client.governance.listPoolProposals({ signal }), [client], {
    pollWhile: () => true,
  });
  const [all, setAll] = useState(false);

  return (
    <div className="pools-page fade-in">
      <PageHeader title="New pool proposals" />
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
                    <PoolReview key={proposal.proposalId} proposal={proposal} onChanged={proposals.reload} />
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

function PoolReview({ proposal, onChanged }: { proposal: PoolProposalRecord; onChanged: () => void }) {
  const client = useDexClient();
  const live = useLive();
  const [price, setPrice] = useState('');
  const reasonId = useId();
  const locked = useRef(false);
  const decision = useAction((input: PoolProposalDecision) =>
    client.governance.decidePoolProposal(proposal.proposalId, input),
  );
  const ratio = price.trim();
  const valid = isLedgerDecimal(ratio) && (parseDecimal(ratio)?.units ?? 0n) > 0n;

  async function decide(input: PoolProposalDecision) {
    if (locked.current) return;
    locked.current = true;
    try {
      await decision.perform(input);
      if (live()) onChanged();
    } finally {
      locked.current = false;
    }
  }

  return (
    <PoolProposalCard proposal={proposal}>
      {decision.error ? (
        <Banner variant="error" size="compact" dismissible={false}>
          {decision.error.message}
        </Banner>
      ) : null}
      {proposal.status === 'PENDING' && !proposal.decisionPending ? (
        <form
          className="flex flex-col gap-5"
          onSubmit={(event) => {
            event.preventDefault();
            if (valid) void decide({ action: 'accept', initialRatio: ratio });
          }}
        >
          <div>
            <TextControl
              label="Initial price"
              hint={`${proposal.settings.quoteInstrumentId.id} per ${proposal.settings.baseInstrumentId.id}`}
              inputMode="decimal"
              value={price}
              disabled={decision.pending}
              error={ratio !== '' && !valid ? 'Enter a positive decimal with up to 10 decimal places.' : undefined}
              onChange={(event) => setPrice(event.target.value)}
            />
          </div>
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
              onClick={() => void decide({ action: 'reject' })}
            >
              Reject
            </Button>
          </div>
          {!valid ? (
            <p id={reasonId} className="basis-full text-muted-foreground text-xs">
              Enter a valid initial price to accept.
            </p>
          ) : null}
        </form>
      ) : null}
    </PoolProposalCard>
  );
}
