import { accessStepPoolId } from '../../lib/api/ledger-steps';
import type { PoolAccessRequest, PoolAccessStatus } from '../../lib/api/types';
import { DomainError } from '../../lib/api/types';
import { findOnboardingForAccount } from './onboarding';
import { nextId, now, requireRole, type DemoState } from './state';

export function poolAccess(state: DemoState, accountId: string): PoolAccessStatus[] {
  const onboarding = findOnboardingForAccount(state, accountId);
  const party = onboarding?.party?.confirmed ? onboarding.party.partyId : null;
  const granted = new Set(
    onboarding?.ledgerSteps
      .filter((step) => step.status === 'CONFIRMED')
      .map((step) => accessStepPoolId(step.key)) ?? [],
  );
  const requests = state.poolAccessRequests.slice().reverse();
  return state.pools.map(({ poolId }) => {
    const request = party
      ? requests.find((item) => item.trader === party && item.poolId === poolId) ?? null
      : null;
    return {
      poolId,
      hasAccess: party !== null && (granted.has(poolId) || request?.status === 'APPROVED'),
      request,
    };
  });
}

export function requestPoolAccess(
  state: DemoState,
  accountId: string,
  poolId: string,
): PoolAccessRequest {
  const identity = requireRole(state, accountId, 'TRADER');
  const onboarding = findOnboardingForAccount(state, accountId);
  if (!onboarding?.party?.confirmed) {
    throw new DomainError('Register your party before requesting pool access', 'CONFLICT');
  }
  const access = poolAccess(state, accountId).find((item) => item.poolId === poolId);
  if (!access) throw new DomainError('Pool not found', 'NOT_FOUND');
  if (access.hasAccess) throw new DomainError('This account already has pool access', 'CONFLICT');
  if (access.request?.status === 'PENDING' || access.request?.status === 'APPROVING') {
    return access.request;
  }
  const timestamp = now();
  const request: PoolAccessRequest = {
    id: nextId(state, 'access'),
    poolId,
    trader: onboarding.party.partyId,
    displayName: identity.displayName,
    status: 'PENDING',
    createdAt: timestamp,
    updatedAt: timestamp,
  };
  state.poolAccessRequests.push(request);
  return request;
}

export function listPoolAccessRequests(state: DemoState, accountId: string): PoolAccessRequest[] {
  requireRole(state, accountId, 'OPERATOR');
  return state.poolAccessRequests;
}

export function decidePoolAccessRequest(
  state: DemoState,
  accountId: string,
  requestId: string,
  decision: 'approve' | 'reject',
): PoolAccessRequest {
  requireRole(state, accountId, 'OPERATOR');
  const request = state.poolAccessRequests.find((item) => item.id === requestId);
  if (!request) throw new DomainError('Pool access request not found', 'NOT_FOUND');
  const status = decision === 'approve' ? 'APPROVED' : 'REJECTED';
  if (request.status === status) return request;
  if (request.status !== 'PENDING') {
    throw new DomainError('Pool access request is already reviewed', 'CONFLICT');
  }
  request.status = status;
  request.updatedAt = now();
  return request;
}
