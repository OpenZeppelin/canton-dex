import {
  Banner,
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  Input,
  Label,
  LoadingButton,
} from '@openzeppelin/ui-components';
import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { useDexClient } from '../../app/runtime';
import { pollingInterval } from '../../app/polling';
import { useAction, useAsync } from '../../app/useAsync';
import type { PoolDetail, PoolProposalRecord } from '../../lib/api/types';
import { Card } from '../../ui/Card';
import { AsyncSection, EmptyState } from '../../ui/States';
import { PageHeader } from '../../ui/PageHeader';
import { TokenPair } from '../../ui/TokenLogo';
import { PoolContracts, PoolDetails, PoolReserves } from './PoolDetails';
import { PoolProposalForm } from './PoolProposalForm';
import { PoolPauseStatus } from './PoolStatus';
import {
  hasPendingPoolProposalOperation,
  isOpenPoolProposal,
  PoolPair,
  PoolProposalCard,
  poolProposalNeedsAttention,
} from './PoolProposalCard';
import './pools.css';

type Filter = 'open' | 'created' | 'attention' | 'all';
const FILTERS: { id: Filter; label: string }[] = [
  { id: 'open', label: 'Open' },
  { id: 'created', label: 'Created' },
  { id: 'attention', label: 'Attention' },
  { id: 'all', label: 'All' },
];

function matchesFilter(proposal: PoolProposalRecord, filter: Filter): boolean {
  if (filter === 'all') return true;
  if (filter === 'created') return proposal.status === 'CREATED' && !proposal.decisionPending;
  if (filter === 'attention') return poolProposalNeedsAttention(proposal);
  return isOpenPoolProposal(proposal);
}

export function VenuePools({
  renderPoolMarket,
}: {
  renderPoolMarket?: (poolId: string, initialPrice?: string) => ReactNode;
}) {
  const client = useDexClient();
  const [creating, setCreating] = useState(false);
  const proposals = useAsync((signal) => client.admin.listPoolProposals({ signal }), [client], {
    enabled: !creating,
    pollWhile: () => true,
    intervalMs: (list) => pollingInterval(list?.some(hasPendingPoolProposalOperation) ?? false),
  });
  const pools = useAsync((signal) => client.admin.listPools({ signal }), [client], {
    enabled: !creating,
    pollWhile: () => true,
  });
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState<Filter>('open');
  const searchId = useId();

  // Refresh once for each new set of accepted pools, without waiting for the next poll.
  const acceptedKey = (proposals.data ?? [])
    .filter(
      (proposal) =>
        proposal.status === 'CREATED' &&
        !proposal.decisionPending &&
        proposal.error === null &&
        proposal.poolId !== null,
    )
    .map((proposal) => proposal.poolId)
    .join(',');
  const asked = useRef<string | null>(null);
  const reloadPools = pools.reload;
  const knownPools = pools.data;
  useEffect(() => {
    if (!knownPools || acceptedKey === asked.current) return;
    asked.current = acceptedKey;
    const known = new Set(knownPools.map((pool) => pool.poolId));
    if (acceptedKey.split(',').some((poolId) => poolId !== '' && !known.has(poolId))) reloadPools();
  }, [acceptedKey, knownPools, reloadPools]);

  if (creating)
    return (
      <div className="pools-page fade-in">
        <PageHeader
          autoFocus
          focusKey={creating ? 'create-pool' : 'pools'}
          title="New pool proposal"
          back={{ label: 'Pools', onClick: () => setCreating(false) }}
          description="Propose a token pair and fee for the DVV to review."
        />
        <PoolProposalForm onClose={() => setCreating(false)} onProposed={() => setCreating(false)} />
      </div>
    );

  return (
    <div className="pools-page fade-in">
      <PageHeader
        autoFocus
        focusKey={creating ? 'create-pool' : 'pools'}
        title="Pools"
        actions={
          <Button onClick={() => setCreating(true)}>
            Create pool <span aria-hidden="true">+</span>
          </Button>
        }
      />
      <section className="pool-catalogue-section" aria-labelledby="venue-live-pools">
        <div className="pool-section-heading">
          <h2 id="venue-live-pools">Live pools</h2>
          <div className="pool-search">
            <Label className="sr-only" htmlFor={searchId}>
              Search pools
            </Label>
            <Input
              id={searchId}
              type="search"
              placeholder="Search pools"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
            />
          </div>
        </div>
        <AsyncSection result={pools} label="Loading pools" rows={2} empty={<EmptyState title="No pools yet" />}>
          {(list) => (
            <PoolGrid
              renderPoolMarket={renderPoolMarket}
              pools={list.filter((pool) => {
                const needle = search.trim().toLowerCase();
                return (
                  !needle ||
                  [pool.name, pool.poolId, pool.settings.baseInstrumentId.id, pool.settings.quoteInstrumentId.id].some(
                    (value) => value.toLowerCase().includes(needle),
                  )
                );
              })}
            />
          )}
        </AsyncSection>
      </section>
      <section className="pool-catalogue-section" aria-labelledby="venue-proposals">
        <div className="pool-section-heading">
          <h2 id="venue-proposals">Proposals</h2>
          <div className="pool-segments" role="group" aria-label="Proposal filter">
            {FILTERS.map((one) => (
              <Button
                key={one.id}
                variant="ghost"
                size="sm"
                aria-pressed={filter === one.id}
                onClick={() => setFilter(one.id)}
              >
                {one.label}
              </Button>
            ))}
          </div>
        </div>
        <AsyncSection
          result={proposals}
          label="Loading proposals"
          rows={3}
          empty={<EmptyState title="No proposals yet" />}
        >
          {(list) => {
            const shown = list.filter((proposal) => matchesFilter(proposal, filter));
            return shown.length === 0 ? (
              <EmptyState title="No matching proposals" />
            ) : (
              <div className="pool-proposal-rows">
                {shown.map((proposal) => (
                  <ProposalRow key={proposal.proposalId} proposal={proposal} onChanged={proposals.reload} />
                ))}
              </div>
            );
          }}
        </AsyncSection>
      </section>
    </div>
  );
}

