import {
  Banner,
  Button,
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
  LoadingButton,
} from '@openzeppelin/ui-components';
import type { TaggedRequest } from '@canton-dex/client';
import { useEffect, useId, useRef, useState, type RefObject } from 'react';
import { useDexClient } from '../../app/runtime';
import { pollingInterval } from '../../app/polling';
import { useAsync, useChange } from '../../app/useAsync';
import { useNow } from '../../app/useNow';
import type { InstrumentId, LiquidityStatus, SwapStatus, TokenBalance } from '../../lib/api/types';
import { formatExact, isZeroAmount } from '../../lib/decimal';
import {
  formatCountdown,
  formatDateTime,
  liquidityStatusLabels,
  liquidityStatusTones,
  swapStatusLabels,
  swapStatusTones,
} from '../../lib/labels';
import { StatusBadge } from '../../ui/Badge';
import { AsyncSection } from '../../ui/States';
import { lacksPoolAccess } from '../onboarding/progress';
import { hasPendingLiquidityOperation } from '../liquidity/terms';
import { hasPendingSwapOperation } from '../swap/terms';
import { useSwapReclaim } from '../swap/reclaim';
import { walletMessage, type WalletSigner } from '../wallet/signing';
import { WalletAction } from '../wallet/WalletAction';

/** Sent, and neither settled nor released: the allocations can still hold funds. */
const SWAP_LOCKS = new Set<SwapStatus>([
  'SUBMITTING',
  'UNRESOLVED',
  'READY',
  'BLOCKED',
  'SETTLING',
  'EXPIRED',
  'WITHDRAWING',
  'WITHDRAWAL_UNRESOLVED',
  'CANCELLING',
]);
const LIQUIDITY_LOCKS = new Set<LiquidityStatus>([
  'SUBMITTING',
  'UNRESOLVED',
  'READY',
  'BLOCKED',
  'SETTLING',
  'EXPIRED',
  'RECOVERING',
  'RECOVERY_UNRESOLVED',
  'CANCELLING',
]);

/** The most recent requests shown in the dialog. Activity keeps its older pages. */
const LISTED = 100;

interface Lock {
  item: TaggedRequest;
  /** The original signed input, which may differ from funds still locked. */
  amount: string;
}

function sameInstrument(left: InstrumentId, right: InstrumentId): boolean {
  return left.admin === right.admin && left.id === right.id;
}

/** Pending requests for this instrument and their original signed inputs. */
function locksOf(items: readonly TaggedRequest[], instrument: InstrumentId): Lock[] {
  return items.flatMap((item): Lock[] => {
    if (item.type === 'swap') {
      const swap = item.request;
      return SWAP_LOCKS.has(swap.status) && sameInstrument(swap.inputInstrument, instrument)
        ? [{ item, amount: swap.amountIn }]
        : [];
    }
    if (!LIQUIDITY_LOCKS.has(item.request.status)) return [];
    if (item.type === 'withdraw') {
      const { terms } = item.request;
      return sameInstrument(terms.lpInstrument, instrument) ? [{ item, amount: terms.lpAmount }] : [];
    }
    const { terms } = item.request;
    if (sameInstrument(terms.baseInstrument, instrument)) return [{ item, amount: terms.maxBaseAmount }];
    if (sameInstrument(terms.quoteInstrument, instrument)) return [{ item, amount: terms.maxQuoteAmount }];
    return [];
  });
}

function requestId(item: TaggedRequest): string {
  return item.type === 'swap' ? item.request.swapId : item.request.requestId;
}

function deadlineOf(item: TaggedRequest): string {
  return item.type === 'swap' ? item.request.settlementDeadline : item.request.terms.settlementDeadline;
}

/**
 * The locked part of one holding, which opens pending requests for its instrument.
 *
 * A request releases its allocations when it settles. Before that, only its
 * settlement deadline lets the trader take them back: the pool relies on them
 * until then. So a reclaim is offered only once the venue reports one possible.
 */
