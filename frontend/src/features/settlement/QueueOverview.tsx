import { Button } from '@openzeppelin/ui-components';
import { cn } from '@openzeppelin/ui-utils';
import { useId, type ReactNode } from 'react';
import type { Settlement, SettlementMonitoring, SettlementPolicy } from '../../lib/api/types';
import {
  batchSizeLabel,
  formatCountdown,
  formatDateTime,
  settlementStatusLabels,
  settlementStatusTones,
} from '../../lib/labels';
import { StatusBadge } from '../../ui/Badge';
import {
  DEADLINE_ELAPSED,
  deadlineUrgency,
  FAMILIES,
  holdLabels,
  policyOf,
  type Family,
  type FamilySummary,
} from './queueRows';
import { latestCompletedBatch, queueStatus } from './queueStatus';
import './QueueOverview.css';

function Count({ label, value, warn = false }: { label: string; value: number | undefined; warn?: boolean }) {
  return (
    <div className="settlement-board-count">
      <dt>{label}</dt>
      <dd className={cn(warn && value !== undefined && value > 0 && 'settlement-board-attention')}>{value ?? '—'}</dd>
    </div>
  );
}

/** Each queue shows its saved mode, current dispatch state and last finished batch. */
export function QueueOverview({
  summaries,
  policies,
  monitoring,
  monitoringUnavailable = false,
  queueUnavailable = false,
  batches,
  batchesUnavailable = false,
  family,
  onSelect,
  onModeChange,
  onReread,
  onBatchDetails,
  renderSettings,
  paused,
  busy,
  savingFamilies = [],
  modeErrors,
  unansweredRunFamily,
  runPending,
  now,
}: {
  summaries: Record<Family, FamilySummary> | undefined;
  policies: readonly SettlementPolicy[];
  monitoring: SettlementMonitoring | undefined;
  monitoringUnavailable?: boolean;
  queueUnavailable?: boolean;
  batches: readonly Settlement[] | undefined;
  batchesUnavailable?: boolean;
  family: Family;
  onSelect: (family: Family) => void;
  onModeChange: (family: Family, automatic: boolean) => void;
  onReread: (family: Family) => void;
  onBatchDetails: (batch: Settlement, trigger: HTMLButtonElement) => void;
  renderSettings: (family: Family) => ReactNode;
  paused: boolean;
  busy: boolean;
  savingFamilies?: readonly Family[];
  modeErrors?: Partial<Record<Family, Error>>;
  unansweredRunFamily?: Family;
  runPending: boolean;
  now: number;
}) {
  const id = useId();
  return (
    <section aria-label="Queues" className="settlement-board-queues" data-mode-saving={savingFamilies.length > 0}>
      {FAMILIES.map(({ type, noun }) => {
        const summary = summaries?.[type];
        const policy = policyOf(policies, type);
        const automatic = policy?.automaticEnabled ?? false;
        const saving = savingFamilies.includes(type);
        const last = latestCompletedBatch(batches, type);
        const status = queueStatus({
          family: type,
          summary,
          policy,
          monitoring,
          paused,
          now,
          unansweredRunFamily,
          runPending,
        });
        const deadline = summary?.nearestDeadline ?? null;
        const urgency = deadline ? deadlineUrgency(deadline, now) : null;
        const fullBatch = automatic && type === 'swap';
        const statusLabel =
          status.kind === 'reading-pool' && monitoringUnavailable
            ? 'State unavailable'
            : status.kind === 'reading-queue' && queueUnavailable
              ? 'Queue unavailable'
              : status.label;
        return (
          <article
            key={type}
            aria-labelledby={`${id}-${type}`}
            className="settlement-board-card"
            data-selected={family === type}
            data-automatic={automatic}
          >
            <h3 id={`${id}-${type}`} className="settlement-board-title">
              {noun}
            </h3>
            <div role="group" aria-label={`${noun} mode`} className="settlement-board-mode">
              <Button
                type="button"
                variant="ghost"
                aria-pressed={policy ? !automatic : false}
                disabled={!policy || busy || saving}
                onClick={() => onModeChange(type, false)}
              >
                Manual
              </Button>
              <Button
                type="button"
                variant="ghost"
                aria-pressed={automatic}
                disabled={!policy || busy || saving}
                onClick={() => onModeChange(type, true)}
              >
                Automatic
              </Button>
            </div>
            {modeErrors?.[type] ? (
              <div className="settlement-board-error" role="alert">
                <p>{modeErrors[type]?.message}</p>
                <Button
                  type="button"
                  variant="link"
                  className="settlement-board-error-refresh"
                  aria-label={`Reload ${noun} settings`}
                  disabled={busy || saving}
                  onClick={() => onReread(type)}
                >
                  Reload
                </Button>
              </div>
            ) : null}
            <div className="settlement-board-ready">
              <span className="settlement-board-ready-number">{summary?.ready ?? '—'}</span>
              <span>{fullBatch ? `/ ${policy!.batchSize} ready` : 'ready'}</span>
            </div>
            {fullBatch ? (
              <div
                role="progressbar"
                aria-label={`${noun} batch readiness`}
                aria-valuemin={0}
                aria-valuemax={policy!.batchSize}
                aria-valuenow={summary?.ready === undefined ? undefined : Math.min(summary.ready, policy!.batchSize)}
                className="settlement-board-progress"
              >
                <span
                  style={{
                    width: `${summary ? Math.min(summary.ready / policy!.batchSize, 1) * 100 : 0}%`,
                  }}
                />
              </div>
            ) : (
              <div className="settlement-board-readiness-rule" />
            )}
            <div className="settlement-board-current" data-tone={status.tone}>
              <span className="settlement-board-eyebrow">Current status</span>
              {saving ? (
                <span className="settlement-board-save" role="status">
                  {' · Saving mode…'}
                </span>
              ) : null}
              <p className="settlement-board-status" role="status">
                <span aria-hidden="true" className="settlement-board-status-dot" />
                {statusLabel}
              </p>
              {status.detail ? (
                <p className="settlement-board-status-detail" title={status.detail}>
                  {status.detail}
                </p>
              ) : null}
              {status.activeBatch ? (
                <Button
                  type="button"
                  variant="link"
                  size="sm"
                  className="settlement-board-status-link"
                  onClick={(event) => onBatchDetails(status.activeBatch!, event.currentTarget)}
                >
                  View active batch <span aria-hidden="true">→</span>
                </Button>
              ) : null}
            </div>
            <dl className="settlement-board-counts">
              <Count label="Attention" value={summary?.attention} warn />
              <Count label={holdLabels.deferred} value={summary?.deferred} />
              <Count label="In flight" value={summary?.inFlight} />
            </dl>
            <div className="settlement-board-last">
              <div className="settlement-board-line">
                <span>Last finished batch</span>
                {last ? (
                  <StatusBadge tone={settlementStatusTones[last.status]} label={settlementStatusLabels[last.status]} />
                ) : (
                  <span>—</span>
                )}
              </div>
              <p className="settlement-board-batch-summary">
                {last
                  ? `${batchSizeLabel(last)} · ${formatDateTime(last.createdAt)}`
                  : batches
                    ? 'No completed batch yet'
                    : batchesUnavailable
                      ? 'Batches unavailable'
                      : 'Reading batches'}
              </p>
            </div>
            <div className="settlement-board-line settlement-board-deadline">
              <span>Next deadline</span>
              <span
                className={cn(urgency && 'settlement-board-deadline-warning')}
                title={deadline ? formatDateTime(deadline) : undefined}
              >
                {deadline ? (urgency === 'passed' ? DEADLINE_ELAPSED : formatCountdown(deadline, now)) : '—'}
              </span>
            </div>
            <div className="settlement-board-line settlement-board-settings">
              <span>{policy ? `${policy.batchSize} per batch` : '— per batch'}</span>
              {renderSettings(type)}
            </div>
            <Button
              type="button"
              variant={family === type ? 'default' : 'outline'}
              className="settlement-board-open"
              aria-label={`Open queue, ${noun}`}
              onClick={() => onSelect(type)}
            >
              Open queue
            </Button>
            <Button
              type="button"
              variant="link"
              size="sm"
              className="settlement-board-last-link"
              aria-label={`Last batch details, ${noun}`}
              disabled={!last}
              onClick={(event) => last && onBatchDetails(last, event.currentTarget)}
            >
              Last batch details <span aria-hidden="true">→</span>
            </Button>
          </article>
        );
      })}
    </section>
  );
}
