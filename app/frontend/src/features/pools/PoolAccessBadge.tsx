import { Badge, type BadgeTone } from '@openzeppelin/ui-components';
import { poolAccessLabels, type PoolAccessStatus } from './helpers';

const accessTones = {
  approved: 'success',
  paused: 'warning',
  required: 'neutral',
  unavailable: 'neutral',
} as const satisfies Record<PoolAccessStatus, BadgeTone>;

/** The trader's access to a pool and the operator's pause. Only approved access to a running pool has a green dot. */
export function PoolAccessBadge({ status, id }: { status: PoolAccessStatus; id?: string }) {
  return (
    <Badge
      id={id}
      tone={accessTones[status]}
      label={poolAccessLabels[status]}
      icon={status === 'approved' ? <span className="pool-status-dot" /> : undefined}
      className="pool-status-badge pool-access-badge"
    />
  );
}
