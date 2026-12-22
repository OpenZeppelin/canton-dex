import type {
  DepositRequest,
  DexClient,
  LiquidityRequestListQuery,
  LiquidityRequestState,
  RequestOptions,
  SwapRequest,
  WithdrawalRequest,
} from '@canton-dex/client';
import { LiquidityRequestListQuery as ListQuerySchema } from '@canton-dex/shared';
import { useRef } from 'react';
import { useAsync } from '../../app/async';
import { getSwapSettlement, isAccessRefused, type SwapSettlementState } from './helpers';

/** The requests of one pool, each kind newest first as the venue lists it: swaps by ledger position, others by time. */
export interface PoolRequests {
  deposits: DepositRequest[];
  withdrawals: WithdrawalRequest[];
  swaps: SwapRequest[];
}

type ListPage<T> = (
  query: LiquidityRequestListQuery & RequestOptions,
) => Promise<{ items: T[]; nextCursor: string | null }>;

/** How a request kind's list names a request, and whether the venue can still change the request's state. */
interface RequestKind<T> {
  listPage: ListPage<T>;
  getKey: (request: T) => string;
  isOpen: (request: T) => boolean;
}

const maxSearchLength = ListQuerySchema.properties.search.maxLength ?? 0;

/**
 * A liquidity request can change until it settles or its funds are back or given up. An unconfirmed request stays open,
 * since the venue can find its record late.
 */
function isLiquidityRequestOpen(request: LiquidityRequestState) {
  if (request.status === 'pending') return true;
  const { result } = request;
  if (result.outcome === 'settled') return false;
  return result.outcome !== 'not-settled' || result.funds === 'returning';
}

/** A swap request can change until it settles, its funds are back or the trader withdraws an allocation. */
const finalSwapStates: ReadonlySet<SwapSettlementState> = new Set(['settled', 'returned', 'withdrawn']);

const getRequestKey = ({ requestId }: { requestId: string }) => requestId;

/**
 * Reads one kind of the pool's requests, newest first, a page at a time. Without `loaded`, it reads every page. With
 * `loaded`, it reads until it reaches a loaded request and has read again every loaded request that can still change,
 * then puts what it read in front of the loaded requests it did not read again. The search names the pool, but it also
 * matches other fields, so only the requests of the pool itself stay.
 */
async function listPoolRequests<T extends { poolId: string }>(
  { listPage, getKey, isOpen }: RequestKind<T>,
  poolId: string,
  signal: AbortSignal,
  loaded: readonly T[] | undefined,
): Promise<T[]> {
  const loadedKeys = new Set(loaded?.map(getKey));
  const openKeys = new Set(loaded?.filter(isOpen).map(getKey));
  const search = poolId.length <= maxSearchLength ? poolId : undefined;
  const read: T[] = [];
  let reachedLoaded = false;
  let cursor: string | null = null;
  do {
    const page = await listPage({ ...(search && { search }), ...(cursor !== null && { cursor }), signal });
    for (const request of page.items) {
      if (request.poolId !== poolId) continue;
      read.push(request);
      reachedLoaded ||= loadedKeys.has(getKey(request));
      openKeys.delete(getKey(request));
    }
    if (loaded && reachedLoaded && openKeys.size === 0) break;
    cursor = page.nextCursor;
  } while (cursor !== null);
  if (!loaded) return read;
  const readKeys = new Set(read.map(getKey));
  return [...read, ...loaded.filter((request) => !readKeys.has(getKey(request)))];
}

/**
 * The pool's deposit, withdrawal and swap requests. The first read loads every page of each kind. Each later read,
 * every minute or on retry, reads again from the newest page down to the oldest loaded request that can still change,
 * so the history whose state is final is not read again. A refused session or access discards the loaded requests, so
 * the next read loads every page again.
 */
export function usePoolActivity(client: DexClient, poolId: string) {
  const loaded = useRef<PoolRequests>(undefined);
  return useAsync<PoolRequests>(
    async (signal) => {
      const previous = loaded.current;
      // A kind that fails stops the reads of the other kinds.
      const failed = new AbortController();
      const reads = AbortSignal.any([signal, failed.signal]);
      try {
        const [deposits, withdrawals, swaps] = await Promise.all([
          listPoolRequests<DepositRequest>(
            {
              listPage: client.depositRequests.listDepositRequests,
              getKey: getRequestKey,
              isOpen: isLiquidityRequestOpen,
            },
            poolId,
            reads,
            previous?.deposits,
          ),
          listPoolRequests<WithdrawalRequest>(
            {
              listPage: client.withdrawalRequests.listWithdrawalRequests,
              getKey: getRequestKey,
              isOpen: isLiquidityRequestOpen,
            },
            poolId,
            reads,
            previous?.withdrawals,
          ),
          listPoolRequests<SwapRequest>(
            {
              listPage: client.swaps.listSwapRequests,
              getKey: ({ inputAllocation }) => inputAllocation,
              isOpen: (swap) => !finalSwapStates.has(getSwapSettlement(swap).state),
            },
            poolId,
            reads,
            previous?.swaps,
          ),
        ]);
        const requests = { deposits, withdrawals, swaps };
        if (!signal.aborted) loaded.current = requests;
        return requests;
      } catch (cause) {
        failed.abort();
        if (isAccessRefused(cause)) loaded.current = undefined;
        throw cause;
      }
    },
    { pollWhile: () => true },
  );
}
