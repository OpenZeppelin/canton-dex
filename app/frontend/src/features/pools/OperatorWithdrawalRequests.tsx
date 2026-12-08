import type { DexClient } from '@canton-dex/client';
import { Badge } from '@openzeppelin/ui-components';
import { formatTolerance, unsignedRequestLabel } from './helpers';
import { OperatorRequestTable } from './OperatorRequestTable';

/** The withdrawal requests of the operator's delegated pools, newest first, with search and paging. */
export function OperatorWithdrawalRequests({ client }: { client: DexClient }) {
  return (
    <OperatorRequestTable
      title="Withdrawal requests"
      listPage={client.withdrawalRequests.listWithdrawalRequests}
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
          cell: ({ toleranceBps }) => formatTolerance(toleranceBps),
        },
        { id: 'status', header: 'Status', cell: () => <Badge tone="neutral" label={unsignedRequestLabel} /> },
      ]}
    />
  );
}
