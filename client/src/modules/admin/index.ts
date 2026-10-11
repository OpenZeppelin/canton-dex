/**
 * Calls review, pool-proposal and settlement endpoints.
 *
 * @packageDocumentation
 */
import type { RequestOptions } from '../../types/common.js';
import type { Onboarding, ReviewDecisionInput } from '../../types/onboarding.js';
import type { CreatePoolProposal, PoolCreationOptions, PoolDetail, PoolProposal } from '../../types/pool.js';
import { type SettlementsApi, createSettlementsApi } from './settlements/index.js';
import { get, post, segment, type Send } from '../../core/http.js';

/**
 * Operator controls for onboarding reviews, pool proposals and settlement queues.
 */
export interface AdminApi {
  /**
   * Every onboarding request, oldest first. Operators only.
   *
   * Returns an array of complete onboarding records.
   */
  listOnboardings(options?: RequestOptions): Promise<Onboarding[]>;
  /**
   * Approve an onboarding for a set of pools, or reject it. Operators only.
   *
   * An approval requires at least one pool operated by the caller and a valid
   * party hint. The operator can edit the suggested hint. A rejection carries
   * no pools and no hint.
   *
   * Reviews are immutable. Repeating the same decision, pool set and hint is
   * accepted; a different review returns 409. An unknown pool or malformed hint
   * returns 400.
   */
  reviewOnboarding(onboardingId: string, input: ReviewDecisionInput, options?: RequestOptions): Promise<Onboarding>;
  /** Server-configured pool authority, operator and available instruments. */
  poolCreationOptions(options?: RequestOptions): Promise<PoolCreationOptions>;
  /** The caller's pool proposals, newest first. Operators only. */
  listPoolProposals(options?: RequestOptions): Promise<PoolProposal[]>;
  /**
   * Submits a pool proposal and returns its current status, such as `PENDING`
   * or `SUBMITTING`. An unknown ledger outcome is recorded as `UNRESOLVED` and
   * reconciled by the backend.
   *
   * A pair that already has a pool or a pending proposal, in either direction,
   * returns 409. The client does not retry the HTTP request.
   */
  createPoolProposal(input: CreatePoolProposal, options?: RequestOptions): Promise<PoolProposal>;
  getPoolProposal(proposalId: string, options?: RequestOptions): Promise<PoolProposal>;
  /**
   * Withdraws a pending pool proposal.
   *
   * Only a `PENDING` proposal can be withdrawn. This does not remove an existing
   * pool. Repeating a confirmed withdrawal returns the same record.
   */
  withdrawPoolProposal(proposalId: string, options?: RequestOptions): Promise<PoolProposal>;
  /** Pools currently operated by the caller, including their contract details. */
  listPools(options?: RequestOptions): Promise<PoolDetail[]>;
  /**
   * Pauses a pool at the venue, or resumes it. Operators only.
   *
   * Repeating a pause keeps the first `pausedAt`. A resume keeps every queue's
   * automatic settlement policy, so dispatch restarts as it was configured. A
   * batch the venue authorized before the pause can still finish. Resuming
   * fails while the previous operator's requests are being released.
   */
  setPoolPaused(poolId: string, paused: boolean, options?: RequestOptions): Promise<PoolDetail>;
  /** Settlement queues, batches, policies and monitoring for the caller's pools. */
  readonly settlements: SettlementsApi;
}

export function createAdminApi(send: Send): AdminApi {
  return {
    listOnboardings: async (options) => get(send, '/v1/admin/onboardings', options),
    reviewOnboarding: async (onboardingId, input, options) =>
      post(send, `/v1/admin/onboardings/${segment(onboardingId)}/review`, input, options),
    poolCreationOptions: async (options) => get(send, '/v1/admin/pool-proposals/options', options),
    listPoolProposals: async (options) => get(send, '/v1/admin/pool-proposals', options),
    createPoolProposal: async (input, options) => post(send, '/v1/admin/pool-proposals', input, options),
    getPoolProposal: async (proposalId, options) =>
      get(send, `/v1/admin/pool-proposals/${segment(proposalId)}`, options),
    withdrawPoolProposal: async (proposalId, options) =>
      post(send, `/v1/admin/pool-proposals/${segment(proposalId)}/withdraw`, {}, options),
    listPools: async (options) => get(send, '/v1/admin/pools', options),
    setPoolPaused: async (poolId, paused, options) =>
      send({ method: 'PUT', path: `/v1/admin/pools/${segment(poolId)}/pause`, body: { paused } }, options),
    settlements: createSettlementsApi(send),
  };
}

export type { SettlementsApi } from './settlements/index.js';
