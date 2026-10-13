import { Accordion, AccordionContent, AccordionItem, AccordionTrigger, Banner } from '@openzeppelin/ui-components';
import type { ReactNode } from 'react';
import type { PoolProposalRecord, PoolProposalTerms } from '../../lib/api/types';
import { formatDateTime, formatFeeBps, poolProposalStatusLabels, poolProposalStatusTones } from '../../lib/labels';
import { StatusBadge } from '../../ui/Badge';
import { DataList } from '../../ui/Card';
import { CopyField } from '../../ui/CopyField';
import { Mono } from '../../ui/Mono';
import { Disclosure } from '../../ui/Disclosure';
import { TokenPair } from '../../ui/TokenLogo';
import './pools.css';

export function isOpenPoolProposal(proposal: PoolProposalRecord): boolean {
  return proposal.status === 'PENDING' || hasPendingPoolProposalOperation(proposal);
}

export function hasPendingPoolProposalOperation(proposal: PoolProposalRecord): boolean {
  return proposal.status === 'SUBMITTING' || proposal.status === 'UNRESOLVED' || proposal.decisionPending;
}

export function poolProposalNeedsAttention(proposal: PoolProposalRecord): boolean {
  return proposal.status === 'FAILED' || (proposal.error !== null && !isOpenPoolProposal(proposal));
}

export function PoolPair({ terms, name }: { terms: PoolProposalTerms; name: string }) {
  const pair = `${terms.baseInstrumentId.id} / ${terms.quoteInstrumentId.id}`;
  if (pair === name) return null;
  return <p className="text-muted-foreground text-xs font-mono">{pair}</p>;
}

export function poolAuthorities(terms: PoolProposalTerms) {
  return [
    { label: 'Base admin', value: <Mono>{terms.baseInstrumentId.admin}</Mono> },
    {
      label: 'Quote admin',
      value: <Mono>{terms.quoteInstrumentId.admin}</Mono>,
    },
    { label: 'DVV', value: <Mono>{terms.dvv}</Mono> },
  ];
}

export function PoolProposalCard({
  proposal,
  authority = false,
  summary,
  actions,
  children,
}: {
  proposal: PoolProposalRecord;
  authority?: boolean;
  summary?: ReactNode;
  actions?: ReactNode;
  children?: ReactNode;
}) {
  const finishing = proposal.status === 'CREATED' && proposal.decisionPending;
  const pending = hasPendingPoolProposalOperation(proposal);
  const needsAttention = proposal.error !== null && !pending && proposal.status !== 'FAILED';
  let label = poolProposalStatusLabels[proposal.status];
  if (authority && proposal.status === 'PENDING') label = 'Awaiting your decision';
  if (authority && proposal.status === 'REJECTED') label = 'Rejected';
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
        <AccordionItem value={proposal.proposalId} className="mb-0 overflow-hidden rounded-lg">
          <AccordionTrigger className="px-6 py-5 text-left hover:no-underline">
            <span className="pool-proposal-summary min-w-0 flex-1 pr-2">
              <span>
                <TokenPair
                  tokens={[proposal.settings.baseInstrumentId, proposal.settings.quoteInstrumentId].map(
                    (instrument) => ({
                      symbol: instrument.id,
                      seed: `${instrument.admin}:${instrument.id}`,
                    }),
                  )}
                />
                <span className="min-w-0">
                  <span className="block text-base font-semibold break-words">{proposal.name}</span>
                  <span className="text-muted-foreground mt-1 block text-xs font-normal">
                    {pair !== proposal.name ? `${pair} · ` : ''}
                    {formatFeeBps(proposal.settings.feeBps)} fee
                  </span>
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
            <div className="pool-proposal-content">
              {summary === undefined ? (
                <DataList
                  variant="summary"
                  items={[
                    { label: 'Proposer', value: proposal.proposedBy },
                    { label: 'Pool type', value: 'Constant product' },
                    {
                      label: 'Fee',
                      value: formatFeeBps(proposal.settings.feeBps),
                    },
                  ]}
                />
              ) : (
                summary
              )}
              {proposal.error ? (
                <Banner variant={proposal.status === 'FAILED' ? 'error' : 'warning'} size="compact" dismissible={false}>
                  {proposal.error}
                </Banner>
              ) : null}
              {children}
              {actions ? <div className="pool-proposal-actions">{actions}</div> : null}
              <Disclosure summary="Proposal details">
                <DataList
                  items={[
                    {
                      label: 'Proposed',
                      value: formatDateTime(proposal.createdAt),
                    },
                    {
                      label: 'Updated',
                      value: formatDateTime(proposal.updatedAt),
                    },
                    {
                      label: 'Factory',
                      value: <Mono>{proposal.factoryId}</Mono>,
                    },
                    ...poolAuthorities(proposal.settings),
                  ]}
                />
                <CopyField label="Proposal ID" value={proposal.proposalId} />
                {proposal.proposalCid ? <CopyField label="Proposal contract" value={proposal.proposalCid} /> : null}
                {proposal.poolId ? <CopyField label="Pool" value={proposal.poolId} /> : null}
                {proposal.updateId ? <CopyField label="Ledger update" value={proposal.updateId} /> : null}
              </Disclosure>
            </div>
          </AccordionContent>
        </AccordionItem>
      </Accordion>
    </article>
  );
}
