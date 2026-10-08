import type { Onboarding } from "@canton-dex/client";
import { expect } from "vitest";
import type { Applicant, PreparedApplicant } from "../actions/onboarding.js";
import type { Context } from "../support/context.js";
import { at, items, text } from "../support/json.js";
import { required } from "../support/auth.js";
import { publicKey } from "../support/signing.js";
import {
  KycAttestation,
  PoolAccess,
  createdEvents,
  sameTemplate,
} from "../support/ledger.js";

export async function expectCompletedOnboardingEvidence(
  ctx: Context,
  completed: Onboarding,
  expected: {
    accountId: string;
    partyId: string;
    approvedPoolIds: readonly string[];
  },
): Promise<void> {
  const stored = await ctx.database.one(
    "SELECT application, prepared_party_id, party_status, party_mode FROM onboardings WHERE id = $1",
    [completed.id],
  );
  expect(stored).toMatchObject({
    application: completed.application,
    prepared_party_id: expected.partyId,
    party_status: "CONFIRMED",
    party_mode: "external",
  });
  expect(
    await ctx.database.one("SELECT party_id FROM accounts WHERE id = $1", [
      expected.accountId,
    ]),
  ).toEqual({ party_id: expected.partyId });
  const operator = await ctx.operator.client.me();
  expect(
    await ctx.database.one(
      "SELECT review_decision, reviewed_by, approved_pools FROM onboardings WHERE id = $1",
      [completed.id],
    ),
  ).toEqual({
    review_decision: "APPROVED",
    reviewed_by: operator.accountId,
    approved_pools: expected.approvedPoolIds,
  });
  for (const step of completed.ledgerSteps) {
    expect(step).toMatchObject({
      status: "CONFIRMED",
      issuer: ctx.operator.partyId,
    });
    expect(step.contractId).toBeTruthy();
    expect(step.updateId).toBeTruthy();
    expect(
      await ctx.database.one(
        "SELECT command_id, status, contract_id, update_id, issuer FROM onboarding_steps WHERE onboarding_id = $1 AND step_key = $2",
        [completed.id, step.key],
      ),
    ).toEqual({
      command_id: step.commandId,
      status: step.status,
      contract_id: step.contractId,
      update_id: step.updateId,
      issuer: step.issuer,
    });
    const update = await ctx.operator.ledger.transaction(step.updateId!, [
      ctx.operator.partyId,
    ]);
    expect(createdEvents(update).map((event) => event.contractId)).toContain(
      step.contractId,
    );
  }
}

async function onboardingGrants(ctx: Context, partyId: string) {
  const [attestations, access] = await Promise.all([
    ctx.operator.ledger.activeContracts(ctx.operator.partyId, KycAttestation),
    ctx.operator.ledger.activeContracts(ctx.operator.partyId, PoolAccess),
  ]);
  return [...attestations, ...access].filter(
    (event) => at(event.createArgument, "trader") === partyId,
  );
}

export async function expectOnboardingGrants(
  ctx: Context,
  completed: Onboarding,
  expected: { partyId: string; poolId: string },
): Promise<readonly string[]> {
  const active = await onboardingGrants(ctx, expected.partyId);
  const ids = active.map((event) => event.contractId).sort();
  expect(ids).toEqual(
    completed.ledgerSteps.map((step) => step.contractId!).sort(),
  );
  for (const event of active) {
    expect(event.signatories).toEqual([ctx.operator.partyId]);
    expect(event.observers).toContain(expected.partyId);
  }
  const attestations = active.filter((event) =>
    sameTemplate(event.templateId, KycAttestation),
  );
  const accesses = active.filter((event) =>
    sameTemplate(event.templateId, PoolAccess),
  );
  expect(attestations).toHaveLength(1);
  expect(attestations[0]!.createArgument).toEqual({
    venueOperator: ctx.operator.partyId,
    trader: expected.partyId,
    pools: [expected.poolId],
  });
  expect(accesses).toHaveLength(1);
  expect(accesses[0]!.createArgument).toEqual({
    venueOperator: ctx.operator.partyId,
    trader: expected.partyId,
    poolCid: expected.poolId,
    attestationCid: attestations[0]!.contractId,
  });
  expect(accesses[0]!.contractId).toBe(
    completed.ledgerSteps.find(
      (step) => step.key === `access:${expected.poolId}`,
    )?.contractId,
  );
  return ids;
}

