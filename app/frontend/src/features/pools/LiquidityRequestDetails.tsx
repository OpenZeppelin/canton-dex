import type { LiquidityRequestKind, LiquidityRequestState, LiquidityRequestSummary } from '@canton-dex/client';
import type { ReactNode } from 'react';
import { DefinitionList } from './DefinitionList';
import {
  cancelReasonMessages,
  formatDeferredRequestMessage,
  formatPoolPair,
  formatTokenAmounts,
  type PoolSymbols,
} from './helpers';
import type { RequestDetailsProps } from './OperatorRequestTable';
import { SettlementResult } from './RequestSettlement';

/** What the settled request moved, why it did not settle, or what its settlement waits for. */
export function formatRequestResultNote(
  kind: LiquidityRequestKind,
  state: LiquidityRequestState,
  pool: PoolSymbols | undefined,
) {
  if (state.status === 'pending') return 'Settlement starts only after Canton confirms the lock.';
  const { result } = state;
  if (result.outcome === 'queued') return `The ${kind} waits for its settlement attempt.`;
  if (result.outcome === 'deferred') return formatDeferredRequestMessage(result.retryAt);
  if (result.outcome === 'not-settled') return cancelReasonMessages[result.reason];
  const settledAt = new Date(result.settledAt).toLocaleString();
  const tokens = formatTokenAmounts(result, pool);
  return kind === 'deposit'
    ? `Deposited ${tokens} for ${result.lpAmount} LP on ${settledAt}.`
    : `Redeemed ${result.lpAmount} LP for ${tokens} on ${settledAt}.`;
}

interface LiquidityRequestDetailsProps extends RequestDetailsProps<LiquidityRequestSummary & LiquidityRequestState> {
  kind: LiquidityRequestKind;
  /** What the request asks, such as its amounts. */
  terms: readonly (readonly [string, ReactNode])[];
}

/**
 * The details of a deposit or withdrawal request: what it asks, where its tokens stand, who asked and in which pool,
 * then the settlement result with its cause, its retry or the return of its funds.
 */
export function LiquidityRequestDetails({ kind, terms, request, pool, settlement }: LiquidityRequestDetailsProps) {
  return (
    <>
      <DefinitionList
        valueClassName="font-mono"
        rows={[
          ...terms,
          ['Lock status', settlement.holding],
          ['Request ID', request.requestId],
          ['Trader party', request.partyId],
          ['Trader account', request.traderAccountId],
          ...(pool ? ([['Pool', formatPoolPair(pool)]] as const) : []),
          ['Pool ID', request.poolId],
        ]}
      />
      <SettlementResult settlement={settlement} note={formatRequestResultNote(kind, request, pool)} />
    </>
  );
}
