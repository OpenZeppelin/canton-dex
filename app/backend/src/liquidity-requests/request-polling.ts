import type { CancelReason, LiquidityRequestKind } from '@canton-dex/shared';
import type { PollingPass } from '../settlements/polling.js';
import type { KindSettlementRequest } from './store.js';
import { returnUnsettledRequestFunds } from './workflow.js';

/**
 * The passes of a liquidity request kind beside settlement: recording the requests Canton recorded and returning the
 * funds of those that closed without settling.
 */
export function createRequestPasses<K extends LiquidityRequestKind>(
  kind: K,
  ledger: {
    returnRequestFunds: (poolId: string, request: KindSettlementRequest<K>, reason: CancelReason) => Promise<void>;
  },
  recordRequests: PollingPass['run'],
): PollingPass[] {
  return [
    { failureMessage: 'Recording liquidity requests failed', run: recordRequests },
    {
      failureMessage: 'Returning liquidity request funds failed',
      run: (db, onError) => returnUnsettledRequestFunds(db, kind, ledger, onError),
    },
  ];
}
