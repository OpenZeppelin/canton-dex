import type {
  Onboarding,
  OnboardingApplicationInput,
  OnboardingDocument,
  PartyPreparation,
  ReviewDecisionInput,
} from "@canton-dex/client";
import { randomUUID } from "node:crypto";
import { partySignature, secp256k1KeyPair, type Signed } from "./signing.js";

export function document(
  overrides: Partial<OnboardingDocument> = {},
): OnboardingDocument {
  return {
    id: randomUUID(),
    category: "IDENTITY",
    fileName: "identity.pdf",
    mediaType: "application/pdf",
    sizeBytes: 1234,
    simulated: true,
    ...overrides,
  };
}

export function application(
  overrides: Partial<OnboardingApplicationInput> = {},
): OnboardingApplicationInput {
  return {
    legalName: `Integration Applicant ${randomUUID()}`,
    countryCode: "AR",
    documents: [document()],
    ...overrides,
  };
}

export function approvalReview(
  onboarding: Onboarding,
  poolIds: readonly string[],
): ReviewDecisionInput {
  return {
    decision: "APPROVED",
    approvedPoolIds: [...poolIds],
    partyHint: onboarding.suggestedPartyHint,
  };
}

export function rejectionReview(): ReviewDecisionInput {
  return { decision: "REJECTED", approvedPoolIds: [], partyHint: null };
}

export function wrongKeySignature(party: PartyPreparation): Signed {
  return partySignature(secp256k1KeyPair(), party);
}
