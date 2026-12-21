import type { DexClient, WithdrawalRequest } from '@canton-dex/client';
import { LiquidityRequestDetails } from './LiquidityRequestDetails';
import { formatBasisPoints, formatGroupedAmount, getLiquidityRequestIdentity } from './helpers';
import { OperatorRequestTable, type RequestDetailsProps } from './OperatorRequestTable';
import { getLiquiditySettlementView } from './RequestSettlement';

function WithdrawalRequestDetails(props: RequestDetailsProps<WithdrawalRequest>) {
  const { lpAmount, toleranceBps } = props.request;
  return (
    <LiquidityRequestDetails
      kind="withdrawal"
      terms={[
        ['LP amount', `${lpAmount} LP`],
        ['Tolerance', formatBasisPoints(toleranceBps)],
      ]}
      {...props}
    />
  );
}

/** The withdrawal requests of the operator's delegated pools, newest first, with search and paging. */
export function OperatorWithdrawalRequests({ client }: { client: DexClient }) {
  return (
    <OperatorRequestTable
      title="Withdrawal requests"
      requestName="Withdrawal request"
      listPage={client.withdrawalRequests.listWithdrawalRequests}
      getRequestIdentity={getLiquidityRequestIdentity}
      terms={{
        header: 'LP in',
        getLines: ({ lpAmount, toleranceBps }) => [
          `${formatGroupedAmount(lpAmount)} LP`,
          `${formatBasisPoints(toleranceBps)} tolerance`,
        ],
      }}
      getSettlement={(request) => getLiquiditySettlementView('withdrawal', request)}
      Details={WithdrawalRequestDetails}
    />
  );
}