export function LockedFunds({
  balance,
  balances,
  signer,
  openPoolIds,
  onReclaimed,
  onOpenActivity,
  fallbackFocus,
}: {
  balance: TokenBalance;
  /** Every holding, which names the instruments a wallet prompt shows. */
  balances: readonly TokenBalance[];
  signer: WalletSigner;
  openPoolIds: readonly string[];
  onReclaimed: () => void;
  onOpenActivity: (item: TaggedRequest) => void;
  fallbackFocus: RefObject<HTMLHeadingElement | null>;
}) {
  const [open, setOpen] = useState(false);
  const amount = formatExact(balance.locked, balance.decimals);
  const locked = !isZeroAmount(balance.locked);
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      {locked ? (
        <p className="text-muted-foreground text-right text-xs tabular-nums [overflow-wrap:anywhere]">
          <DialogTrigger asChild>
            <Button
              type="button"
              variant="link"
              size="sm"
              className="text-foreground decoration-border hover:decoration-current hover:text-primary h-auto p-0 text-xs underline underline-offset-[3px]"
              aria-label={`${amount} locked. Show what locks ${balance.symbol}`}
            >
              {amount} locked
            </Button>
          </DialogTrigger>{' '}
          · {formatExact(balance.total, balance.decimals)} total
        </p>
      ) : null}
      <DialogContent
        aria-describedby={undefined}
        className="detail-dialog dx-flow-dialog sm:max-w-2xl"
        onCloseAutoFocus={(event) => {
          if (!locked) {
            event.preventDefault();
            fallbackFocus.current?.focus();
          }
        }}
      >
        <DialogHeader>
          <DialogTitle>Locked {balance.symbol}</DialogTitle>
        </DialogHeader>
        {open ? (
          <LockedRequests
            balance={balance}
            balances={balances}
            signer={signer}
            openPoolIds={openPoolIds}
            onReclaimed={onReclaimed}
            onOpenActivity={(item) => {
              setOpen(false);
              onOpenActivity(item);
            }}
          />
        ) : null}
      </DialogContent>
    </Dialog>
  );
}

function LockedRequests({
  balance,
  balances,
  signer,
  openPoolIds,
  onReclaimed,
  onOpenActivity,
}: {
  balance: TokenBalance;
  balances: readonly TokenBalance[];
  signer: WalletSigner;
  openPoolIds: readonly string[];
  onReclaimed: () => void;
  onOpenActivity: (item: TaggedRequest) => void;
}) {
  const client = useDexClient();
  const activity = useAsync((signal) => client.activity({ limit: LISTED }, { signal }), [client], {
    pollWhile: (page) =>
      page.items.some((item) =>
        item.type === 'swap' ? SWAP_LOCKS.has(item.request.status) : LIQUIDITY_LOCKS.has(item.request.status),
      ),
    intervalMs: (page) =>
      pollingInterval(
        page?.items.some((item) =>
          item.type === 'swap' ? hasPendingSwapOperation(item.request) : hasPendingLiquidityOperation(item.request),
        ) ?? false,
      ),
  });
  const reclaim = useSwapReclaim(signer, balances, openPoolIds);
  const [reclaiming, setReclaiming] = useState<string>();
  const reclaimed = activity.data?.items.some(
    (item) => item.type === 'swap' && item.request.swapId === reclaiming && item.request.status === 'WITHDRAWN',
  );
  const locks = activity.data ? locksOf(activity.data.items, balance.instrument) : [];
  const now = useNow(locks.some(({ item }) => Date.parse(deadlineOf(item)) > Date.now()));
  const futureDeadlines = useRef(new Set<string>());

  // Opening the dialog reads both its requests and the current ledger balance.
  useEffect(onReclaimed, [onReclaimed]);
  useChange(
    activity.data?.items
      .map(
        (item) =>
          `${item.type}:${requestId(item)}:${item.request.status}:${item.request.updateId}:${item.request.allocationCids.join(',')}`,
      )
      .join('|'),
    onReclaimed,
  );
  useEffect(() => {
    const crossed = locks.some(
      ({ item }) => futureDeadlines.current.has(requestId(item)) && Date.parse(deadlineOf(item)) <= now,
    );
    futureDeadlines.current = new Set(
      locks.filter(({ item }) => Date.parse(deadlineOf(item)) > now).map(({ item }) => requestId(item)),
    );
    if (crossed) activity.reload();
  }, [locks, now, activity.reload]);

  return (
    <div className="flex flex-col gap-4">
      <p className="text-muted-foreground text-sm">
        <span className="text-foreground font-medium">
          {formatExact(balance.locked, balance.decimals)} {balance.symbol} locked.
        </span>{' '}
        Requested amounts show the original signed inputs and can differ from funds still locked.
      </p>
      {reclaim.error && !reclaimed ? (
        <Banner variant="error" size="compact" dismissible={false}>
          {walletMessage(reclaim.error)}
        </Banner>
      ) : null}
      {reclaimed ? (
        <Banner variant="success" size="compact" dismissible={false}>
          Your locked assets have been reclaimed.
        </Banner>
      ) : null}
      <AsyncSection result={activity} label="Loading pending requests" rows={2}>
        {() => (
          <>
            {locks.length > 0 ? (
              <ul className="flex flex-col divide-y">
                {locks.map((lock) => (
                  <LockedRequest
                    key={`${lock.item.type}:${requestId(lock.item)}`}
                    lock={lock}
                    balance={balance}
                    now={now}
                    busy={reclaim.pending && reclaiming === requestId(lock.item)}
                    pending={reclaim.pending}
                    accessRequired={
                      lock.item.type === 'swap' &&
                      (!openPoolIds.includes(lock.item.request.poolId) ||
                        (lacksPoolAccess(reclaim.error) && reclaiming === requestId(lock.item)))
                    }
                    onReclaim={async () => {
                      if (lock.item.type !== 'swap') return;
                      setReclaiming(lock.item.request.swapId);
                      await reclaim.perform(lock.item.request);
                      // A failed response can still follow a submitted reclaim.
                      activity.reload();
                      onReclaimed();
                    }}
                    onOpenActivity={() => onOpenActivity(lock.item)}
                  />
                ))}
              </ul>
            ) : null}
            {activity.data?.nextCursor ? (
              <p className="text-muted-foreground text-sm">More requests are available in your activity.</p>
            ) : null}
            {locks.length === 0 ? (
              <p className="text-muted-foreground text-sm">
                No pending request for {balance.symbol} is listed on this page.
              </p>
            ) : null}
          </>
        )}
      </AsyncSection>
    </div>
  );
}

