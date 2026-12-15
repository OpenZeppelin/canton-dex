import type { LiquidityRequestKind, LiquidityRequestResult, PoolSummary } from '@canton-dex/client';
import { DefinitionList } from './DefinitionList';
import { cancelReasonMessages, formatDeferredRequestMessage, formatTokenAmounts, poolPausedMessage } from './helpers';
import { LocalTime } from '../../app/LocalTime';

const requestLabels = {
  deposit: { request: 'Deposit request', assets: 'funds', settled: 'Deposit settled.' },
  withdrawal: { request: 'Withdrawal request', assets: 'LP tokens', settled: 'Withdrawal settled.' },
} as const;

/**
 * What became of the trader's recorded request: locked until it settles, deferred until its next try, held while the
 * operator paused the pool, settled with what it moved, or not settled with the reason and where the locked tokens stand.
 */
export function RequestResult({
  kind,
  result,
  pool,
}: {
  kind: LiquidityRequestKind;
  result: LiquidityRequestResult;
  pool: PoolSummary;
}) {
  const { request, assets, settled } = requestLabels[kind];
  if (pool.paused && (result.outcome === 'queued' || result.outcome === 'deferred'))
    return (
      <p>
        {request} submitted. {poolPausedMessage} Your {assets} stay locked meanwhile.
      </p>
    );
  if (result.outcome === 'queued')
    return (
      <p>
        {request} submitted. Your {assets} are locked until the pool settles it.
      </p>
    );
  if (result.outcome === 'deferred')
    return (
      <p>
        {request} deferred. {formatDeferredRequestMessage(result.retryAt)} Your {assets} stay locked meanwhile.
      </p>
    );
  if (result.outcome === 'not-settled') {
    const funds = {
      returning: pool.paused ? `${poolPausedMessage} Your ${assets} return once it does.` : `Returning your ${assets}…`,
      returned: `Your ${assets} are back in your wallet.`,
      locked: `Your ${assets} stay locked until the settlement deadline. Then you can withdraw them from your wallet.`,
    };
    return (
      <>
        <p>
          {request} not settled. {cancelReasonMessages[result.reason]}
        </p>
        <p>{funds[result.funds]}</p>
      </>
    );
  }
  const tokens = formatTokenAmounts(result, pool);
  const lp = `${result.lpAmount} LP`;
  return (
    <>
      <p>{settled}</p>
      <DefinitionList
        valueClassName="tabular-nums"
        rows={[
          ...(kind === 'deposit'
            ? ([
                ['Deposited', tokens],
                ['Received', lp],
              ] as const)
            : ([
                ['Redeemed', lp],
                ['Received', tokens],
              ] as const)),
          ['Settled', <LocalTime key="settled" time={result.settledAt} />],
        ]}
      />
    </>
  );
}
