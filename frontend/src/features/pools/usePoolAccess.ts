import { useDexClient } from '../../app/runtime';
import { useAsync, type AsyncResult } from '../../app/useAsync';
import type { PoolAccessStatus } from '../../lib/api/types';

/** Current ledger access, including grants made after onboarding. */
export function usePoolAccess(): AsyncResult<PoolAccessStatus[]> {
  const client = useDexClient();
  return useAsync((signal) => client.pools.access({ signal }), [client], { pollWhile: () => true });
}

/** A failed refresh must not authorize operations from stale permissions. */
export function accessiblePoolIds(access: AsyncResult<PoolAccessStatus[]>): string[] {
  return access.error ? [] : grantedPoolIds(access.data);
}

/** Last reported grants also keep an unavailable ticket readable during a failed refresh. */
export function grantedPoolIds(statuses: readonly PoolAccessStatus[] | undefined): string[] {
  return (statuses ?? []).filter((pool) => pool.hasAccess).map((pool) => pool.poolId);
}