function LockedRequest({
  lock: { item, amount },
  balance,
  now,
  busy,
  pending,
  accessRequired,
  onReclaim,
  onOpenActivity,
}: {
  lock: Lock;
  balance: TokenBalance;
  now: number;
  busy: boolean;
  pending: boolean;
  accessRequired: boolean;
  onReclaim: () => void;
  onOpenActivity: () => void;
}) {
  const reasonId = useId();
  const deadline = deadlineOf(item);
  const elapsed = Date.parse(deadline) <= now;
  const poolName = item.type === 'swap' ? item.request.poolName : item.request.terms.poolName;
  const kind = item.type === 'swap' ? 'Swap' : item.type === 'deposit' ? 'Deposit' : 'Withdrawal';
  const status =
    item.type === 'swap'
      ? {
          label: swapStatusLabels[item.request.status],
          tone: swapStatusTones[item.request.status],
        }
      : {
          label: liquidityStatusLabels[item.request.status],
          tone: liquidityStatusTones[item.request.status],
        };
  const reclaimable = item.type === 'swap' && item.request.canWithdraw;
  return (
    <li className="flex flex-col gap-2 py-4 first:pt-0 last:pb-0">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="font-medium">
          {kind} · {poolName}
        </span>
        <StatusBadge tone={status.tone} label={status.label} />
      </div>
      <p className="text-sm tabular-nums">
        Requested: {formatExact(amount, balance.decimals)} {balance.symbol} · Settles by {formatDateTime(deadline)}
      </p>
      {item.request.allocationCids.length === 0 ? (
        <p className="text-muted-foreground text-xs">Funding has not been confirmed.</p>
      ) : !elapsed ? (
        <p className="text-muted-foreground text-xs" aria-live="polite">
          The settlement deadline is in {formatCountdown(deadline, now)}.
        </p>
      ) : item.type !== 'swap' && item.request.canRecover ? (
        <p className="text-muted-foreground text-xs">You can recover it from your activity.</p>
      ) : null}
      <div className="flex flex-wrap items-center justify-end gap-2">
        <Button size="sm" variant="ghost" onClick={onOpenActivity}>
          Open in activity
        </Button>
        {reclaimable ? (
          <WalletAction
            size="sm"
            variant="secondary"
            aria-label={`Connect wallet to reclaim the swap in ${poolName}`}
            disabled={pending}
          >
            <LoadingButton
              size="sm"
              variant="secondary"
              loading={busy}
              disabled={pending || accessRequired}
              aria-describedby={accessRequired ? reasonId : undefined}
              onClick={onReclaim}
            >
              Reclaim
            </LoadingButton>
          </WalletAction>
        ) : null}
      </div>
      {reclaimable && accessRequired ? (
        <span id={reasonId} className="text-right text-muted-foreground text-xs">
          Pool access is required.
        </span>
      ) : null}
    </li>
  );
}
