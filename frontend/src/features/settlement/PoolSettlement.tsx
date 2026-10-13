/**
 * Shows and runs settlement for one pool.
 *
 * @remarks
 * OperatorSettlement selects the pool. The operator workspace also includes
 * OperatorOnboardingDetail for access reviews and VenuePools for pool proposals.
 * App.tsx composes these screens. DVV reviews pool proposals in its own workspace.
 *
 * @packageDocumentation
 */
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { Button } from '@openzeppelin/ui-components';
import { ArrowLeft, ArrowRight } from 'lucide-react';
import { useNotificationPublish } from '../../app/notifications';
import { useDexClient } from '../../app/runtime';
import { useAction, useAsync, useLive } from '../../app/useAsync';
import { useNow } from '../../app/useNow';
import type { PoolDetail, Settlement, SettlementPreview, SettlementRequestRef } from '../../lib/api/types';
import { ErrorState, RefreshFailure } from '../../ui/States';
import { BatchDialog, BatchHistory } from './BatchHistory';
import { newestBatch } from './newestBatch';
import { BatchPreview, RunNotices } from './BatchPreview';
import { DeferredList } from './DeferredList';
import { PoolState } from './PoolState';
import { runBlocker } from './preview';
import { QueueOverview } from './QueueOverview';
import {
  byArrival,
  FAMILIES,
  familyInfo,
  holdLabels,
  isWaiting,
  policyOf,
  queueToken,
  rowOf,
  selectsOnly,
  summarize,
  type Family,
  type FamilySummary,
  type QueueRow,
  type View,
} from './queueRows';
import { QueueSettings } from './QueueSettings';
import { QueueTable } from './QueueTable';
import { RequestDetail, requestEvidence } from './RequestDetail';
import { RunBatch } from './RunBatch';
import { RunRequest } from './RunRequest';
import { IN_FLIGHT_STATUSES, useBatchHistory } from './useBatchHistory';
import type { MonitoringRead, PoolPauseControl } from './usePoolPause';
import { usePreview } from './usePreview';
import { useQueuePolicy } from './useQueuePolicy';
import { useRunIntent } from './useRunIntent';
import { batchesPollInterval, monitoringPollInterval, requestsPollInterval } from './polling';

/**
 * This pool's work arrives from elsewhere: traders sign requests and the
 * venue's worker settles batches. An idle pool is exactly when something new
 * appears, so these reads never stop while an operator is watching. The
 * reading hook bounds them, pausing on a hidden tab and backing off on
 * failure.
 */
const WATCH = () => true;

/**
 * Everything one pool's settlement is made of. The parent keys it on the pool,
 * so one pool's answer, preview, filters and open request can never land
 * under another's name, and nothing chosen for one pool can run on another.
 */
