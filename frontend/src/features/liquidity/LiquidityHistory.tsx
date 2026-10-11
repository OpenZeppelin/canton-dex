import {
  Banner,
  CardContent,
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  LoadingButton as Button,
} from '@openzeppelin/ui-components';
import { Minus, Plus } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import { useAction, useLive } from '../../app/useAsync';
import { useWalletConnection } from '../../app/walletConnection';
import type { LiquidityPreparation, LiquidityRequest, SubmitSignatureInput, TokenBalance } from '../../lib/api/types';
import { formatDateTime, liquidityStatusLabels, liquidityStatusTones, shortContract } from '../../lib/labels';
import { newestRequest } from '../../lib/requestSnapshot';
import { StatusBadge } from '../../ui/Badge';
import { Card, CardHeader, DataList } from '../../ui/Card';
import { DetailDialog } from '../../ui/DetailDialog';
import { Disclosure } from '../../ui/Disclosure';
import { Mono, References } from '../../ui/Mono';
import { AsyncSection, EmptyState } from '../../ui/States';
import { SigningWindowExpired, walletMessage, type WalletSigner } from '../wallet/signing';
import { WalletAction } from '../wallet/WalletAction';
import { lacksPoolAccess } from '../onboarding/progress';
import { effectUnit, recoveryLine, requestAmounts, settledItems } from './terms';
import type { RequestHistory } from './useRequestHistory';

type RecoveryPreparation = LiquidityPreparation<unknown>;

/**
 * One kind of liquidity request, newest first. A recovery is shown before it
 * is signed, so the trader reads what it returns and what it only releases.
 * Only a pool the trader's access opens offers a recovery.
 */
