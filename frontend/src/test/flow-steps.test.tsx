import { render, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { FlowSteps } from "../ui/FlowSteps";
import { SwapProgress } from "../features/swap/SwapProgress";

describe("flow progress", () => {
  it("names the list and announces the current and completed stages", () => {
    render(
      <FlowSteps
        label="Pool proposal progress"
        steps={["Configure", "Review"]}
        stage={1}
      />,
    );

    const stages = within(
      screen.getByRole("list", { name: "Pool proposal progress" }),
    ).getAllByRole("listitem");
    expect(stages[0]).toHaveTextContent("Configure complete");
    expect(stages[0]).not.toHaveAttribute("aria-current");
    expect(stages[1]).toHaveTextContent("Review");
    expect(stages[1]).toHaveAttribute("aria-current", "step");
  });

  it("describes quoting, review, asset locking and venue settlement", () => {
    render(<SwapProgress stage={2} />);

    const stages = within(
      screen.getByRole("list", { name: "Swap progress" }),
    ).getAllByRole("listitem");
    expect(stages[0]).toHaveTextContent("Get quote complete");
    expect(stages[1]).toHaveTextContent("Review terms complete");
    expect(stages[2]).toHaveTextContent("Lock assets");
    expect(stages[3]).toHaveTextContent("Venue settlement");
    expect(stages[2]).toHaveAttribute("aria-current", "step");
    expect(stages[2]).not.toHaveAttribute("data-complete");
    expect(stages[3]).not.toHaveAttribute("aria-current");
    const caption = screen.getByText(/sign the allocation in your wallet/i);
    expect(caption).toHaveAttribute("aria-live", "polite");
    expect(caption).toHaveAttribute("aria-atomic", "true");
  });

  it.each([
    {
      status: undefined,
      current: 2,
      caption: /Checking the signed request on the ledger/,
    },
    {
      status: "SUBMITTING",
      current: 2,
      caption: /Waiting for the ledger to confirm.*assets are locked/,
    },
    {
      status: "UNRESOLVED",
      current: 2,
      caption: /Checking the asset lock.*No new signature is needed/,
    },
    { status: "FAILED", current: 2, caption: /asset allocation failed/ },
    {
      status: "READY",
      current: 3,
      caption: /Assets locked.*Waiting for the venue operator/,
    },
    {
      status: "SETTLING",
      current: 3,
      caption: /settlement batch.*Waiting for ledger confirmation/,
    },
    {
      status: "CANCELLING",
      current: 3,
      caption: /Waiting for the ledger to confirm.*assets are returned/,
    },
    { status: "CANCELLED", current: 3, caption: /assets have been returned/ },
  ] as const)(
    "tracks $status from the confirmed ledger state",
    ({ status, current, caption }) => {
      render(<SwapProgress stage={3} status={status} />);

      const stages = within(
        screen.getByRole("list", { name: "Swap progress" }),
      ).getAllByRole("listitem");
      expect(stages[current]).toHaveAttribute("aria-current", "step");
      expect(stages[current === 2 ? 3 : 2]).not.toHaveAttribute("aria-current");
      if (current === 2) {
        expect(stages[2]).not.toHaveAttribute("data-complete");
        expect(stages[2]).not.toHaveTextContent("complete");
      } else {
        expect(stages[2]).toHaveAttribute("data-complete", "true");
        expect(stages[2]).toHaveTextContent("Lock assets complete");
      }
      expect(stages[3]).not.toHaveAttribute("data-complete");
      expect(screen.getByText(caption)).toBeInTheDocument();
      expect(
        screen.queryByText(/output assets have been transferred/),
      ).not.toBeInTheDocument();
    },
  );

  it.each([
    {
      walletPhase: "preparing",
      caption: /Preparing the asset allocation.*wallet to sign/,
    },
    {
      walletPhase: "signing",
      caption: /sign the allocation in your wallet to lock/i,
    },
    {
      walletPhase: "submitting",
      caption: /Sending your signed asset allocation request to the venue/,
    },
  ] as const)(
    "explains the wallet phase $walletPhase before locking is confirmed",
    ({ walletPhase, caption }) => {
      render(<SwapProgress stage={2} walletPhase={walletPhase} />);

      const stages = within(
        screen.getByRole("list", { name: "Swap progress" }),
      ).getAllByRole("listitem");
      expect(stages[2]).toHaveAttribute("aria-current", "step");
      expect(stages[2]).not.toHaveAttribute("data-complete");
      expect(stages[3]).not.toHaveAttribute("aria-current");
      expect(screen.getByText(caption)).toBeInTheDocument();
    },
  );

  it("identifies wallet approval and queued requests as simulated", () => {
    const { rerender } = render(<SwapProgress stage={2} simulated />);

    expect(
      screen.getByText(
        /Simulate an asset allocation.*No wallet signature or asset lock occurs/,
      ),
    ).toBeInTheDocument();
    rerender(<SwapProgress stage={3} simulated />);
    expect(
      screen.getByText(/Simulated request queued.*demo does not settle swaps/),
    ).toBeInTheDocument();
    expect(
      screen.queryByText(/Assets locked\. Waiting for the venue operator/),
    ).not.toBeInTheDocument();
  });
});
