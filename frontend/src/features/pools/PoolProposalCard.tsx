import { Accordion, AccordionContent, AccordionItem, AccordionTrigger, Banner } from '@openzeppelin/ui-components';
import type { ReactNode } from 'react';
import type { PoolProposalRecord, PoolProposalTerms } from '../../lib/api/types';
import {
  formatDateTime,
  formatFeeBps,
  poolProposalStatusLabels,
  poolProposalStatusTones,
} from '../../lib/labels';
import { StatusBadge } from '../../ui/Badge';
import { DataList } from '../../ui/Card';
import { CopyField } from '../../ui/CopyField';
import { Mono } from '../../ui/Mono';

export function isOpenPoolProposal(proposal: PoolProposalRecord): boolean {
  return proposal.status === 'SUBMITTING' || proposal.status === 'PENDING' ||
    proposal.status === 'UNRESOLVED' || proposal.decisionPending;
}

export function PoolPair({ terms, name }: { terms: PoolProposalTerms; name: string }) {
  const pair = `${terms.baseInstrumentId.id} / ${terms.quoteInstrumentId.id}`;
  if (pair === name) return null;
  return <p className="text-muted-foreground text-xs font-mono">{pair}</p>;
}

export function poolAuthorities(terms: PoolProposalTerms) {
  return [
    { label: 'Base admin', value: <Mono>{terms.baseInstrumentId.admin}</Mono> },
    { label: 'Quote admin', value: <Mono>{terms.quoteInstrumentId.admin}</Mono> },
    { label: 'DVV', value: <Mono>{terms.dvv}</Mono> },
  ];
}

export function PoolProposalCard({
  proposal,
  actions,
  children,
}: {
  proposal: PoolProposalRecord;
  actions?: ReactNode;
  children?: ReactNode;
}) {
  const finishing = proposal.status === 'CREATED' && proposal.decisionPending;
  const pending = proposal.decisionPending || proposal.status === 'SUBMITTING' || proposal.status === 'UNRESOLVED';
  const needsAttention = proposal.error !== null && !pending && proposal.status !== 'FAILED';
  let label = poolProposalStatusLabels[proposal.status];
  if (finishing) {
    label = 'Finishing acceptance';
  } else if (needsAttention) {
    label = proposal.status === 'CREATED' ? 'Acceptance needs attention' : 'Needs attention';
  } else if (proposal.decisionPending) {
    label = 'Confirming decision';
  }
  const pair = `${proposal.settings.baseInstrumentId.id} / ${proposal.settings.quoteInstrumentId.id}`;
  return (
    <article aria-label={`Pool proposal ${proposal.name}`} data-slot="proposal-row">
      <Accordion type="single" collapsible variant="card">
        <AccordionItem value={proposal.proposalId} className="mb-0 overflow-hidden rounded-md">
          <AccordionTrigger className="px-4 py-3.5 text-left hover:no-underline">
            <span className="flex min-w-0 flex-1 items-center justify-between gap-4 pr-2">
              <span className="min-w-0">
                <span className="block text-[0.9375rem] font-semibold">{proposal.name}</span>
                <span className="text-muted-foreground mt-0.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs font-normal">
                  {pair !== proposal.name ? <span className="font-mono">{pair}</span> : null}
                  <span>Proposed by {proposal.proposedBy}</span>
                </span>
              </span>
              <StatusBadge
                tone={pending ? 'progress' : needsAttention ? 'warning' : poolProposalStatusTones[proposal.status]}
                dot={pending}
                label={label}
              />
            </span>
          </AccordionTrigger>
          <AccordionContent>
            <div className="flex flex-col gap-4 border-t px-4 pt-4">
              <DataList
                variant="summary"
                items={[
                  { label: 'Proposer', value: proposal.proposedBy },
                  { label: 'Pool type', value: 'Constant product' },
                  { label: 'Fee', value: formatFeeBps(proposal.settings.feeBps) },
                ]}
              />
              {proposal.error ? (
                <Banner variant={proposal.status === 'FAILED' ? 'error' : 'warning'} size="compact" dismissible={false}>
                  {proposal.error}
                </Banner>
              ) : null}
              {children}
              {actions ? <div className="flex justify-end">{actions}</div> : null}
              <div className="flex flex-col gap-2 border-t pt-4 text-xs">
                <DataList
                  items={[
                    { label: 'Proposed', value: formatDateTime(proposal.createdAt) },
                    { label: 'Updated', value: formatDateTime(proposal.updatedAt) },
                    { label: 'Factory', value: <Mono>{proposal.factoryId}</Mono> },
                    ...poolAuthorities(proposal.settings),
                  ]}
                />
                <CopyField label="Proposal ID" value={proposal.proposalId} />
                {proposal.proposalCid ? <CopyField label="Proposal contract" value={proposal.proposalCid} /> : null}
                {proposal.poolId ? <CopyField label="Pool" value={proposal.poolId} /> : null}
                {proposal.updateId ? <CopyField label="Ledger update" value={proposal.updateId} /> : null}
              </div>
            </div>
          </AccordionContent>
        </AccordionItem>
      </Accordion>
    </article>
  );
}
