import { Button } from '@openzeppelin/ui-components';
import { cn } from '@openzeppelin/ui-utils';
import type { SettlementPolicy } from '../../lib/api/types';
import { formatCountdown } from '../../lib/labels';
import { ModeBadge } from './QueueSettings';
import {
  DEADLINE_ELAPSED,
  deadlineUrgency,
  FAMILIES,
  holdLabels,
  policyOf,
  type Family,
  type FamilySummary,
} from './queueRows';

function Count({ label, value, warn = false }: { label: string; value: number; warn?: boolean }) {
  return (
    <span className="settlement-queue-count flex flex-col">
      <span className="text-muted-foreground text-[0.6875rem]">{label}</span>{' '}
      <span
        className={cn(
          'text-sm font-medium tabular-nums',
          warn && value > 0 && 'font-semibold text-[color:var(--warning)]',
        )}
      >
        {value}
      </span>
    </span>
  );
}

/** The pool's three queues at a glance, each in its saved mode. Choosing one opens its workspace below. */
export function QueueOverview({
  summaries,
  policies,
  family,
  onSelect,
  now,
}: {
  /** Undefined until the queue has been read. */
  summaries: Record<Family, FamilySummary> | undefined;
  /** Every queue's newest confirmed settings. */
  policies: readonly SettlementPolicy[];
  family: Family;
  onSelect: (family: Family) => void;
  now: number;
}) {
  return (
    <section aria-label="Queues" className="settlement-queues grid grid-cols-1 gap-3 sm:grid-cols-3">
      {FAMILIES.map(({ type, noun }) => {
        const summary = summaries?.[type];
        const policy = policyOf(policies, type);
        const deadline = summary?.nearestDeadline ?? null;
        const urgency = deadline ? deadlineUrgency(deadline, now) : null;
        return (
          <Button
            key={type}
            type="button"
            variant="outline"
            aria-pressed={family === type}
            onClick={() => onSelect(type)}
            className="settlement-queue-choice bg-card aria-pressed:bg-primary-soft aria-pressed:border-primary-border h-auto flex-col items-stretch justify-start gap-3 rounded-lg px-5 py-4 text-left font-normal whitespace-normal"
          >
            <span className="settlement-queue-choice-heading flex items-baseline justify-between gap-3">
              <span className="flex flex-wrap items-center gap-2">
                <span className="text-sm font-semibold tracking-[-0.02em]">{noun}</span>
                {policy ? <ModeBadge automatic={policy.automaticEnabled} /> : null}
              </span>
              <span className="flex items-baseline gap-1.5">
                <span className="text-foreground text-3xl leading-none font-semibold tabular-nums">
                  {summary ? summary.ready : '—'}
                </span>{' '}
                <span className="text-muted-foreground text-xs">ready</span>
              </span>
            </span>
            {summary && summary.outstanding > 0 ? (
              <>
                <span className="settlement-family-counts grid grid-cols-3 gap-2">
                  <Count label="Attention" value={summary.attention} warn />
                  <Count label={holdLabels.deferred} value={summary.deferred} />
                  <Count label="In flight" value={summary.inFlight} />
                </span>
                <span
                  className={cn(
                    'text-xs tabular-nums',
                    urgency ? 'font-semibold text-[color:var(--warning)]' : 'text-muted-foreground',
                  )}
                >
                  {deadline === null
                    ? null
                    : urgency === 'passed'
                      ? DEADLINE_ELAPSED
                      : `Next deadline in ${formatCountdown(deadline, now)}`}
                </span>
              </>
            ) : summary ? (
              <span className="text-muted-foreground text-xs">Empty</span>
            ) : null}
          </Button>
        );
      })}
    </section>
  );
}