function PoolGrid({
  pools,
  renderPoolMarket,
}: {
  pools: PoolDetail[];
  renderPoolMarket?: (poolId: string, initialPrice?: string) => ReactNode;
}) {
  const [selected, setSelected] = useState<string>();
  const poolTrigger = useRef<HTMLButtonElement | null>(null);
  const pool = pools.find((item) => item.poolId === selected);
  if (pools.length === 0) return <EmptyState title="No matching pools" />;
  return (
    <>
      <div className="pool-catalogue-grid">
        {pools.map((item) => (
          <Card key={item.poolId} className="pool-catalogue-card">
            <div className="pool-card-heading">
              <TokenPair
                tokens={[item.settings.baseInstrumentId, item.settings.quoteInstrumentId].map((instrument) => ({
                  symbol: instrument.id,
                  seed: `${instrument.admin}:${instrument.id}`,
                }))}
              />
              <PoolPauseStatus pause={item} compact />
            </div>
            <div>
              <h2>{item.name}</h2>
              <PoolPair terms={item.settings} name={item.name} />
            </div>
            <PoolReserves
              base={item.settings.baseInstrumentId.id}
              quote={item.settings.quoteInstrumentId.id}
              baseReserve={item.settings.baseReserve}
              quoteReserve={item.settings.quoteReserve}
              feeBps={item.settings.feeBps}
              lpTokenSupply={item.settings.lpTokenSupply}
            />
            <Button
              variant="secondary"
              className="pool-open-button"
              aria-label={`View pool ${item.name}`}
              onClick={(event) => {
                poolTrigger.current = event.currentTarget;
                setSelected(item.poolId);
              }}
            >
              View pool <span aria-hidden="true">↗</span>
            </Button>
          </Card>
        ))}
      </div>
      <Dialog
        open={pool !== undefined}
        onOpenChange={(open) => {
          if (!open) setSelected(undefined);
        }}
      >
        <DialogContent
          className={`dx-flow-dialog pool-detail-dialog${renderPoolMarket ? ' pool-detail-market-dialog' : ''}`}
          onCloseAutoFocus={(event) => {
            if (poolTrigger.current?.isConnected) {
              event.preventDefault();
              poolTrigger.current.focus();
            }
          }}
        >
          {pool ? (
            <>
              <DialogHeader>
                <DialogTitle>{pool.name}</DialogTitle>
                <DialogDescription>Pool details and configuration</DialogDescription>
              </DialogHeader>
              <PoolPauseStatus pause={pool} />
              <div className={renderPoolMarket ? 'pool-detail-layout' : undefined}>
                <div className="pool-detail-summary">
                  {renderPoolMarket ? <PoolContracts pool={pool} /> : <PoolDetails pool={pool} />}
                </div>
                {renderPoolMarket ? (
                  <div className="pool-detail-market">{renderPoolMarket(pool.poolId, pool.settings.initialRatio)}</div>
                ) : null}
              </div>
            </>
          ) : null}
        </DialogContent>
      </Dialog>
    </>
  );
}

function ProposalRow({ proposal, onChanged }: { proposal: PoolProposalRecord; onChanged: () => void }) {
  const client = useDexClient();
  const withdraw = useAction(() => client.admin.withdrawPoolProposal(proposal.proposalId));
  return (
    <PoolProposalCard
      proposal={proposal}
      actions={
        proposal.status === 'PENDING' && !proposal.decisionPending ? (
          <LoadingButton
            size="sm"
            variant="secondary"
            loading={withdraw.pending}
            disabled={withdraw.pending}
            onClick={async () => {
              if (await withdraw.perform()) onChanged();
            }}
          >
            Withdraw
          </LoadingButton>
        ) : null
      }
    >
      {withdraw.error ? (
        <Banner variant="error" size="compact" dismissible={false}>
          {withdraw.error.message}
        </Banner>
      ) : null}
    </PoolProposalCard>
  );
}
