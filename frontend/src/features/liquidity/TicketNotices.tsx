import { Banner } from '@openzeppelin/ui-components';
import { venueErrorCode, type LiquidityRequest } from '../../lib/api/types';
import { formatCountdown, liquidityStatusLabels } from '../../lib/labels';
import { Disclosure } from '../../ui/Disclosure';
import { Mono } from '../../ui/Mono';
import { walletMessage } from '../wallet/signing';

/** Submit refusals the venue returns before dispatching, leaving the request PREPARED. */
const REFUSED_BEFORE_DISPATCH = new Set([
  'PREPARATION_EXPIRED',
  'DEADLINE_ELAPSED',
  'POOL_ACCESS_REQUIRED',
  'POOL_PAUSED',
]);

const TITLES = new Map([
  ['QUOTE_EXPIRED', 'Quote expired'],
  ['PREPARATION_EXPIRED', 'Signing window closed'],
  ['DEADLINE_ELAPSED', 'Deadline elapsed'],
  ['POOL_PAUSED', 'Pool paused'],
]);

/** The heading of a refusal the venue named, where a ticket gives it one. */
export function refusalTitle(error: unknown): string | undefined {
  return TITLES.get(venueErrorCode(error) ?? '');
}

/** True when a failed submit certainly sent nothing, so a new quote is the way on. */
export function refusedBeforeDispatch(error: unknown): boolean {
  return REFUSED_BEFORE_DISPATCH.has(venueErrorCode(error) ?? '');
}

/**
 * Where a ticket's last request stands. A request already with the venue hides
 * the transport error, which would otherwise read as an invitation to re-sign.
 */
export function TicketNotices({
  error,
  stale,
  unresolved,
  submitted,
}: {
  error: Error | undefined;
  /** The venue refused to prepare this quote again. */
  stale: boolean;
  unresolved: string | undefined;
  submitted: LiquidityRequest | undefined;
}) {
  const title = refusalTitle(error);
  return (
    <>
      {error && !stale && !unresolved ? (
        <Banner variant="error" title={title} size="compact" dismissible={false}>
          {walletMessage(error)}
        </Banner>
      ) : null}
      {stale ? (
        <Banner variant="warning" size="compact" dismissible={false}>
          This quote already has a request
        </Banner>
      ) : null}
      {unresolved ? (
        <div className="liquidity-receipt">
          <Banner variant="warning" title="Checking confirmation" size="compact" dismissible={false}>
            Your signature has been sent. No new signature is needed.
          </Banner>
          <Disclosure summary="Request reference">
            <Mono>{unresolved}</Mono>
          </Disclosure>
        </div>
      ) : null}
      {submitted && !unresolved ? (
        <div className="liquidity-receipt">
          <Banner variant="info" title={liquidityStatusLabels[submitted.status]} size="compact" dismissible={false}>
            {submitted.status === 'SETTLED'
              ? 'The ledger confirmed settlement.'
              : 'View activity for the current outcome and recovery options.'}
          </Banner>
          <Disclosure summary="Request reference">
            <Mono>{submitted.requestId}</Mono>
          </Disclosure>
        </div>
      ) : null}
    </>
  );
}

export function quoteExpiry(quoteExpiresAt: string, now: number) {
  const expired = Date.parse(quoteExpiresAt) <= now;
  return {
    expired,
    item: {
      label: 'Quote expires',
      value: <span aria-live="polite">{expired ? 'Expired' : `in ${formatCountdown(quoteExpiresAt, now)}`}</span>,
    },
  };
}