export async function expectRegisteredApplicant(
  ctx: Context,
  applicant: PreparedApplicant,
  completed: Onboarding,
): Promise<readonly string[]> {
  expect(completed.status).toBe("COMPLETED");
  expect(completed.partyMode).toBe("external");
  expect(completed.id).toBe(applicant.onboarding.id);
  expect(completed.accountId).toBe(applicant.onboarding.accountId);
  expect(completed.party).toMatchObject({
    partyId: applicant.party.partyId,
    confirmed: true,
    status: "CONFIRMED",
    publicKey: publicKey(applicant.key),
  });
  const profile = await applicant.client.me();
  expect(profile.accountId).toBe(applicant.onboarding.accountId);
  expect(profile.partyId).toBe(applicant.party.partyId);
  expect(completed.ledgerSteps).toHaveLength(2);
  await expectCompletedOnboardingEvidence(ctx, completed, {
    accountId: applicant.onboarding.accountId,
    partyId: applicant.party.partyId,
    approvedPoolIds: [applicant.poolId],
  });
  const grantIds = await expectOnboardingGrants(ctx, completed, {
    partyId: applicant.party.partyId,
    poolId: applicant.poolId,
  });
  expect(
    (await applicant.client.pools.access()).find(
      (item) => item.poolId === applicant.poolId,
    )?.hasAccess,
  ).toBe(true);
  const evidence = await captureRegistration(ctx, applicant);
  expect(evidence.partyIds).toEqual([applicant.party.partyId]);
  expect(evidence.grantIds).toEqual(grantIds);
  return grantIds;
}

export interface RegistrationEvidence {
  partyIds: string[];
  grantIds: string[];
}

/** A unique application hint scopes participant and contract reads to this trader. */
export async function captureRegistration(
  ctx: Context,
  applicant: Applicant,
): Promise<RegistrationEvidence> {
  const hint =
    applicant.onboarding.review?.partyHint ??
    applicant.onboarding.suggestedPartyHint;
  const prefix = hint + "::";
  const partyIds: string[] = [];
  let pageToken = "";
  do {
    const response = await ctx.ledger.call("GET", "/v2/parties", undefined, {
      "identity-provider-id": required("DEX_REGISTRATION_IDENTITY_PROVIDER_ID"),
      "filter-party": prefix,
      pageSize: 200,
      pageToken,
    });
    for (const party of items(response, "partyDetails")) {
      const id = text(party, "party");
      if (!id.startsWith(prefix)) continue;
      expect(at(party, "isLocal")).toBe(true);
      partyIds.push(id);
    }
    const nextPageToken = at(response, "nextPageToken");
    pageToken = nextPageToken == null ? "" : text(nextPageToken);
  } while (pageToken !== "");
  const [attestations, accesses] = await Promise.all([
    ctx.operator.ledger.activeContracts(ctx.operator.partyId, KycAttestation),
    ctx.operator.ledger.activeContracts(ctx.operator.partyId, PoolAccess),
  ]);
  const grantIds = [...attestations, ...accesses]
    .filter((event) => text(event.createArgument, "trader").startsWith(prefix))
    .map((event) => event.contractId)
    .sort();
  return { partyIds: partyIds.sort(), grantIds };
}

async function expectNoRegistrationEffects(
  ctx: Context,
  applicant: Applicant,
): Promise<void> {
  expect(
    await ctx.database.one("SELECT party_id FROM accounts WHERE id = $1", [
      applicant.onboarding.accountId,
    ]),
  ).toEqual({ party_id: null });
  expect(
    await ctx.database.rows(
      "SELECT step_key FROM onboarding_steps WHERE onboarding_id = $1",
      [applicant.onboarding.id],
    ),
  ).toEqual([]);
  expect(await captureRegistration(ctx, applicant)).toEqual({
    partyIds: [],
    grantIds: [],
  });
}

export async function expectRejectedApplicant(
  ctx: Context,
  applicant: Applicant,
  rejected: Onboarding,
): Promise<void> {
  expect(rejected).toMatchObject({
    status: "REJECTED",
    party: null,
    ledgerSteps: [],
    review: { decision: "REJECTED" },
  });
  expect(await applicant.client.onboarding.mine()).toEqual(rejected);
  expect(
    await ctx.database.one(
      "SELECT review_decision, prepared_party_id FROM onboardings WHERE id = $1",
      [rejected.id],
    ),
  ).toEqual({ review_decision: "REJECTED", prepared_party_id: null });
  await expectNoRegistrationEffects(ctx, applicant);
}

export async function expectInvalidRegistrationUnprovisioned(
  ctx: Context,
  applicant: PreparedApplicant,
): Promise<void> {
  expect(
    await applicant.client.onboarding.get(applicant.onboarding.id),
  ).toEqual(applicant.onboarding);
  expect(
    await ctx.database.one(
      "SELECT prepared_party_id, party_status, party_confirmed_at FROM onboardings WHERE id = $1",
      [applicant.onboarding.id],
    ),
  ).toEqual({
    prepared_party_id: applicant.party.partyId,
    party_status: "PREPARED",
    party_confirmed_at: null,
  });
  await expectNoRegistrationEffects(ctx, applicant);
}

export async function expectRegistrationUnchanged(
  ctx: Context,
  applicant: PreparedApplicant,
  before: RegistrationEvidence,
): Promise<void> {
  await expectRegisteredApplicant(ctx, applicant, applicant.onboarding);
  expect(await captureRegistration(ctx, applicant)).toEqual(before);
}
