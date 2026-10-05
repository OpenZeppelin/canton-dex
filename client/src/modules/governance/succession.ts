import type { Send } from '../../core/http.js';
import type { RequestOptions } from '../../types/common.js';
import type { GovernanceStatus, OperatorDecision } from '../../types/governance.js';

/** The active operator, the candidates and every pool's change, as the venue last saw them. */
export async function getGovernanceStatus(
  send: Send,
  options?: RequestOptions,
): Promise<GovernanceStatus> {
  return send<GovernanceStatus>({ method: 'GET', path: '/v1/governance' }, options);
}

/**
 * Offers the operation of every pool to `successor`. DVV only.
 *
 * The venue pauses each pool first, and the previous operator stops settling
 * as soon as the proposal exists.
 */
export async function proposeOperator(
  send: Send,
  successor: string,
  options?: RequestOptions,
): Promise<void> {
  await send<void>(
    { method: 'POST', path: '/v1/governance/propose', body: { successor }, empty: true },
    options,
  );
}

/**
 * Decides every open proposal at once: the successor accepts or rejects, and
 * the DVV withdraws. Acceptance does not resume a pool.
 */
export async function decideOperatorChange(
  send: Send,
  action: OperatorDecision,
  options?: RequestOptions,
): Promise<void> {
  await send<void>(
    { method: 'POST', path: '/v1/governance/decide', body: { action }, empty: true },
    options,
  );
}

/**
 * Lets the active operator approve one trader for one pool, after its own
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
