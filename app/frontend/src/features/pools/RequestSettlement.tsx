import type { LiquidityRequestKind, LiquidityRequestState, PoolSummary, SwapRequest } from '@canton-dex/client';
import { Badge, type BadgeTone } from '@openzeppelin/ui-components';
import type { ReactNode } from 'react';
import {
  formatGroupedAmount,
  formatRequestResult,
  getSwapLegs,
  getSwapSettlement,
  type SwapSettlementState,
} from './helpers';

/** Where a request's settlement stands, as the request tables show it. */
export interface RequestSettlementView {
  label: string;
  tone: BadgeTone;
  /** Where the trader's tokens stand, such as `LP locked`, `Input returned` or `Paid 0.99 deXAU`. */
  holding: string;
  /** The label with the cause, the deferrals or the funds of the result, where the result has them. */
  detail: string;
}

const liquidityResultBadges = {
  queued: { label: 'Queued', tone: 'warning' },
  deferred: { label: 'Deferred', tone: 'neutral' },
  settled: { label: 'Settled', tone: 'success' },
  'not-settled': { label: 'Not settled', tone: 'danger' },
} as const satisfies Record<string, Pick<RequestSettlementView, 'label' | 'tone'>>;

const liquidityHoldings = {
  deposit: {
    held: 'Lock confirmed',
    settled: 'Lock confirmed',
    funds: { returning: 'Funds returning', returned: 'Funds returned', locked: 'Funds locked' },
  },
  withdrawal: {
    held: 'LP locked',
    settled: 'LP redeemed',
    funds: { returning: 'LP returning', returned: 'LP returned', locked: 'LP locked' },
  },
} as const satisfies Record<LiquidityRequestKind, unknown>;

/** A deposit or withdrawal request starts once Canton confirms the lock, then settles or returns its tokens. */
export function getLiquiditySettlementView(
  kind: LiquidityRequestKind,
  state: LiquidityRequestState,
): RequestSettlementView {
  const detail = formatRequestResult(state);
  if (state.status === 'pending') return { label: 'Not started', tone: 'neutral', holding: 'Unconfirmed', detail };
  const { result } = state;
  const holdings = liquidityHoldings[kind];
  const holding =
    result.outcome === 'not-settled'
      ? holdings.funds[result.funds]
      : result.outcome === 'settled'
        ? holdings.settled
        : holdings.held;
  return { ...liquidityResultBadges[result.outcome], holding, detail };
}

const swapSettlementTones: Record<SwapSettlementState, BadgeTone> = {
  queued: 'warning',
  settling: 'warning',
  deferred: 'neutral',
  returning: 'warning',
  skipped: 'danger',
  returned: 'neutral',
  withdrawn: 'neutral',
  settled: 'success',
};

/** A swap request shows what Canton paid the trader once it settles, and its input allocation before that. */
export function getSwapSettlementView(swap: SwapRequest, pool: PoolSummary | undefined): RequestSettlementView {
  const { state, label, reason } = getSwapSettlement(swap);
  const { symbolOut, legs } = getSwapLegs(swap, pool);
  const [input] = legs;
  const { settlement } = swap;
  const holding =
    settlement?.outcome === 'settled'
      ? `Paid ${formatGroupedAmount(settlement.amountOut)} ${symbolOut}`
      : `Input ${input.state.toLowerCase()}`;
  return { label, tone: swapSettlementTones[state], holding, detail: reason ? `${label} (${reason})` : label };
}

/** A status in a request table as a compact badge with a dot, with `title` on hover. */
export function StatusBadge({ label, tone, title }: { label: string; tone: BadgeTone; title?: string | undefined }) {
  return (
    <Badge
      tone={tone}
      label={label}
      title={title}
      icon={<span className="pool-status-dot" />}
      className={`request-table-badge request-table-badge-${tone}`}
    />
  );
}

/** The settlement state as a compact badge with a dot, with the full result on hover. */
export function SettlementBadge({ view: { label, tone, detail } }: { view: RequestSettlementView }) {
  return <StatusBadge label={label} tone={tone} title={detail === label ? undefined : detail} />;
}

/** The settlement badge of a table row, with where the trader's tokens stand below it. */
export function RequestSettlement({ view }: { view: RequestSettlementView }) {
  return (
    <span className="request-table-settlement">
      <SettlementBadge view={view} />
      <span className="request-table-secondary">{view.holding}</span>
    </span>
  );
}

/** The settlement result of a request: its detail where the badge does not say it all, then `note` and `children`. */
export function SettlementResult({
  settlement,
  note,
  children,
}: {
  settlement: RequestSettlementView;
  note: string | undefined;
  children?: ReactNode;
}) {
  return (
    <section className="flex flex-col gap-1 border-t pt-4 text-sm">
      <h3 className="font-semibold">Settlement result</h3>
      {settlement.detail !== settlement.label && <p>{settlement.detail}</p>}
      {note && <p className="text-muted-foreground text-xs">{note}</p>}
      {children}
    </section>
  );
}
