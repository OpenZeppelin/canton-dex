import { cn } from '@openzeppelin/ui-utils';
import { useDexClient } from '../../app/runtime';
import { useAsync, type AsyncResult } from '../../app/useAsync';
import { venueErrorCode, type PoolPause, type PoolSummary } from '../../lib/api/types';
import { formatZonedDateTime } from '../../lib/labels';
import { StatusBadge } from '../../ui/Badge';

/**
 * The venue's pool catalogue, read again for as long as it is on screen.
 *
 * An operator can pause a pool at any moment, and every trader ticket acts on
 * what this read says, so the read never stops. The reading hook bounds the
 * cost: a hidden tab asks nothing, and a venue that refuses is asked less often.
 */
export function usePoolCatalogue(): AsyncResult<PoolSummary[]> {
  const client = useDexClient();
  return useAsync((signal) => client.pools.list({ signal }), [client], { pollWhile: () => true });
}

/** True when the venue refused an action because an operator paused the pool. */
export function refusedAsPaused(error: unknown): boolean {
  return venueErrorCode(error) === 'POOL_PAUSED';
}

/**
 * Active or paused, with the time the pause began. It is the venue's switch,
 * and never the pool's health.
 */
export function PoolPauseStatus({ pause, compact = false }: { pause: PoolPause; compact?: boolean }) {
  if (!pause.paused) return <StatusBadge tone="success" label="Active" />;
  return (
    <span className="inline-flex flex-wrap items-center gap-x-2 gap-y-1">
      <StatusBadge tone="warning" dot label="Paused" />{' '}
      {!compact && pause.pausedAt ? (
        <span className="text-muted-foreground text-xs text-balance">
          since <time dateTime={pause.pausedAt}>{formatZonedDateTime(pause.pausedAt)}</time>
        </span>
      ) : null}
    </span>
  );
}

/**
 * Whether the pool a ticket acts on takes new requests.
 *
 * It is a live region, so a pause that arrives while the trader fills the
 * ticket is announced. A paused pool says what stays open to them.
 */
export function PoolStatus({ pause, noun }: { pause: PoolPause; noun: string }) {
  return (
    <div
      role="status"
      className={cn(
        'bg-surface flex flex-col gap-1.5 rounded-md border border-l-[3px] px-4 py-2.5',
        pause.paused ? 'border-l-[color:var(--warning)]' : 'border-l-border',
      )}
    >
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
        <span className="text-muted-foreground text-xs font-[550]">Pool status</span>
        <PoolPauseStatus pause={pause} />
      </div>
      {pause.paused ? (
        <p className="text-muted-foreground text-xs">
          New {noun} are on hold. Your history and the requests you already sent stay available.
        </p>
      ) : null}
    </div>
  );
}
