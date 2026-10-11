import { get, post, segment, type Send } from '../../core/http.js';
import type { RequestOptions } from '../../types/common.js';
import type {
  Onboarding,
  OnboardingApplicationInput,
  PartyPreparationInput,
  PartySubmissionInput,
} from '../../types/onboarding.js';

/** A trader's onboarding application and party registration. */
export interface OnboardingApi {
  /** The caller's own onboarding, or null before they have applied. */
  mine(options?: RequestOptions): Promise<Onboarding | null>;
  /**
   * One application per trader account. Documents contain metadata only and
   * must be marked simulated. The record starts at AWAITING_REVIEW_AND_PARTY.
   */
  submitApplication(input: OnboardingApplicationInput, options?: RequestOptions): Promise<Onboarding>;
  /** The caller's own record. Another account's record returns 404. Traders only. */
  get(onboardingId: string, options?: RequestOptions): Promise<Onboarding>;
  /**
   * Prepares an approved onboarding's external party and returns the whole record.
   * Repeating the same public key returns the same preparation; a different key returns 409.
   * The private key stays with the trader's signer.
   */
  prepareParty(onboardingId: string, input: PartyPreparationInput, options?: RequestOptions): Promise<Onboarding>;
  /**
   * Submits the signer's signature for ledger registration. Invalid signatures
   * return 400, another account's onboarding returns 404, and a mismatched
   * preparation or missing prerequisites returns 409.
   * Repeating a successful submission changes nothing.
   */
  confirmParty(onboardingId: string, input: PartySubmissionInput, options?: RequestOptions): Promise<Onboarding>;
}

export function createOnboardingApi(send: Send): OnboardingApi {
  return {
    mine: async (options) => send({ method: 'GET', path: '/v1/onboardings/mine', nullable: true }, options),
    submitApplication: async (input, options) => post(send, '/v1/onboardings', input, options),
    get: async (onboardingId, options) => get(send, `/v1/onboardings/${segment(onboardingId)}`, options),
    prepareParty: async (onboardingId, input, options) =>
      post(send, `/v1/onboardings/${segment(onboardingId)}/party/prepare`, input, options),
    confirmParty: async (onboardingId, input, options) =>
      post(send, `/v1/onboardings/${segment(onboardingId)}/party/submit`, input, options),
  };
}
