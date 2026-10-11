import type { SwapStatus } from '../../lib/api/types';
import { FlowSteps } from '../../ui/FlowSteps';

const STAGES = ['Get quote', 'Review terms', 'Lock assets', 'Venue settlement'];
const DEMO_STAGES = [...STAGES.slice(0, 2), 'Simulate lock', 'Demo request'];
const LOCK_UNCONFIRMED = new Set<SwapStatus>(['PREPARED', 'SUBMITTING', 'UNRESOLVED', 'FAILED']);

export type SwapWalletPhase = 'preparing' | 'signing' | 'submitting';

const REQUEST_PROGRESS: Record<SwapStatus, string> = {
  PREPARED: 'Checking whether the signed allocation was submitted. No new signature is needed.',
  SUBMITTING: 'Waiting for the ledger to confirm that your input assets are locked. No new signature is needed.',
  UNRESOLVED: 'Checking the asset lock on the ledger. No new signature is needed.',
  READY: 'Assets locked. Waiting for the venue operator to settle your swap.',
  BLOCKED: 'The venue cannot settle this request yet. Open activity to review its status.',
  SETTLING: 'The venue is processing your swap in a settlement batch. Waiting for ledger confirmation.',
  SETTLED: 'Swap settled. The output assets have been transferred to your account.',
  EXPIRED:
    'The settlement deadline has elapsed. Open activity to review the request and recover any remaining locked assets.',
  WITHDRAWING: 'Waiting for the ledger to confirm that your assets are reclaimed.',
  WITHDRAWAL_UNRESOLVED: 'Checking the reclaim on the ledger. No new signature is needed.',
  WITHDRAWN: 'Your locked assets have been reclaimed.',
  FAILED: 'The asset allocation failed. Open activity to review the request.',
  CANCELLING: 'Waiting for the ledger to confirm that your assets are returned.',
  CANCELLED: 'Your assets have been returned.',
};

const WALLET_PROGRESS: Record<SwapWalletPhase, string> = {
  preparing: 'Preparing the asset allocation for your wallet to sign.',
  signing: 'Review and sign the allocation in your wallet to lock your input assets for this swap.',
  submitting: 'Sending your signed asset allocation request to the venue.',
};

interface ProgressState {
  stage: number;
  status?: SwapStatus;
  walletPhase?: SwapWalletPhase;
  simulated?: boolean;
}

function describeProgress({ stage, status, walletPhase, simulated }: ProgressState): string {
  if (stage === 0) return 'Choose the asset and amount to request a quote.';
  if (stage === 1) return 'Review the minimum output, fee and settlement deadline.';
  if (simulated) {
    return stage === 2
      ? 'Simulate an asset allocation. No wallet signature or asset lock occurs.'
      : 'Simulated request queued. No assets are locked and this demo does not settle swaps.';
  }
  if (stage === 2 && walletPhase) return WALLET_PROGRESS[walletPhase];
  if (status) return REQUEST_PROGRESS[status];
  if (stage === 2) return WALLET_PROGRESS.signing;
  return 'Checking the signed request on the ledger. No new signature is needed.';
}

/** Asset locking completes only after ledger confirmation; the venue then settles the swap. */
export function SwapProgress(state: ProgressState) {
  const { stage, status, simulated } = state;
  const current = stage === 3 && !simulated && (status === undefined || LOCK_UNCONFIRMED.has(status)) ? 2 : stage;

  return (
    <div className="dx-swap-progress mx-3.5 mb-[22px]">
      <FlowSteps label="Swap progress" steps={simulated ? DEMO_STAGES : STAGES} stage={current} />
      <p className="dx-swap-progress-caption" aria-live="polite" aria-atomic="true">
        {describeProgress(state)}
      </p>
    </div>
  );
}
