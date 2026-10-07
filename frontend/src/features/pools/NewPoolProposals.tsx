import { Banner, CardContent, LoadingButton as Button } from '@openzeppelin/ui-components';
import { useId, useRef, useState } from 'react';
import { useDexClient } from '../../app/runtime';
import { useAction, useAsync, useLive } from '../../app/useAsync';
import type { PoolProposalDecision, PoolProposalRecord } from '../../lib/api/types';
import { isLedgerDecimal, parseDecimal } from '../../lib/decimal';
import { Card, CardHeader } from '../../ui/Card';
import { TextControl } from '../../ui/Field';
import { PageHeader } from '../../ui/PageHeader';
import { AsyncSection, EmptyState } from '../../ui/States';
import { isOpenPoolProposal, PoolProposalCard } from './PoolProposalCard';

export function NewPoolProposals() {
  const client = useDexClient();
  const proposals = useAsync((signal) => client.governance.listPoolProposals({ signal }), [client], {
    pollWhile: () => true,
  });
  const [all, setAll] = useState(false);

  return (
    <div className="flex flex-col gap-6 fade-in">
      <PageHeader title="New pool proposals" />
      <Card>
        <CardHeader
          title="Proposals"
          actions={
            <div className="inline-flex gap-1">
              <Button size="sm" variant="ghost" aria-pressed={!all} onClick={() => setAll(false)}>Open</Button>
              <Button size="sm" variant="ghost" aria-pressed={all} onClick={() => setAll(true)}>All</Button>
            </div>
          }
        />
        <AsyncSection result={proposals} label="Loading pool proposals" rows={3}>
          {(list) => {
            const shown = all ? list : list.filter(isOpenPoolProposal);
            return (
              <CardContent className="flex flex-col gap-3 p-5">
                {shown.length === 0 ? <EmptyState title={all ? 'No pool proposals' : 'No new pool proposals'} /> : shown.map((proposal) => (
                  <PoolReview key={proposal.proposalId} proposal={proposal} onChanged={proposals.reload} />
                ))}
              </CardContent>
            );
          }}
        </AsyncSection>
      </Card>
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
    client.governance.decidePoolProposal(proposal.proposalId, input));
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
      {decision.error ? <Banner variant="error" size="compact" dismissible={false}>{decision.error.message}</Banner> : null}
      {proposal.status === 'PENDING' && !proposal.decisionPending ? (
        <form className="flex flex-wrap items-end gap-3" onSubmit={(event) => {
          event.preventDefault();
          if (valid) void decide({ action: 'accept', initialRatio: ratio });
        }}>
          <div className="min-w-48 flex-1">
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
          <Button
            type="submit"
            loading={decision.pending}
            disabled={decision.pending || !valid}
            aria-describedby={!valid ? reasonId : undefined}
          >Accept</Button>
          <Button type="button" variant="outline" disabled={decision.pending} onClick={() => void decide({ action: 'reject' })}>Reject</Button>
          {!valid ? (
            <p id={reasonId} className="basis-full text-muted-foreground text-xs">Enter a valid initial price to accept.</p>
          ) : null}
        </form>
      ) : null}
    </PoolProposalCard>
  );
}
