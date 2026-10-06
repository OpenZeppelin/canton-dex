import { Banner } from '@openzeppelin/ui-components';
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
import { Disclosure } from '../../ui/Disclosure';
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
  const needsAttention = proposal.status === 'CREATED' && proposal.error !== null && !proposal.decisionPending;
  const pending = proposal.decisionPending || proposal.status === 'SUBMITTING' || proposal.status === 'UNRESOLVED';
  const label = finishing ? 'Finishing acceptance' : needsAttention ? 'Acceptance needs attention' :
    proposal.decisionPending ? 'Confirming decision' : poolProposalStatusLabels[proposal.status];
  return (
    <article aria-label={`Pool proposal ${proposal.name}`} data-slot="proposal-row" className="flex flex-col gap-3 rounded-md border px-4 py-3.5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <span className="text-[0.9375rem] font-semibold">{proposal.name}</span>
          <PoolPair terms={proposal.settings} name={proposal.name} />
        </div>
        <div className="flex items-center gap-3">
          <StatusBadge
            tone={pending ? 'progress' : needsAttention ? 'warning' : poolProposalStatusTones[proposal.status]}
            dot={pending}
            label={label}
          />
          {actions}
        </div>
      </div>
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
      <Disclosure summary="Details">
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
      </Disclosure>
    </article>
  );
}
