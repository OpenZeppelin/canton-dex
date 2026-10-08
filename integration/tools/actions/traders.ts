import type {
  FaucetResult,
  Onboarding,
  OnboardingApplicationInput,
  PartyPreparation,
} from "@canton-dex/client";
import type { Context, User } from "../support/context.js";
import { diagnostic } from "../support/eventually.js";
import { Ledger } from "../support/ledger.js";
import {
  application as onboardingApplication,
  approvalReview,
} from "../support/onboarding-fixtures.js";
import {
  partySignature,
  publicKey,
  secp256k1KeyPair,
  signature,
  type KeyPair,
} from "../support/signing.js";
import { waitForOnboarding, waitForStatus } from "./wait.js";

export interface Trader extends User {
  readonly partyId: string;
  readonly key: KeyPair;
  readonly onboarding: Onboarding;
  readonly party: PartyPreparation;
  readonly ledger: Ledger;
}

export interface OnboardTraderOptions {
  name?: string;
  poolIds?: readonly string[];
  application?: OnboardingApplicationInput;
  key?: KeyPair;
}

/** Register a fresh user and its external secp256k1 party through the public client. */
export async function onboardTrader(
  ctx: Context,
  options: OnboardTraderOptions = {},
): Promise<Trader> {
  const user = await ctx.user(options.name ?? "trader");
  const key = options.key ?? secp256k1KeyPair();
  const poolIds =
    options.poolIds ??
    (await ctx.operator.client.pools.list())
      .slice(0, 1)
      .map((pool) => pool.poolId);
  const application = await user.client.onboarding.submitApplication(
    options.application ?? onboardingApplication({ legalName: user.name }),
  );
  await ctx.operator.client.admin.reviewOnboarding(
    application.id,
    approvalReview(application, poolIds),
  );
  const prepared = await user.client.onboarding.prepareParty(application.id, {
    publicKey: publicKey(key),
  });
  const party = prepared.party;
  if (party === null || party.multiHash === null)
    throw new Error(`Onboarding ${application.id} has no party preparation`);
  await user.client.onboarding.confirmParty(
    application.id,
    partySignature(key, {
      preparationId: party.preparationId,
      multiHash: party.multiHash,
    }),
  );
  const onboarding = await waitForOnboarding(user, application.id, "COMPLETED");
  if (!onboarding.party?.confirmed)
    throw new Error(`Onboarding ${application.id} has no confirmed party`);
  return {
    ...user,
    key,
    partyId: onboarding.party.partyId,
    party: onboarding.party,
    onboarding,
    ledger: new Ledger({ token: user.token }),
  };
}

/** Claim the development token bundle once, using the trader's own real signature. */
export async function fundTrader(trader: Trader): Promise<FaucetResult> {
  const check = (result: FaucetResult): FaucetResult => {
    if (result.status === "AVAILABLE" && result.errorCode !== null)
      throw new Error(
        `faucet ${trader.name} was rejected: ${diagnostic(result)}`,
      );
    return result;
  };
  const prepared = await trader.client.tokens.prepareFaucetClaim();
  check(
    await trader.client.tokens.submitFaucetClaim(
      signature(trader.key, prepared),
    ),
  );
  return waitForStatus(
    async () => check(await trader.client.tokens.faucetStatus()),
    ["COMPLETED"],
    [],
    `faucet ${trader.name}`,
  );
}

/** Onboard and fund a fresh trader through its own authenticated client and wallet. */
export async function fundedTrader(
  ctx: Context,
  options: OnboardTraderOptions = {},
): Promise<Trader> {
  const trader = await onboardTrader(ctx, options);
  await fundTrader(trader);
  return trader;
}