export function PoolSettlement({
  pool,
  pausing,
  readMonitoring,
  refreshKey = 0,
}: {
  /** The pool with the newest pause the venue committed or reported. */
  pool: PoolDetail;
  pausing: PoolPauseControl;
  readMonitoring: MonitoringRead;
  refreshKey?: number;
}) {
  const client = useDexClient();
  const publish = useNotificationPublish();
  const isLive = useLive();
  const poolId = pool.poolId;
  const [family, setFamily] = useState<Family>('swap');
  const [screen, setScreen] = useState<'board' | 'queue' | 'history'>('board');
  const [selectedBatch, setSelectedBatch] = useState<Settlement>();
  /** The rejected or cancelled attempt whose retry the workspace previews. */
  const [retryOf, setRetryOf] = useState<string | null>(null);
  const [view, setView] = useState<View>('all');
  const [search, setSearch] = useState('');
  /** The open request, as last read, so it survives leaving the active queue. */
  const [selected, setSelected] = useState<QueueRow>();
  /** The request whose hold is being changed. */
  const [holding, setHolding] = useState<string>();
  const trigger = useRef<HTMLElement | null>(null);
  const batchTrigger = useRef<HTMLElement | null>(null);
  const screenHeading = useRef<HTMLHeadingElement | null>(null);
  const previousScreen = useRef(screen);
  useEffect(() => {
    if (previousScreen.current !== screen && !(screen === 'queue' && retryOf !== null)) screenHeading.current?.focus();
    previousScreen.current = screen;
  }, [screen, retryOf]);
  const searchId = useId();
  const previewId = useId();

  const monitoring = useAsync((signal) => readMonitoring(poolId, signal), [readMonitoring, poolId], {
    pollWhile: WATCH,
    intervalMs: monitoringPollInterval,
    retryInitialError: true,
  });
  const queue = useAsync(
    // The route defaults to the ready requests alone; an operator needs the
    // blocked, deferred and in-flight ones too, or the queue reads as shorter
    // than it is.
    (signal) => client.admin.settlements.requests(poolId, 'active', { signal }),
    [client, poolId],
    { pollWhile: WATCH, intervalMs: requestsPollInterval, retryInitialError: true },
  );
  // The latest batches, which is where a request that just left the queue
  // finds its outcome. The history below pages through all of them.
  const batches = useAsync((signal) => client.admin.settlements.list(poolId, { signal }), [client, poolId], {
    pollWhile: WATCH,
    intervalMs: batchesPollInterval,
    retryInitialError: true,
  });
  const history = useBatchHistory(poolId, screen === 'history');
  // Read each family separately: the recent pool-wide list can be filled by
  // one busy queue. Two entries retain its last completed batch during a run.
  const latest = useAsync(
    async (signal) => {
      const pages = await Promise.all(
        FAMILIES.map(({ type }) => client.admin.settlements.history(poolId, { type, limit: 2 }, { signal })),
      );
      return pages.flatMap((page) => page.items);
    },
    [client, poolId],
    { pollWhile: WATCH, intervalMs: batchesPollInterval, retryInitialError: true },
  );
  const { paused } = pool;

  const now = useNow(true);

  const rows = useMemo(() => {
    if (!queue.data) return undefined;
    const all = queue.data.map(rowOf);
    const grouped = {} as Record<Family, QueueRow[]>;
    for (const { type } of FAMILIES) {
      grouped[type] = all.filter((row) => row.family === type).sort(byArrival);
    }
    return grouped;
  }, [queue.data]);

  const summaries = useMemo(() => {
    if (!rows) return undefined;
    const result = {} as Record<Family, FamilySummary>;
    for (const { type } of FAMILIES) result[type] = summarize(rows[type]);
    return result;
  }, [rows]);

  const familyRows = rows?.[family];
  // The newest settings the venue confirmed for this queue. A save moves them
  // from its own answer, so the preview it outdated cannot run while monitoring
  // catches up. Another queue's save moves none of them.
  const settings = useQueuePolicy(poolId, pool.name, family, monitoring.data?.policies, monitoring.reload);
  const run = useRunIntent(poolId, batches.data, (batch) => {
    if (batch) setRetryOf(null);
    reload();
  });
  const canProjectPeriodically = !paused && monitoring.data?.activeSettlement == null && run.intent === undefined;
  const preview = usePreview({
    enabled: screen === 'queue',
    active: canProjectPeriodically && (familyRows?.some((row) => !row.deferred && isWaiting(row, now)) ?? false),
    poolId,
    family,
    retryOf,
    poolVersion: monitoring.data?.pool.version,
    policyVersion: settings.current.data?.version,
    queue: familyRows && queueToken(familyRows),
    paused,
    now,
  });

  const knownBatches = run.answered ? [run.answered, ...(batches.data ?? [])] : batches.data;
  const displayedBatch =
    selectedBatch &&
    [selectedBatch, run.answered, monitoring.data?.activeSettlement, ...(batches.data ?? []), ...(latest.data ?? [])]
      .filter((batch): batch is Settlement => batch?.settlementId === selectedBatch.settlementId)
      .reduce(newestBatch, selectedBatch);
  const live = selected ? rows?.[selected.family].find((row) => row.requestId === selected.requestId) : undefined;
  useEffect(() => {
    if (live) setSelected(live);
  }, [live]);
  // The open request as the queue now reads it, while it waits there. One no
  // operator holds back is previewed alone, apart from the batch preview.
  const requestBatch = selected && requestEvidence(live ?? selected, knownBatches).batch;
  const pendingRequest = requestBatch && IN_FLIGHT_STATUSES.has(requestBatch.status) ? requestBatch : null;
  const waiting =
    live && isWaiting(live, now) && requestBatch?.status !== 'CONFIRMED' && !pendingRequest ? live : undefined;
  const single = waiting && !waiting.deferred ? waiting : undefined;
  const alone = usePreview({
    poolId,
    family: single?.family ?? family,
    retryOf: null,
    request: single && { type: single.family, requestId: single.requestId },
    enabled: single !== undefined,
    active: canProjectPeriodically && single !== undefined,
    poolVersion: monitoring.data?.pool.version,
    policyVersion: single && policyOf(settings.policies, single.family)?.version,
    queue: single && queueToken([single]),
    paused,
    now,
  });

  function reload() {
    monitoring.reload();
    queue.reload();
    batches.reload();
    latest.reload();
    history.page.reload();
    preview.reload();
    alone.reload();
  }

  const reloadRef = useRef(reload);
  reloadRef.current = reload;
  useEffect(() => {
    if (refreshKey > 0) reloadRef.current();
  }, [refreshKey]);

  const hold = useAction(async (request: SettlementRequestRef, deferred: boolean) => {
    await client.admin.settlements.setDeferred(poolId, request, deferred);
    return true;
  });
  const inFlight = monitoring.data?.activeSettlement ?? null;
  const busy = hold.pending || settings.saving || run.pending || pausing.pending;
  const boardBusy = hold.pending || settings.anySaving || run.pending || pausing.pending;
  // One batch at a time per pool: a run in flight or unanswered on any queue
  // holds every queue's run.
  const storageBlocker = run.storageError ? 'Saved run unavailable' : null;
  const blocker =
    storageBlocker ??
    runBlocker({
      preview,
      rows: familyRows,
      now,
      inFlight: inFlight !== null,
      unresolved: run.intent !== undefined,
      paused,
      busy,
    });
  const aloneBlocker =
    storageBlocker ??
    (waiting?.deferred
      ? `${holdLabels.back} first`
      : runBlocker({
          preview: alone,
          rows: single && rows?.[single.family],
          now,
          inFlight: inFlight !== null,
          unresolved: run.intent !== undefined,
          paused,
          busy,
        }));

  async function changeHold(request: SettlementRequestRef, deferred: boolean) {
    setHolding(request.requestId);
    const confirmed = await hold.perform(request, deferred);
    if (confirmed === true) {
      publish([
        {
          id: `settlement-hold:${poolId}:${request.type}:${request.requestId}:${deferred}:${crypto.randomUUID()}`,
          title: deferred ? 'Request deferred' : 'Request resumed',
          detail: `${pool.name} · ${familyInfo(request.type).title}`,
          tone: 'success',
          destination: { kind: 'settlement', poolId },
        },
      ]);
    }
    if (!isLive()) return;
    setHolding(undefined);
    reload();
  }

  /** Runs the batch on screen, and only if it is still this pool's and this queue's. */
  function runPreviewed(shown: SettlementPreview) {
    if (shown.pool.poolId !== poolId || shown.selection.type !== family) return;
    run.run(shown.selection);
  }

  /** Runs the open request alone, and only if the preview on screen is of that request alone. */
  function runAlone(shown: SettlementPreview) {
    if (aloneBlocker !== null || !single || shown.pool.poolId !== poolId || !selectsOnly(shown.selection, single))
      return;
    run.run(shown.selection);
  }

  function selectFamily(next: Family) {
    setFamily(next);
    setRetryOf(null);
    setScreen('queue');
  }

  function reviewRetry(batch: Settlement) {
    const type = batch.requests[0]?.type;
    if (!type) return;
    setFamily(type);
    setRetryOf(batch.settlementId);
    setScreen('queue');
  }

  function open(row: QueueRow, button: HTMLElement) {
    trigger.current = button;
    setSelected(row);
  }

  // The Details button is gone once its row leaves the queue; the search field stays put.
  function restoreFocus() {
    const target = trigger.current?.isConnected ? trigger.current : document.getElementById(searchId);
    target?.focus();
  }

  const info = familyInfo(family);
  const labels = {
    baseLabel: pool.settings.baseInstrumentId.id,
    quoteLabel: pool.settings.quoteInstrumentId.id,
  };
  const holdProps = {
    holding,
    // The venue refuses every hold change while a batch is in flight.
    holdsLocked: inFlight !== null,
    busy,
    now,
  };

  return (
    <>
      <PoolState pool={pool} monitoring={monitoring.data} pausing={pausing} now={now} />

      {monitoring.error ? (
        monitoring.data === undefined ? (
          <ErrorState error={monitoring.error} onRetry={monitoring.reload} />
        ) : (
          <RefreshFailure error={monitoring.error} onRetry={monitoring.reload} />
        )
      ) : null}

      {batches.error ? (
        batches.data === undefined ? (
          <ErrorState error={batches.error} onRetry={batches.reload} />
        ) : (
          <RefreshFailure error={batches.error} onRetry={batches.reload} />
        )
      ) : null}

      {latest.error ? <RefreshFailure error={latest.error} onRetry={latest.reload} /> : null}
      {queue.error && screen !== 'queue' ? <RefreshFailure error={queue.error} onRetry={queue.reload} /> : null}

      {screen !== 'queue' ? <RunNotices run={run} inFlight={null} now={now} /> : null}

      <div className="settlement-section-heading">
        {screen === 'board' ? (
          <h2 ref={screenHeading} tabIndex={-1} className="outline-none">
            Queues
          </h2>
        ) : (
          <div className="settlement-section-title">
            <Button variant="link" className="settlement-back" onClick={() => setScreen('board')}>
              <ArrowLeft size={16} aria-hidden="true" /> Queues
            </Button>
            <h2 ref={screenHeading} tabIndex={-1} className="outline-none">
              {screen === 'history' ? 'History' : info.noun}
            </h2>
          </div>
        )}
        <div className="settlement-section-links">
          <span>One batch at a time per pool</span>
          {screen !== 'history' ? (
            <Button variant="link" onClick={() => setScreen('history')}>
              History <ArrowRight size={14} aria-hidden="true" />
            </Button>
          ) : null}
        </div>
      </div>

      {screen === 'board' ? (
        <QueueOverview
          summaries={summaries}
          policies={settings.policies}
          family={family}
          onSelect={selectFamily}
          now={now}
          monitoring={monitoring.data}
          monitoringUnavailable={monitoring.data === undefined && monitoring.error !== undefined}
          queueUnavailable={queue.data === undefined && queue.error !== undefined}
          paused={paused}
          busy={boardBusy}
          batches={latest.data}
          batchesUnavailable={latest.error !== undefined}
          savingFamilies={FAMILIES.filter(({ type }) => settings.forFamily(type).saving).map(({ type }) => type)}
          modeErrors={Object.fromEntries(FAMILIES.map(({ type }) => [type, settings.forFamily(type).error]))}
          unansweredRunFamily={run.intent?.selection.type}
          runPending={run.pending}
          onReread={(type) => settings.forFamily(type).reread()}
          onModeChange={(type, automaticEnabled) => {
            const current = settings.forFamily(type);
            const saved = current.current.data;
            if (boardBusy || !saved || saved.automaticEnabled === automaticEnabled) return;
            current.save({
              automaticEnabled,
              batchSize: saved.batchSize,
              expectedVersion: saved.version,
            });
          }}
          renderSettings={(type) => (
            <QueueSettings family={familyInfo(type)} settings={settings.forFamily(type)} busy={boardBusy} compact />
          )}
          onBatchDetails={(batch, button) => {
            batchTrigger.current = button;
            setSelectedBatch(batch);
          }}
        />
      ) : null}

      {screen === 'queue' ? (
        <>
          <QueueTable
            family={info}
            actions={
              <>
                <QueueSettings family={info} settings={settings} busy={hold.pending || run.pending} />
                <RunBatch
                  blocker={blocker}
                  pending={run.pending}
                  size={preview.data?.selection.requests.length ?? 0}
                  previewId={previewId}
                  onRun={() => preview.data && runPreviewed(preview.data)}
                />
              </>
            }
            preview={
              <BatchPreview
                // A new queue or a new retry starts with nothing pinned.
                key={`${family}:${retryOf ?? ''}`}
                regionId={previewId}
                family={info}
                retryOf={retryOf}
                preview={preview}
                rows={familyRows}
                batchSize={settings.current.data?.batchSize}
                labels={{ ...labels, lp: pool.settings.lpTokenInstrumentId }}
                inFlight={inFlight}
                run={run}
                busy={hold.pending || settings.saving}
                holding={holding}
                holdsLocked={holdProps.holdsLocked}
                holdError={hold.error}
                now={now}
                onDefer={(request) => void changeHold(request, true)}
                onOpen={open}
                onExitRetry={() => setRetryOf(null)}
              />
            }
            queue={queue}
            rows={familyRows?.filter((row) => !row.deferred)}
            monitoring={monitoring.data}
            view={view}
            onView={setView}
            search={search}
            onSearch={setSearch}
            searchId={searchId}
            onOpen={open}
            {...holdProps}
            onDefer={(request) => void changeHold(request, true)}
          />

          <DeferredList
            family={info}
            rows={familyRows?.filter((row) => row.deferred) ?? []}
            {...holdProps}
            onReturn={(request) => void changeHold(request, false)}
            onOpen={open}
          />
        </>
      ) : null}

      {screen === 'history' ? (
        <BatchHistory
          history={history}
          labels={labels}
          currentStateId={monitoring.data?.pool.reserves.stateId ?? null}
          reviewing={retryOf}
          onReviewRetry={reviewRetry}
          now={now}
        />
      ) : null}

      {displayedBatch ? (
        <BatchDialog
          key={displayedBatch.settlementId}
          batch={displayedBatch}
          labels={labels}
          currentStateId={monitoring.data?.pool.reserves.stateId ?? null}
          now={now}
          onClose={() => setSelectedBatch(undefined)}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            (batchTrigger.current?.isConnected ? batchTrigger.current : screenHeading.current)?.focus();
          }}
        />
      ) : null}

      <RequestDetail
        row={selected}
        left={selected !== undefined && rows !== undefined && live === undefined}
        batches={knownBatches}
        now={now}
        notices={<RunNotices run={run} inFlight={pendingRequest ?? inFlight} now={now} />}
        action={
          waiting ? (
            <RunRequest
              preview={alone}
              blocker={aloneBlocker}
              pending={run.pending}
              lp={pool.settings.lpTokenInstrumentId}
              onRun={() => alone.data && runAlone(alone.data)}
            />
          ) : undefined
        }
        onClose={() => setSelected(undefined)}
        onCloseAutoFocus={restoreFocus}
      />
    </>
  );
}
