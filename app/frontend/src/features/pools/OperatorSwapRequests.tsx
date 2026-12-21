import type { DexClient, SwapRequest } from '@canton-dex/client';
import { Badge } from '@openzeppelin/ui-components';
import type { ReactNode } from 'react';
import { LocalTime } from '../../app/LocalTime';
import { DefinitionList } from './DefinitionList';
import { formatPoolPair, formatSwapTermLines, getSwapLegs } from './helpers';
import { OperatorRequestTable, type RequestDetailsProps } from './OperatorRequestTable';
import { getSwapSettlementView } from './RequestSettlement';

const legLabels = { input: 'Input', output: 'Receipt' } as const;

/**
 * The details of a swap request: its signed terms and deadline, who asked and in which pool, then the settlement result
 * with the reason it did not settle, what Canton paid and its receipt, and both allocations.
 */
function SwapRequestDetails({ request: swap, pool, settlement }: RequestDetailsProps<SwapRequest>) {
  const { amountIn, minOut, payout, legs } = getSwapLegs(swap, pool);
  const allocationRows = legs.map(({ leg, allocation, done, state }): readonly [string, ReactNode] => [
    `${legLabels[leg]} allocation`,
    <span className="flex flex-col items-start gap-1">
      <Badge
        tone={done ? 'success' : 'neutral'}
        label={`${legLabels[leg]} ${state.toLowerCase()}`}
        className="font-sans"
      />
      {allocation}
    </span>,
  ]);
  return (
    <>
      <DefinitionList
        valueClassName="font-mono"
        rows={[
          ['Swap terms', `${amountIn} for at least ${minOut}`],
          ['Settlement deadline', <LocalTime time={swap.terms.settlementDeadline} />],
          ['Request ID', swap.terms.requestId],
          ['Trader party', swap.partyId],
          ...(pool ? ([['Pool', formatPoolPair(pool)]] as const) : []),
          ['Pool ID', swap.poolId],
        ]}
      />
      <section className="flex flex-col gap-3 border-t pt-4 text-sm">
        <h3 className="font-semibold">Settlement result</h3>
        {settlement.detail !== settlement.label && <p>{settlement.detail}</p>}
        {payout && <p className="tabular-nums">Paid {payout.amountOut}</p>}
        <DefinitionList
          label="Allocations"
          valueClassName="font-mono"
          rows={[...allocationRows, ...(payout ? ([['Settlement receipt', payout.receiptCid]] as const) : [])]}
        />
      </section>
    </>
  );
}

/**
 * The swap requests of the operator's delegated pools, newest first, with search and paging. A row is one pair of
 * allocations, keyed by its input allocation, so two pairs under one request ID stay apart.
 */
export function OperatorSwapRequests({ client }: { client: DexClient }) {
  return (
    <OperatorRequestTable
      title="Swap requests"
      requestName="Swap request"
      listPage={client.swaps.listSwapRequests}
      getRequestIdentity={(swap) => ({
        key: swap.inputAllocation,
        reference: swap.terms.requestId,
        trader: swap.partyId,
      })}
      terms={{ header: 'Swap terms', getLines: formatSwapTermLines }}
      getSettlement={getSwapSettlementView}
      Details={SwapRequestDetails}
    />
  );
}
