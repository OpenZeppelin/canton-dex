import { Badge } from '@openzeppelin/ui-components';
import { poolPausedBadgeLabel, poolRunningLabel, poolStatusUnavailableLabel } from './helpers';

/** Whether the operator's pool runs or is paused. After a failed read of the pools the pause is unknown. */
export function PoolStatusBadge({ paused, unavailable }: { paused: boolean; unavailable: boolean }) {
  if (unavailable) return <Badge tone="neutral" label={poolStatusUnavailableLabel} className="pool-status-badge" />;
  return (
    <Badge
      tone={paused ? 'warning' : 'success'}
      label={paused ? poolPausedBadgeLabel : poolRunningLabel}
      icon={<span className="pool-status-dot" />}
      className="pool-status-badge"
    />
  );
}
