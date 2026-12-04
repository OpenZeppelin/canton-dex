import type { Caller } from '../iam/authentication.js';
import type { OperatorPools } from './pools.js';

/** Lists pools the operator may approve. Traders and operators without a delegation get an empty list. */
export async function listPools(caller: Caller, listOperatorPools: OperatorPools) {
  return caller.account.role === 'OPERATOR' ? ((await listOperatorPools(caller)) ?? []) : [];
}