export function LiquidityHistory<R extends LiquidityRequest>({
  title,
  history,
  balances,
  signer,
  openPoolIds,
  prepareRecovery,
  onRecovered,
}: {
  title: string;
  history: RequestHistory<R>;
  balances: readonly TokenBalance[];
  signer: WalletSigner;
  openPoolIds: readonly string[];
  prepareRecovery: (requestId: string) => Promise<RecoveryPreparation>;
  onRecovered: () => void;
}) {
  const titleId = useId();
  const live = useLive();
  const { ready: walletReady } = useWalletConnection();
  const currentPoolIds = useRef(openPoolIds);
  currentPoolIds.current = openPoolIds;
  const canRecover = (poolId: string) => live() && currentPoolIds.current.includes(poolId);
  const [preparing, setPreparing] = useState<string>();
  const [draft, setDraft] = useState<{
    request: R;
    preparation: RecoveryPreparation;
  }>();
  const recoveryTrigger = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (draft && !openPoolIds.includes(draft.request.terms.poolId)) setDraft(undefined);
  }, [draft, openPoolIds]);

  const prepare = useAction(async (request: R) => {
    if (!walletReady || !canRecover(request.terms.poolId) || history.recoverySubmissions[request.requestId]) return;
    recover.clearError();
    retry.clearError();
    setPreparing(request.requestId);
    const preparation = await prepareRecovery(request.requestId);
    if (canRecover(request.terms.poolId)) setDraft({ request, preparation });
  });

  const recover = useAction(async ({ request, preparation }: NonNullable<typeof draft>) => {
    if (!walletReady || !canRecover(request.terms.poolId) || history.recoverySubmissions[request.requestId]) return;
    const effects = preparation.recoveryEffects;
    const lp = request.terms.lpInstrument;
    const signature = await signer
      .sign(preparation, {
        operation: 'Recover funds',
        tokenSymbol: [...new Set(effects.map((effect) => effectUnit(effect, balances, lp)))].join(', '),
        amount: effects.map((effect) => recoveryLine(effect, balances, lp)).join('; '),
        recipient: request.terms.poolName,
        sender: request.terms.trader,
      })
      .catch((cause) => {
        if (cause instanceof SigningWindowExpired && live()) setDraft(undefined);
        throw cause;
      });
    if (!canRecover(request.terms.poolId)) return;
    setDraft(undefined);
    return dispatch(request.requestId, { preparationId: preparation.preparationId, signature });
  });
  const retry = useAction(async (request: R, input: SubmitSignatureInput) => {
    if (!canRecover(request.terms.poolId)) return;
    recover.clearError();
    return dispatch(request.requestId, input);
  });

  async function dispatch(requestId: string, input: SubmitSignatureInput) {
    try {
      return await history.submitRecovery(requestId, input);
    } finally {
      if (live()) onRecovered();
    }
  }

  const error = prepare.error ?? recover.error ?? retry.error;
  const busy = prepare.pending || recover.pending || retry.pending;
  const selected =
    history.selectedId !== undefined && history.selected?.data?.requestId === history.selectedId
      ? history.selected.data
      : undefined;
  const selectedRequest = newestRequest(
    selected,
    history.activity.data?.items.find(
      (request) =>
        request.requestId === history.selectedId && (selected === undefined || request.kind === selected.kind),
    ),
  );

  function requestRow(request: R, selected = false) {
    const { offered, outcome } = requestAmounts(request, balances);
    const sent = history.recoverySubmissions[request.requestId];
    const reason =
      !openPoolIds.includes(request.terms.poolId) || (lacksPoolAccess(error) && preparing === request.requestId)
        ? 'Pool access is required.'
        : draft !== undefined
          ? 'Finish or cancel the open recovery first.'
          : undefined;
    const reasonId = `${titleId}-recover-${request.requestId}`;
    return (
      <article key={request.requestId} className="liquidity-activity-row">
        <div className="liquidity-activity-heading">
          <span className="liquidity-activity-icon" aria-hidden="true">
            {request.kind === 'DEPOSIT' ? <Plus size={19} /> : <Minus size={19} />}
          </span>
          <div className="liquidity-activity-title">
            <h3>{request.terms.poolName}</h3>
            <span>{formatDateTime(request.createdAt)}</span>
          </div>
          <StatusBadge
            tone={liquidityStatusTones[request.status]}
            dot={request.status === 'SETTLING'}
            label={liquidityStatusLabels[request.status]}
          />
        </div>
        <DataList
          variant="summary"
          items={[
            { label: 'Offered', value: offered },
            { label: 'Outcome', value: outcome },
            {
              label: 'Settles by',
              value: formatDateTime(request.terms.settlementDeadline),
            },
          ]}
        />
        <div className="liquidity-activity-actions">
          {request.canRecover && sent ? (
            <Button
              size="sm"
              variant="secondary"
              loading={sent.pending}
              disabled={busy || sent.pending || reason !== undefined}
              aria-describedby={reasonId}
              onClick={() => void retry.perform(request, sent.input)}
            >
              Retry recovery
            </Button>
          ) : request.canRecover ? (
            <WalletAction
              size="sm"
              variant="secondary"
              aria-label={`Connect wallet to recover liquidity in ${request.terms.poolName}`}
              disabled={busy}
            >
              <Button
                size="sm"
                variant="secondary"
                loading={prepare.pending && preparing === request.requestId}
                disabled={busy || reason !== undefined}
                aria-describedby={reason ? reasonId : undefined}
                onClick={(event) => {
                  recoveryTrigger.current = event.currentTarget;
                  void prepare.perform(request);
                }}
              >
                Recover funds
              </Button>
            </WalletAction>
          ) : null}
          <RequestDetail request={request} balances={balances} defaultOpen={selected} />
        </div>
        {request.canRecover && (reason || sent) ? (
          <span id={reasonId} className="text-muted-foreground text-xs">
            {reason ?? 'Checking recovery confirmation. No new signature is needed.'}
          </span>
        ) : null}
      </article>
    );
  }

  return (
    <Card>
      <CardHeader title={title} titleId={titleId} />

      {history.recovering ? (
        <CardContent className="p-5">
          <Banner variant="warning" title="Checking confirmation" size="compact" dismissible={false}>
            No new signature is needed.
          </Banner>
          <Disclosure summary="Request reference">
            <Mono>{history.recovering}</Mono>
          </Disclosure>
        </CardContent>
      ) : null}

      {error && !draft ? (
        <CardContent className="p-5">
          <Banner variant="error" size="compact" dismissible={false}>
            {walletMessage(error)}
          </Banner>
        </CardContent>
      ) : null}

      <Dialog
        open={draft !== undefined}
        onOpenChange={(next) => {
          if (!next && !busy) setDraft(undefined);
        }}
      >
        <DialogContent
          className="detail-dialog dx-flow-dialog"
          aria-describedby={undefined}
          onCloseAutoFocus={(event) => {
            if (recoveryTrigger.current?.isConnected) {
              event.preventDefault();
              recoveryTrigger.current.focus();
            }
          }}
        >
          {draft ? (
            <>
              <DialogHeader>
                <DialogTitle>Review recovery · {draft.request.terms.poolName}</DialogTitle>
              </DialogHeader>
              <Banner variant="info" size="compact" dismissible={false}>
                Nothing is recovered until the ledger confirms it.
              </Banner>
              {error ? (
                <Banner variant="error" size="compact" dismissible={false}>
                  {walletMessage(error)}
                </Banner>
              ) : null}
              <ul className="flex flex-col gap-1 text-sm" aria-label="What this recovery releases">
                {draft.preparation.recoveryEffects.map((effect) => (
                  <li key={effect.allocationCid}>{recoveryLine(effect, balances, draft.request.terms.lpInstrument)}</li>
                ))}
              </ul>
              <div className="flex items-center gap-3">
                <WalletAction
                  size="sm"
                  aria-label={`Connect wallet to sign the liquidity recovery in ${draft.request.terms.poolName}`}
                  disabled={busy}
                >
                  <Button
                    size="sm"
                    loading={recover.pending}
                    disabled={busy || !openPoolIds.includes(draft.request.terms.poolId)}
                    onClick={() => void recover.perform(draft)}
                  >
                    Sign recovery
                  </Button>
                </WalletAction>
                <Button size="sm" variant="ghost" disabled={busy} onClick={() => setDraft(undefined)}>
                  Cancel
                </Button>
              </div>
            </>
          ) : null}
        </DialogContent>
      </Dialog>

      {history.selected ? (
        <CardContent className="border-primary-border border-b p-5">
          <h3 className="mb-3 text-sm font-medium">Selected request</h3>
          <AsyncSection
            result={{ ...history.selected, data: selectedRequest }}
            label="Loading selected request"
            rows={1}
          >
            {(request) => <div className="liquidity-activity-list">{requestRow(request, true)}</div>}
          </AsyncSection>
        </CardContent>
      ) : null}

      <AsyncSection result={history.activity} label={`Loading ${title.toLowerCase()}`} rows={3}>
        {(page) =>
          page.items.length === 0 && selectedRequest === undefined ? (
            <EmptyState title="Nothing here yet" />
          ) : (
            <div className="liquidity-activity-list" aria-labelledby={titleId}>
              {page.items
                .filter(
                  (request) =>
                    selectedRequest === undefined ||
                    request.requestId !== selectedRequest.requestId ||
                    request.kind !== selectedRequest.kind,
                )
                .map((request) => requestRow(request))}
            </div>
          )
        }
      </AsyncSection>

      {history.olderCursor || history.canShowNewer ? (
        <CardContent className="p-5">
          <div className="flex items-center gap-3">
            <Button size="sm" variant="secondary" disabled={!history.canShowNewer} onClick={history.showNewer}>
              Newer
            </Button>
            <Button
              size="sm"
              variant="secondary"
              disabled={history.olderCursor === undefined}
              onClick={() => history.olderCursor && history.showOlder(history.olderCursor)}
            >
              Older
            </Button>
          </div>
        </CardContent>
      ) : null}
    </Card>
  );
}

