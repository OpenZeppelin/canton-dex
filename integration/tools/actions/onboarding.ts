import type {
  Onboarding,
  OnboardingApplicationInput,
  PartyPreparation,
  ReviewDecisionInput,
} from "@canton-dex/client";
import type { Context, User } from "../support/context.js";
import {
  application,
  approvalReview,
  rejectionReview,
  wrongKeySignature,
} from "../support/onboarding-fixtures.js";
import {
  partySignature,
  publicKey,
  secp256k1KeyPair,
  type KeyPair,
  type Signed,
} from "../support/signing.js";
import { waitForOnboarding } from "./wait.js";

export interface Applicant extends User {
  application: OnboardingApplicationInput;
  onboarding: Onboarding;
}

export interface ApprovedApplicant extends Applicant {
  poolId: string;
  review: ReviewDecisionInput;
}

export interface PreparedApplicant extends ApprovedApplicant {
  key: KeyPair;
  party: PartyPreparation;
  submission: Signed;
}

export async function pendingApplicant(
  ctx: Context,
  input: OnboardingApplicationInput = application(),
): Promise<Applicant> {
  const user = await ctx.user("onboarding-applicant");
  const onboarding = await user.client.onboarding.submitApplication(input);
  return { ...user, application: input, onboarding };
}

export async function approvedApplicant(
  ctx: Context,
): Promise<ApprovedApplicant> {
  const applicant = await pendingApplicant(ctx);
  const pool = (await ctx.operator.client.pools.list())[0];
  if (!pool) throw new Error("Bootstrap did not provide a pool for onboarding");
  const review = approvalReview(applicant.onboarding, [pool.poolId]);
  const onboarding = await ctx.operator.client.admin.reviewOnboarding(
    applicant.onboarding.id,
    review,
  );
  return { ...applicant, onboarding, poolId: pool.poolId, review };
}

export async function preparedApplicant(
  ctx: Context,
): Promise<PreparedApplicant> {
  return prepareRegistration(await approvedApplicant(ctx));
}

export async function prepareRegistration(
  applicant: ApprovedApplicant,
): Promise<PreparedApplicant> {
  const key = secp256k1KeyPair();
  const onboarding = await applicant.client.onboarding.prepareParty(
    applicant.onboarding.id,
    { publicKey: publicKey(key) },
  );
  const party = onboarding.party;
  if (!party || party.multiHash === null)
    throw new Error("Approval did not produce an external party preparation");
  return {
    ...applicant,
    onboarding,
    key,
    party,
    submission: partySignature(key, party),
  };
}

export async function registeredApplicant(
  ctx: Context,
): Promise<PreparedApplicant> {
  const applicant = await preparedApplicant(ctx);
  const onboarding = await confirmRegistration(applicant);
  return { ...applicant, onboarding };
}

export async function confirmRegistration(
  applicant: PreparedApplicant,
): Promise<Onboarding> {
  await applicant.client.onboarding.confirmParty(
    applicant.onboarding.id,
    applicant.submission,
  );
  return waitForOnboarding(applicant, applicant.onboarding.id, "COMPLETED");
}

export function rejectApplication(
  ctx: Context,
  applicant: Applicant,
): Promise<Onboarding> {
  return ctx.operator.client.admin.reviewOnboarding(
    applicant.onboarding.id,
    rejectionReview(),
  );
}

export function confirmWithInvalidSignature(
  applicant: PreparedApplicant,
): Promise<Onboarding> {
  return applicant.client.onboarding.confirmParty(
    applicant.onboarding.id,
    wrongKeySignature(applicant.party),
  );
}
