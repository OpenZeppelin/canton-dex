import type {
  DepositRequest,
  LiquidityStatus,
  Onboarding,
  OnboardingStatus,
  PoolProposal,
  PoolProposalStatus,
  Swap,
  SwapStatus,
  WithdrawalRequest,
} from "@canton-dex/client";
import type { User } from "../support/context.js";
import { diagnostic, eventually } from "../support/eventually.js";

/** Wait for the public resource; an unexpected terminal outcome fails immediately. */
export function waitForStatus<T extends { status: string }>(
  read: () => Promise<T>,
  expected: readonly string[],
  terminal: readonly string[],
  label: string,
): Promise<T> {
  return eventually(
    read,
    (value) => {
      if (expected.includes(value.status)) return true;
      if (terminal.includes(value.status)) {
        throw new Error(
          `${label} reached ${value.status}: ${diagnostic(value)}`,
        );
      }
      return false;
    },
    { label },
  );
}

export function waitForOnboarding(
  user: User,
  id: string,
  ...statuses: OnboardingStatus[]
): Promise<Onboarding> {
  return waitForStatus(
    () => user.client.onboarding.get(id),
    statuses,
    ["COMPLETED", "REJECTED", "PARTY_CONFLICT"],
    `onboarding ${id}`,
  );
}

/** A proposal outcome is complete only after the decision and its authority are confirmed. */
export function waitForPoolProposal(
  user: User,
  id: string,
  ...statuses: PoolProposalStatus[]
): Promise<PoolProposal> {
  return eventually(
    () => user.client.admin.getPoolProposal(id),
    (proposal) => {
      if (statuses.includes(proposal.status)) return !proposal.decisionPending;
      if (
        ["FAILED", "REJECTED", "WITHDRAWN", "CREATED"].includes(proposal.status)
      ) {
        throw new Error(
          `Proposal ${id} reached ${proposal.status}: ${diagnostic(proposal)}`,
        );
      }
      return false;
    },
    { label: `proposal ${id}` },
  );
}

export function waitForSwap(
  user: User,
  id: string,
  ...statuses: SwapStatus[]
): Promise<Swap> {
  return waitForStatus(
    () => user.client.swaps.get(id),
    statuses,
    ["SETTLED", "FAILED", "CANCELLED", "WITHDRAWN", "BLOCKED"],
    `swap ${id}`,
  );
}

export function waitForDeposit(
  user: User,
  id: string,
  ...statuses: LiquidityStatus[]
): Promise<DepositRequest> {
  return waitForStatus(
    () => user.client.lp.getDeposit(id),
    statuses,
    ["SETTLED", "FAILED", "CANCELLED", "RECOVERED", "BLOCKED"],
    `deposit ${id}`,
  );
}

export function waitForWithdrawal(
  user: User,
  id: string,
  ...statuses: LiquidityStatus[]
): Promise<WithdrawalRequest> {
  return waitForStatus(
    () => user.client.lp.getWithdrawal(id),
    statuses,
    ["SETTLED", "FAILED", "CANCELLED", "RECOVERED", "BLOCKED"],
    `withdrawal ${id}`,
  );
}
