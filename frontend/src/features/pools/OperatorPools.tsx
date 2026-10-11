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
import { useId, useRef, useState } from 'react';
import { requireDemoApi } from '../../app/runtime';
import { useAction, useAsync } from '../../app/useAsync';
import type { Instrument } from '../../lib/api/types';
import { BPS_SCALE, parseAmount, toDecimal } from '../../lib/api/types';
import { proposalStatusLabels, proposalStatusTones, pairSymbols, symbolOf } from '../../lib/labels';
import { TextLink } from '../../ui/Link';
import { StatusBadge } from '../../ui/Badge';
import { Card } from '../../ui/Card';
import { SelectControl, TextControl } from '../../ui/Field';
import { AsyncSection, EmptyState } from '../../ui/States';
import { Note } from '../../ui/Note';
import { PageHeader } from '../../ui/PageHeader';
import { TokenPair } from '../../ui/TokenLogo';
import { approvalCount } from './approvals';
import { PoolReserves } from './PoolDetails';
import { PoolSetupSummary } from './PoolSetupSummary';
import './pools.css';

export function OperatorPools({ onOpenProposal }: { onOpenProposal: (proposalId: string) => void }) {
  const demo = requireDemoApi();
  const pools = useAsync(() => demo.pools.list(), [demo]);
  const proposals = useAsync(() => demo.pools.listProposals(), [demo]);
  const instruments = useAsync(() => demo.pools.listInstruments(), [demo]);
  const [creating, setCreating] = useState(false);
  const proposalTrigger = useRef<HTMLButtonElement | null>(null);
  const [search, setSearch] = useState('');
  const searchId = useId();
  const symbol = (instrumentId: string) => symbolOf(instruments.data ?? [], instrumentId);

  return (
    <div className="pools-page fade-in">
      <PageHeader
        title="Pools"
        actions={
          <Button ref={proposalTrigger} onClick={() => setCreating(true)}>
            Create pool <span aria-hidden="true">+</span>
          </Button>
        }
      />
      <section className="pool-catalogue-section" aria-label="Live pools">
        <div className="pool-section-heading">
          <h2>Live pools</h2>
          <div className="pool-search">
            <Label htmlFor={searchId} className="sr-only">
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
        <AsyncSection result={pools} label="Loading pools" rows={2} empty={<EmptyState title="No live pools" />}>
          {(list) => {
            const shown = list.filter(
              (pool) => !search.trim() || pool.name.toLowerCase().includes(search.trim().toLowerCase()),
            );
            return shown.length === 0 ? (
              <EmptyState title="No matching pools" />
            ) : (
              <div className="pool-catalogue-grid">
                {shown.map((pool) => (
                  <Card className="pool-catalogue-card" key={pool.poolId}>
                    <div className="pool-card-heading">
                      <TokenPair
                        tokens={pairSymbols(pool.name).map((value) => ({
                          symbol: value,
                        }))}
                      />
                      <StatusBadge tone="neutral" label="Demo pool" />
                    </div>
                    <h2>{pool.name}</h2>
                    <PoolReserves
                      base={symbol(pool.baseInstrumentId)}
                      quote={symbol(pool.quoteInstrumentId)}
                      baseReserve={pool.baseReserve}
                      quoteReserve={pool.quoteReserve}
                      feeBps={String(pool.feeBps)}
                      lpTokenSupply={pool.lpTokenSupply}
                    />
                  </Card>
                ))}
              </div>
            );
          }}
        </AsyncSection>
      </section>
      <section className="pool-catalogue-section" aria-label="Pool proposals">
        <div className="pool-section-heading">
          <h2>Pool proposals</h2>
        </div>
        <AsyncSection
          result={proposals}
          label="Loading proposals"
          rows={2}
          empty={<EmptyState title="No proposals yet" />}
        >
          {(list) => (
            <div className="pool-proposal-rows">
              {list.map((proposal) => {
                const { approved, required } = approvalCount(proposal);
                return (
                  <Card className="pool-demo-proposal" key={proposal.proposalId}>
                    <TokenPair
                      tokens={pairSymbols(proposal.name).map((value) => ({
                        symbol: value,
                      }))}
                    />
                    <div>
                      <h3>{proposal.name}</h3>
                      <p>
                        {approved} of {required} approvals · {proposal.settings.feeBps} bps
                      </p>
                    </div>
                    <StatusBadge
                      tone={proposalStatusTones[proposal.status]}
                      label={proposalStatusLabels[proposal.status]}
                    />
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={() => onOpenProposal(proposal.proposalId)}
                      aria-label={`Review proposal ${proposal.name}`}
                    >
                      Review <span aria-hidden="true">→</span>
                    </Button>
                  </Card>
                );
              })}
            </div>
          )}
        </AsyncSection>
      </section>
      <Dialog open={creating} onOpenChange={setCreating}>
        <DialogContent
          className="dx-flow-dialog pool-detail-dialog"
          onCloseAutoFocus={(event) => {
            if (proposalTrigger.current?.isConnected) {
              event.preventDefault();
              proposalTrigger.current.focus();
            }
          }}
        >
          <DialogHeader>
            <DialogTitle>New pool proposal</DialogTitle>
            <DialogDescription>Choose a pair and its initial demo reserves.</DialogDescription>
          </DialogHeader>
          {instruments.error ? (
            <Banner variant="warning" title="Could not load instruments" size="compact" dismissible={false}>
              {instruments.error.message} <TextLink onClick={instruments.reload}>Try again</TextLink>
            </Banner>
          ) : instruments.data === undefined ? (
            <p className="text-muted-foreground text-sm">Loading instruments…</p>
          ) : (
            <ProposalForm
              instruments={instruments.data}
              onCreated={() => {
                setCreating(false);
                proposals.reload();
                pools.reload();
              }}
            />
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}

function ProposalForm({ instruments, onCreated }: { instruments: Instrument[]; onCreated: () => void }) {
  const demo = requireDemoApi();
  const [base, setBase] = useState('');
  const [quote, setQuote] = useState('');
  const [feeBps, setFeeBps] = useState('30');
  const [baseReserve, setBaseReserve] = useState('');
  const [quoteReserve, setQuoteReserve] = useState('');
  const [touched, setTouched] = useState(false);

  const fee = parseAmount(feeBps);
  const baseAmount = parseAmount(baseReserve);
  const quoteAmount = parseAmount(quoteReserve);
  const errors = {
    base: base ? undefined : 'Choose a base instrument',
    quote: !quote ? 'Choose a quote instrument' : quote === base ? 'Quote must differ from base' : undefined,
    feeBps:
      fee !== undefined && fee >= 0 && fee < BPS_SCALE ? undefined : `Enter a fee between 0 and ${BPS_SCALE - 1} bps`,
    baseReserve: baseAmount !== undefined && baseAmount > 0 ? undefined : 'Enter an amount above zero',
    quoteReserve: quoteAmount !== undefined && quoteAmount > 0 ? undefined : 'Enter an amount above zero',
  };
  const valid = Object.values(errors).every((error) => error === undefined);

  const create = useAction(() =>
    demo.pools.createProposal({
      name: `${symbolOf(instruments, base)} / ${symbolOf(instruments, quote)}`,
      baseInstrumentId: base,
      quoteInstrumentId: quote,
      feeBps: fee ?? 0,
      baseReserve: toDecimal(baseAmount ?? 0),
      quoteReserve: toDecimal(quoteAmount ?? 0),
    }),
  );

  const instrumentOptions = instruments.map((instrument) => ({
    value: instrument.id,
    label: instrument.symbol,
  }));

  return (
    <div className="pool-demo-creation-layout">
      <PoolSetupSummary
        name={base && quote ? `${symbolOf(instruments, base)} / ${symbolOf(instruments, quote)}` : ''}
        base={instruments.find((instrument) => instrument.id === base)}
        quote={instruments.find((instrument) => instrument.id === quote)}
        feeBps={feeBps}
      >
        <p>Demo pool reserves and approvals use fixtures.</p>
      </PoolSetupSummary>
      <div className="flex flex-col gap-4">
        <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
          <SelectControl
            label="Base instrument"
            placeholder="Select…"
            value={base}
            error={touched ? errors.base : undefined}
            onValueChange={setBase}
            options={instrumentOptions}
          />
          <SelectControl
            label="Quote instrument"
            placeholder="Select…"
            value={quote}
            error={touched ? errors.quote : undefined}
            onValueChange={setQuote}
            options={instrumentOptions}
          />
          <TextControl
            label="Fee (bps)"
            value={feeBps}
            inputMode="numeric"
            hint={`Below ${BPS_SCALE}`}
            error={touched ? errors.feeBps : undefined}
            onChange={(event) => setFeeBps(event.target.value)}
          />
        </div>
        <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
          <TextControl
            label="Initial base reserve"
            value={baseReserve}
            inputMode="decimal"
            placeholder="1000000"
            error={touched ? errors.baseReserve : undefined}
            onChange={(event) => setBaseReserve(event.target.value)}
          />
          <TextControl
            label="Initial quote reserve"
            value={quoteReserve}
            inputMode="decimal"
            placeholder="995000"
            error={touched ? errors.quoteReserve : undefined}
            onChange={(event) => setQuoteReserve(event.target.value)}
          />
        </div>
        <Note tone="demo">Reserves and instruments are fixtures</Note>
        {create.error ? (
          <Banner variant="error" size="compact" dismissible={false}>
            {create.error.message}
          </Banner>
        ) : null}
        <div>
          <LoadingButton
            loading={create.pending}
            disabled={create.pending}
            onClick={async () => {
              setTouched(true);
              if (!valid) return;
              if (await create.perform()) onCreated();
            }}
          >
            Create proposal
          </LoadingButton>
        </div>
      </div>
    </div>
  );
}
