import type { Caller } from '../iam/authentication.js';
import type { OperatorPools, TraderPools } from './pools.js';

export interface PoolQueries {
  operatorPools: OperatorPools;
  traderPools: TraderPools;
}

export async function listPools(caller: Caller, { operatorPools, traderPools }: PoolQueries) {
  return caller.account.role === 'OPERATOR' ? ((await operatorPools(caller)) ?? []) : traderPools(caller);
}
