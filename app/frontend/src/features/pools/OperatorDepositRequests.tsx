import type { DepositRequest, DexClient } from '@canton-dex/client';
import { LiquidityRequestDetails } from './LiquidityRequestDetails';
import { formatGroupedAmount, formatTokenAmounts, getLiquidityRequestIdentity, getPoolSymbols } from './helpers';
import { OperatorRequestTable, type RequestDetailsProps } from './OperatorRequestTable';
import { getLiquiditySettlementView } from './RequestSettlement';

function DepositRequestDetails(props: RequestDetailsProps<DepositRequest>) {
  const { request, pool } = props;
  return (
    <LiquidityRequestDetails
      kind="deposit"
      terms={[['Requested amounts', formatTokenAmounts(request, pool)]]}
      {...props}
    />
  );
}

/** The deposit requests of the operator's delegated pools, newest first, with search and paging. */
export function OperatorDepositRequests({ client }: { client: DexClient }) {
  return (
    <OperatorRequestTable
      title="Deposit requests"
      requestName="Deposit request"
      listPage={client.depositRequests.listDepositRequests}
      getRequestIdentity={getLiquidityRequestIdentity}
      terms={{
        header: 'Amounts',
        getLines: ({ baseAmount, quoteAmount }, pool) => {
          const { base, quote } = getPoolSymbols(pool);
          return [`${formatGroupedAmount(baseAmount)} ${base}`, `${formatGroupedAmount(quoteAmount)} ${quote}`];
        },
      }}
      getSettlement={(request) => getLiquiditySettlementView('deposit', request)}
      Details={DepositRequestDetails}
    />
  );
}
