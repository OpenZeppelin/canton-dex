import type { SnapSwapPreparation, SwapAuthorization, SwapRequestStatus, SwapTerms } from '@canton-dex/client';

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
