import type { Balance, DexClient, PoolSummary } from '@canton-dex/client';
import { useCallback } from 'react';
import { useAsync } from '../../app/async';
import { formatPoolPair } from '../pools/helpers';

/** A balance with the name that the trader reads. */
export interface NamedBalance extends Balance {
  /** The pool's pair for its LP token, such as `dCBTC/cUSDC`, or the instrument ID of any other token. */
  name: string;
  /** The instrument ID and its admin, which tell apart two tokens of one name. */
  identity: string;
  isLp: boolean;
  /** True when `name` is the pair of the one pool whose LP token this is. `BalanceName` then adds an LP badge. */
  isNamedByPool: boolean;
}

const compareText = (left: string, right: string) => left.localeCompare(right);

/**
 * Names each balance and orders them: other tokens first, then LP tokens, each by name, admin and instrument ID. An LP
 * token is the LP instrument of a known pool, by its admin and its ID, so a token of another admin keeps its own row
 * and name. Only one pool can name it, by its pair: a token of no known pool, or of more than one, keeps its instrument
 * ID.
 */
export function listNamedBalances(
  balances: readonly Balance[],
  pools: readonly PoolSummary[] | undefined,
): NamedBalance[] {
  return balances
    .map((balance) => {
      const { admin, instrumentId } = balance;
      const matches = pools?.filter(({ lpAdmin, lpSymbol }) => lpAdmin === admin && lpSymbol === instrumentId) ?? [];
      const [pool] = matches;
      const isNamedByPool = pool !== undefined && matches.length === 1;
      return {
        ...balance,
        name: isNamedByPool ? formatPoolPair(pool) : instrumentId,
        identity: `${instrumentId} · ${admin}`,
        isLp: pool !== undefined,
        isNamedByPool,
      };
    })
    .toSorted(
      (left, right) =>
        Number(left.isLp) - Number(right.isLp) ||
        compareText(left.name, right.name) ||
        compareText(left.admin, right.admin) ||
        compareText(left.instrumentId, right.instrumentId),
    );
}

/**
 * The verified party's balances with their names, once `enabled`. The pools only name the LP tokens, so a failed read
 * of the pools keeps the balances, each with its instrument ID. `reload` reads both again.
 */
export function useNamedBalances(client: DexClient, enabled: boolean) {
  const balances = useAsync((signal) => client.faucet.listBalances({ signal }), { enabled });
  const pools = useAsync((signal) => client.pools.listPools({ signal }), { enabled });
  const { reload: reloadBalances } = balances;
  const { reload: reloadPools } = pools;
  const reload = useCallback(() => {
    reloadBalances();
    reloadPools();
  }, [reloadBalances, reloadPools]);
  return {
    data: balances.data && listNamedBalances(balances.data, pools.error ? undefined : pools.data),
    error: balances.error,
    reload,
  };
}
