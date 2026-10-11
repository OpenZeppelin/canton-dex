import type { TaggedRequest } from '@canton-dex/client';
import { useRef, type ReactNode } from 'react';
import { useDexClient } from '../../app/runtime';
import { useAsync } from '../../app/useAsync';
import { errorCode, type TokenBalance } from '../../lib/api/types';
import { formatExact, isZeroAmount } from '../../lib/decimal';
import { Card, CardHeader } from '../../ui/Card';
import { AsyncSection, EmptyState } from '../../ui/States';
import { TokenLogo } from '../../ui/TokenLogo';
import type { WalletSigner } from '../wallet/signing';
import { LockedFunds } from './LockedFunds';

/** One instrument is its administrator and that administrator's own id for it. */
function keyOf(balance: TokenBalance): string {
  return `${balance.instrument.admin}/${balance.instrument.id}`;
}

/**
 * Empty rows go last, so what the trader holds is what they see first. The
 * sort is stable, so the venue's own order survives inside each group.
 */
function held(balances: readonly TokenBalance[]): TokenBalance[] {
  return [...balances].sort((left, right) => Number(isZeroAmount(left.total)) - Number(isZeroAmount(right.total)));
}

/**
 * What the trader holds, as the ledger reported it at one offset.
 *
 * Available is what a swap can be signed for now. Locked is not gone: an
 * allocation a request made reserves it, and it returns if that request is
 * reclaimed. The locked part opens pending requests for that instrument. Nothing here
 * is priced, converted or totalled across instruments, because the venue
 * reports no price for any of them.
 */
export function Holdings({
  signer,
  openPoolIds,
  onOpenActivity,
}: {
  signer: WalletSigner;
  openPoolIds: readonly string[];
  onOpenActivity: (item: TaggedRequest) => void;
}) {
  const client = useDexClient();
  const heading = useRef<HTMLHeadingElement>(null);
  const balances = useAsync((signal) => client.tokens.balances({ signal }), [client], {
    pollWhile: () => true,
    intervalMs: 10_000,
  });

  // A deployment that serves no balances has none to show, so this says
  // nothing rather than reporting a route as a failure.
  if (balances.data === undefined && errorCode(balances.error) === 'NOT_FOUND') return null;

  return (
    <Card>
      <CardHeader title="Holdings" titleRef={heading} titleTabIndex={-1} />
      <AsyncSection result={balances} label="Loading your balances" rows={3}>
        {(tokens) =>
          tokens.balances.length === 0 ? (
            <EmptyState title="No tokens yet" />
          ) : (
            <ul className="flex flex-col">
              {held(tokens.balances).map((balance) => (
                <Holding
                  key={keyOf(balance)}
                  balance={balance}
                  locked={
                    <LockedFunds
                      balance={balance}
                      balances={tokens.balances}
                      signer={signer}
                      openPoolIds={openPoolIds}
                      onReclaimed={balances.reload}
                      onOpenActivity={onOpenActivity}
                      fallbackFocus={heading}
                    />
                  }
                />
              ))}
            </ul>
          )
        }
      </AsyncSection>
    </Card>
  );
}

function Holding({ balance, locked: lockedFunds }: { balance: TokenBalance; locked: ReactNode }) {
  return (
    <li className="flex flex-col gap-2 border-b px-6 py-5 last:border-b-0">
      <div className="flex items-center gap-3">
        <TokenLogo symbol={balance.symbol} seed={keyOf(balance)} />
        <div className="flex min-w-0 flex-1 flex-col [&>*]:truncate">
          <span className="text-sm font-semibold">{balance.symbol}</span>
          <span className="text-muted-foreground text-xs font-mono" title={balance.instrument.id}>
            {balance.instrument.id}
          </span>
        </div>
        <div className="flex min-w-0 max-w-[55%] flex-col items-end text-right">
          {/* At the instrument's own precision: a whole satoshi shown to six
              places would read as nothing. */}
          <span className="text-xl font-semibold tracking-tight tabular-nums [overflow-wrap:anywhere]">
            {formatExact(balance.available, balance.decimals)}
          </span>
          <span className="text-muted-foreground text-xs">available</span>
        </div>
      </div>
      {lockedFunds}
    </li>
  );
}
