import { describe, expect, it } from "vitest";
import {
  confirmRegistration,
  confirmWithInvalidSignature,
  pendingApplicant,
  preparedApplicant,
  registeredApplicant,
  rejectApplication,
} from "../../tools/actions/onboarding.js";
import {
  expectRegistrationUnchanged,
  expectInvalidRegistrationUnprovisioned,
  expectRegisteredApplicant,
  expectRejectedApplicant,
  captureRegistration,
} from "../../tools/assertions/onboarding.js";
import { withContext } from "../../tools/support/context.js";

describe("Onboarding", () => {
  it("registers the trader's external party and grants access to the approved pool", () =>
    withContext(async (ctx) => {
      const applicant = await preparedApplicant(ctx);

      const completed = await confirmRegistration(applicant);

      await expectRegisteredApplicant(ctx, applicant, completed);
    }));

  it("rejects an application without creating a party or pool access", () =>
    withContext(async (ctx) => {
      const applicant = await pendingApplicant(ctx);

      const rejected = await rejectApplication(ctx, applicant);

      await expectRejectedApplicant(ctx, applicant, rejected);
    }));

  it("hides an application from another trader", () =>
    withContext(async (ctx) => {
      const applicant = await pendingApplicant(ctx);
      const other = await ctx.user("other-trader");

      await expect(
        other.client.onboarding.get(applicant.onboarding.id),
      ).rejects.toThrow("HTTP 404: Resource not found");

      expect(await applicant.client.onboarding.mine()).toEqual(
        applicant.onboarding,
      );
    }));

  it("rejects an invalid signature and accepts a valid retry", () =>
    withContext(async (ctx) => {
      const applicant = await preparedApplicant(ctx);

      await expect(confirmWithInvalidSignature(applicant)).rejects.toThrow(
        "HTTP 400: Invalid preparation signature",
      );
      await expectInvalidRegistrationUnprovisioned(ctx, applicant);

      const completed = await confirmRegistration(applicant);
      await expectRegisteredApplicant(ctx, applicant, completed);
    }));

  it("keeps the same party and grants when confirmation is repeated", () =>
    withContext(async (ctx) => {
      const applicant = await registeredApplicant(ctx);
      const before = await captureRegistration(ctx, applicant);

      const repeated = await confirmRegistration(applicant);

      expect(repeated).toEqual(applicant.onboarding);
      await expectRegistrationUnchanged(ctx, applicant, before);
    }));
});
