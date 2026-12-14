import type {
  SnapSwapPreparation,
  SwapRecoveryPreparation,
  SwapAuthorization,
  SwapRecovery,
  SwapRecoveryStatus,
  SwapRequest,
  SwapRequestStatus,
  SwapTerms,
} from '@canton-dex/client';
import { toSwapRecoveryCommandId, toSwapSettlementId } from '@canton-dex/shared';
import { signer } from './onboarding';

export const swapTerms: SwapTerms = {
  requestId: '6f39b35d-2852-480f-a329-376411350d3e',
  direction: 'BaseToQuote',
  amountIn: '10',
  minOut: '20',
  settlementDeadline: '2026-12-09T11:50:00.000Z',
};

export const pendingSwapIntent = {
  requestId: swapTerms.requestId,
  grantCid: 'grant',
  settlementDeadline: swapTerms.settlementDeadline,
};
export const pendingSwapKey = (poolId: string) => JSON.stringify(['swap-request', 'trader', poolId]);
export const reportSwapStatus = (outcome: SwapRequestStatus['outcome']) => (requestId: string) =>
  Promise.resolve({ requestId, outcome });

/** A committed swap pair of the trader Alice in `pool`, keyed by its input allocation. Both allocations are open. */
export function createSwapRequestForTest(inputAllocation = 'input-A', changes: Partial<SwapRequest> = {}): SwapRequest {
  const terms = changes.terms ?? swapTerms;
  return {
    inputAllocation,
    outputAllocation: inputAllocation.replace('input', 'output'),
    partyId: 'Alice',
    poolId: 'pool',
    grantCid: 'grant',
    swapId: toSwapSettlementId(terms),
    terms,
    createdAt: '2026-12-09T11:40:00Z',
    inputReturned: false,
    outputReleased: false,
    ...changes,
  };
}

/** The venue's command on the grant of a trader who signs with `wallet`, with the two allocation factories. */
export function createSwapAuthorizationForTest(
  poolId: string,
  partyId: string,
  wallet: SwapAuthorization['wallet'] = 'cip103',
): SwapAuthorization {
  const disclose = (contractId: string) => ({ templateId: `pkg:${contractId}`, contractId, createdEventBlob: 'blob' });
  return {
    poolId,
    wallet,
    minDeadlineMs: 120_000,
    maxDeadlineMs: 86_400_000,
    command: {
      partyId,
      synchronizerId: 'sync',
      grantContractId: 'grant',
      grantTemplateId: 'pkg:PoolAccess',
      configCid: 'config',
      disclosedContracts: [disclose('base-factory'), disclose('quote-factory')],
    },
    instruments: { base: { admin: 'registry', id: 'dCBTC' }, quote: { admin: 'registry', id: 'cUSDC' } },
  };
}

/** The venue's disclosure of one allocation of the swap, which the owner withdraws after the deadline. */
export function createSwapRecoveryForTest(request: SwapRequest, leg: SwapRecovery['leg']): SwapRecovery {
  const contractId = leg === 'input' ? request.inputAllocation : request.outputAllocation;
  return {
    inputAllocation: request.inputAllocation,
    leg,
    reportedAtMs: Date.now(),
    allocationInterfaceId: 'allocation-interface',
    synchronizerId: 'sync',
    disclosedContract: { templateId: 'pkg:Allocation', contractId, createdEventBlob: 'blob' },
  };
}

export function createSwapRecoveryStatusForTest(
  swap: SwapRequest,
  leg: SwapRecovery['leg'],
  outcome: SwapRecoveryStatus['outcome'] = 'confirmed',
): SwapRecoveryStatus {
  return {
    inputAllocation: swap.inputAllocation,
    leg,
    allocationCid: leg === 'input' ? swap.inputAllocation : swap.outputAllocation,
    outcome,
  };
}

/** The venue's preparation of the reviewed swap for a Snap to sign. */
export function createSnapSwapPreparationForTest(
  authorization: SwapAuthorization,
  terms: SwapTerms,
): SnapSwapPreparation {
  const { poolId, command, minDeadlineMs, maxDeadlineMs } = authorization;
  return {
    outcome: 'prepared',
    requestId: terms.requestId,
    poolId,
    terms,
    command,
    minDeadlineMs,
    maxDeadlineMs,
    inputHoldingCid: 'input-holding',
    snap: { preparedTransaction: 'prepared', hash: 'described', expiresAt: terms.settlementDeadline },
  };
}

/** The venue's preparation of one allocation withdrawal for a Snap to sign. */
export async function createSwapRecoveryPreparationForTest(
  request: SwapRequest,
  leg: SwapRecovery['leg'],
): Promise<SwapRecoveryPreparation> {
  const recovery = createSwapRecoveryForTest(request, leg);
  return {
    ...recovery,
    commandId: await toSwapRecoveryCommandId(recovery.disclosedContract.contractId),
    snap: { preparedTransaction: 'prepared', hash: 'described', expiresAt: '2026-12-09T12:10:00.000Z' },
    signerFingerprint: signer.fingerprint,
  };
}
