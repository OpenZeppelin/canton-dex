import type { DexClient } from '@canton-dex/client';
import { Badge } from '@openzeppelin/ui-components';
import { formatShortId, getSwapLegs, getSwapSettlement } from './helpers';
import { OperatorRequestTable } from './OperatorRequestTable';

/** The swap requests of the operator's delegated pools, newest first, with search and paging. */
export function OperatorSwapRequests({ client }: { client: DexClient }) {
  return (
    <OperatorRequestTable
      title="Swap requests"
      listPage={client.swaps.listSwapRequests}
      getRequestIdentity={(swap) => ({
        key: swap.inputAllocation,
        reference: swap.terms.requestId,
        trader: swap.partyId,
      })}
      columns={(findPool) => [
        {
          id: 'terms',
          header: 'Terms',
          cellClassName: 'tabular-nums whitespace-nowrap',
          cell: (swap) => {
            const { amountIn, minOut } = getSwapLegs(swap, findPool(swap.poolId));
            return `${amountIn} for at least ${minOut}`;
          },
        },
        {
          id: 'deadline',
          header: 'Settlement deadline',
          cellClassName: 'tabular-nums whitespace-nowrap text-xs',
          cell: ({ terms }) => (
            <time dateTime={terms.settlementDeadline}>{new Date(terms.settlementDeadline).toLocaleString()}</time>
          ),
        },
        {
          id: 'allocations',
          header: 'Allocations',
          cell: (swap) => (
            <span className="flex flex-wrap gap-2">
              {getSwapLegs(swap, undefined).legs.map(({ leg, done, state }) => (
                <Badge
                  key={leg}
                  tone={done ? 'success' : 'neutral'}
                  label={`${leg === 'input' ? 'Input' : 'Receipt'} ${state.toLowerCase()}`}
                />
              ))}
            </span>
          ),
        },
        {
          id: 'settlement',
          header: 'Settlement',
          cellClassName: 'text-xs',
          cell: (swap) => {
            const { label, reason } = getSwapSettlement(swap);
            const { payout } = getSwapLegs(swap, findPool(swap.poolId));
            return (
              <span className="flex flex-col gap-0.5">
                <span>{label}</span>
                {payout && (
                  <>
                    <span className="tabular-nums whitespace-nowrap">Paid {payout.amountOut}</span>
                    <code title={payout.receiptCid} className="text-muted-foreground">
                      {formatShortId(payout.receiptCid)}
                    </code>
                  </>
                )}
                {reason && <code className="text-muted-foreground">{reason}</code>}
              </span>
            );
          },
        },
      ]}
    />
  );
}
