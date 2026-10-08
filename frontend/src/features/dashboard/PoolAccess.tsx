import { Button } from '@openzeppelin/ui-components';
import { useId } from 'react';
import type { PoolAccessStatus, PoolSummary } from '../../lib/api/types';
import { pairSymbols, shortContract } from '../../lib/labels';
import { StatusBadge } from '../../ui/Badge';
import { TokenPair } from '../../ui/TokenLogo';
import { PoolPauseStatus } from '../pools/PoolStatus';

/** The catalogue stays visible while each pool's current access controls its action. */
export function PoolAccess({
  catalogue,
  access,
  accessUnavailable,
  canRequest,
  pending,
  onTrade,
  onRequest,
}: {
  catalogue: readonly PoolSummary[];
  access: readonly PoolAccessStatus[] | undefined;
  accessUnavailable: boolean;
  canRequest: boolean;
  pending: boolean;
  onTrade: (poolId: string) => void;
  onRequest: (poolId: string) => void;
}) {
  const statusId = useId();
  return (
    <ul className="account-pool-list">
      {catalogue.map((pool, index) => {
        const status = access?.find((entry) => entry.poolId === pool.poolId);
        const granted = status?.hasAccess === true;
        const awaiting = status?.request?.status === 'PENDING' || status?.request?.status === 'APPROVING';
        const descriptionId = `${statusId}-${index}`;
        const reason = accessUnavailable
          ? 'Pool access could not be checked.'
          : access === undefined
            ? 'Checking pool access…'
            : !canRequest && !granted
              ? 'Complete onboarding to request access.'
              : awaiting && !granted
                ? status?.request?.status === 'APPROVING'
                  ? 'Confirming pool access…'
                  : 'Waiting for operator approval.'
                : null;
        return (
          <li key={pool.poolId} className="account-pool">
            <div className="flex min-w-0 items-center gap-2.5">
              <TokenPair tokens={pairSymbols(pool.name).map((symbol) => ({ symbol }))} />
              <div className="flex min-w-0 flex-col [&>*]:truncate">
                <span className="text-sm font-semibold">{pool.name}</span>
                <span className="text-muted-foreground text-xs font-mono">{shortContract(pool.poolId)}</span>
              </div>
            </div>
            <Button
              type="button"
              variant="outline"
              size="sm"
              aria-label={granted ? `Trade ${pool.name}` : `Request access to ${pool.name}`}
              aria-describedby={`${descriptionId}-pause${reason ? ` ${descriptionId}` : ''}`}
              disabled={pending || reason !== null}
              onClick={() => (granted ? onTrade(pool.poolId) : onRequest(pool.poolId))}
            >
              {granted ? 'Trade' : awaiting ? 'Access requested' : 'Request access'}
            </Button>
            <div className="account-pool-status">
              <span id={`${descriptionId}-pause`}>
                <PoolPauseStatus pause={pool} />
              </span>
              {granted ? <StatusBadge tone="success" label="Access confirmed" /> : null}
              {!granted && status?.request?.status === 'REJECTED' ? (
                <StatusBadge tone="warning" label="Request rejected" />
              ) : null}
            </div>
            {!granted && status?.request?.status === 'FAILED' ? (
              <p className="account-pool-message text-destructive text-xs">
                {status.request.error ?? 'Access approval failed. Request access again.'}
              </p>
            ) : null}
            {reason ? (
              <p id={descriptionId} className="account-pool-message text-muted-foreground text-xs">
                {reason}
              </p>
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}
