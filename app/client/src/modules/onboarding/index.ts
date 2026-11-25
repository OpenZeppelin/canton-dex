import { get, post, segment, type Send } from '../../core/http.js';
import type { RequestOptions } from '../../types/common.js';
import type {
  Onboarding, OnboardingApplicationInput, PartyPreparationInput, PartySubmissionInput,
} from '../../types/onboarding.js';

/** A trader's application and its current onboarding state. */
export interface OnboardingApi {
  /** Returns the trader's own onboarding, or null before they have applied. */
  mine(options?: RequestOptions): Promise<Onboarding | null>;
  /**
   * Creates the trader's application in AWAITING_REVIEW_AND_PARTY. Documents hold
   * metadata only and must be marked simulated. An existing application or party
   * binding causes HTTP 409. If the response is lost, call `mine` to check the result.
   */
  submitApplication(input: OnboardingApplicationInput, options?: RequestOptions): Promise<Onboarding>;
  /** The caller's own record. Another account's record returns 404. Traders only. */
  get(onboardingId: string, options?: RequestOptions): Promise<Onboarding>;
  /** Prepares the approved party for this public key. The response contains the hash the wallet must sign. */
  prepareParty(onboardingId: string, input: PartyPreparationInput, options?: RequestOptions): Promise<Onboarding>;
  /** Registers the party using the wallet's signature. Read the returned status to follow the ledger confirmation. */
  confirmParty(onboardingId: string, input: PartySubmissionInput, options?: RequestOptions): Promise<Onboarding>;
}

/** Binds the trader operations to the client's shared authenticated transport. */
export function createOnboardingApi(send: Send): OnboardingApi {
  return {
    mine: async (options) => send({ method: 'GET', path: '/v1/onboardings/mine', nullable: true }, options),
    submitApplication: async (input, options) => post(send, '/v1/onboardings', input, options),
    get: async (onboardingId, options) => get(send, `/v1/onboardings/${segment(onboardingId)}`, options),
    prepareParty: (id, input, options) => post(send, `/v1/onboardings/${segment(id)}/party/prepare`, input, options),
    confirmParty: (id, input, options) => post(send, `/v1/onboardings/${segment(id)}/party/submit`, input, options),
  };
}
