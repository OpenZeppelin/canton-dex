import type { Send } from '../../core/http.js';
import type { RequestOptions } from '../../types/common.js';
import type { GovernanceStatus, OperatorDecision } from '../../types/governance.js';

/** The candidates and each pool's operator and succession, as the venue last saw them. */
export async function getGovernanceStatus(
  send: Send,
  options?: RequestOptions,
): Promise<GovernanceStatus> {
  return send<GovernanceStatus>({ method: 'GET', path: '/v1/governance' }, options);
}

/**
 * Offers the selected pool's operation to `successor`. DVV only.
 *
 * The venue pauses this pool first, and the previous operator stops settling
 * as soon as the proposal exists.
 */
export async function proposeOperator(
  send: Send,
  poolId: string,
  successor: string,
  options?: RequestOptions,
): Promise<void> {
  await send<void>(
    { method: 'POST', path: '/v1/governance/propose', body: { poolId, successor }, empty: true },
    options,
  );
}

/**
 * Decides the selected pool's proposal: the successor accepts or rejects,
 * and the DVV withdraws. Acceptance does not resume the pool.
 */
export async function decideOperatorChange(
  send: Send,
  poolId: string,
  action: OperatorDecision,
  options?: RequestOptions,
): Promise<void> {
  await send<void>(
    { method: 'POST', path: '/v1/governance/decide', body: { poolId, action }, empty: true },
    options,
  );
}

/**
 * Lets a pool's current operator approve one trader for that pool, after its own
 * review. Access from a previous operator is never inherited.
 */
export async function approveAccess(
  send: Send,
  poolId: string,
  trader: string,
  options?: RequestOptions,
): Promise<void> {
  await send<void>(
    { method: 'POST', path: '/v1/governance/access', body: { poolId, trader }, empty: true },
    options,
  );
}
