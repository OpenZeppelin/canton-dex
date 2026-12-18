import type { DexClient } from '@canton-dex/client';
import { Badge } from '@openzeppelin/ui-components';
import { formatRequestResult, formatBasisPoints, getLiquidityRequestIdentity } from './helpers';
import { OperatorRequestTable } from './OperatorRequestTable';

const withdrawalStatusLabels = { pending: 'Unconfirmed', confirmed: 'LP locked' } as const;

/** The withdrawal requests of the operator's delegated pools, newest first, with search and paging. */
export function OperatorWithdrawalRequests({ client }: { client: DexClient }) {
  return (
    <OperatorRequestTable
      title="Withdrawal requests"
      listPage={client.withdrawalRequests.listWithdrawalRequests}
      getRequestIdentity={getLiquidityRequestIdentity}
      columns={() => [
        {
          id: 'lp-in',
          header: 'LP in',
          align: 'end',
          cellClassName: 'tabular-nums whitespace-nowrap',
          cell: ({ lpAmount }) => `${lpAmount} LP`,
        },
        {
          id: 'tolerance',
          header: 'Tolerance',
          align: 'end',
          cellClassName: 'tabular-nums',
          cell: ({ toleranceBps }) => formatBasisPoints(toleranceBps),
        },
        {
          id: 'status',
          header: 'Status',
          cell: ({ status }) => <Badge tone="neutral" label={withdrawalStatusLabels[status]} />,
        },
        {
          id: 'settlement',
          header: 'Settlement',
          cellClassName: 'text-muted-foreground whitespace-nowrap text-xs',
          cell: formatRequestResult,
        },
      ]}
    />
  );
}