function RequestDetail({
  request,
  balances,
  defaultOpen = false,
}: {
  request: LiquidityRequest;
  balances: readonly TokenBalance[];
  defaultOpen?: boolean;
}) {
  const kind = request.kind === 'DEPOSIT' ? 'deposit' : 'withdrawal';
  const short = shortContract(request.requestId);
  const { offered, outcome } = requestAmounts(request, balances);
  const settled = settledItems(request, balances);
  const { lpInstrument } = request.terms;
  return (
    <DetailDialog
      title={`${request.terms.poolName} ${kind} ${short}`}
      label={`Details for ${kind} ${short}`}
      defaultOpen={defaultOpen}
    >
      <DataList
        items={[
          { label: 'Status', value: liquidityStatusLabels[request.status] },
          { label: 'Offered', value: offered },
          // Until a batch settles it, the outcome is the floor the trader signed.
          ...(settled.length > 0 ? settled : [{ label: 'Outcome', value: outcome }]),
          { label: 'Request', value: <Mono>{request.requestId}</Mono> },
          {
            label: 'Arrival',
            value: request.arrivalSequence === null ? 'Not queued yet' : `#${request.arrivalSequence}`,
          },
          {
            label: 'LP token',
            value: (
              <span className="flex flex-col wrap-anywhere">
                <Mono>{lpInstrument.id}</Mono>
                <span className="text-muted-foreground text-xs">
                  admin <Mono>{lpInstrument.admin}</Mono>
                </span>
              </span>
            ),
          },
          {
            label: 'Allocation references',
            value: request.allocationCids.length === 0 ? 'None recorded' : <References ids={request.allocationCids} />,
          },
          {
            label: 'Ledger update',
            value: request.updateId ? <Mono>{request.updateId}</Mono> : 'Not confirmed yet',
          },
          ...(request.error
            ? [
                {
                  label: 'Reported problem',
                  value: `${request.errorCode ?? ''} ${request.error}`.trim(),
                },
              ]
            : []),
        ]}
      />
    </DetailDialog>
  );
}
