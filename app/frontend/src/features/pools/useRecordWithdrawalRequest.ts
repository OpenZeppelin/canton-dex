import { DexClientError, type DexClient, type WithdrawalRequestInput } from '@canton-dex/client';
import { getWithdrawalTermsKey } from '@canton-dex/shared';
import { useRef } from 'react';

interface WithdrawalAttempt {
  requestId: string;
  result?: Promise<WithdrawalRequestConfirmation> | undefined;
}

export interface WithdrawalRequestConfirmation {
  requestId: string;
  acknowledge: () => void;
}

export type RecordWithdrawalRequest = (input: WithdrawalRequestInput) => Promise<WithdrawalRequestConfirmation>;

/**
 * TEMPORARY(withdrawal ticket signing): deleted once the ticket signs withdrawal requests.
 * Records withdrawal requests, reusing the request ID for the same terms until the trader sees the
 * confirmation, so a retry after a lost response cannot record the request twice.
 */
export function useRecordWithdrawalRequest(client: DexClient): RecordWithdrawalRequest {
  const attempts = useRef(new Map<string, WithdrawalAttempt>());

  return (input) => {
    const key = getWithdrawalTermsKey(input);
    const attempt = attempts.current.get(key) ?? { requestId: crypto.randomUUID() };
    attempts.current.set(key, attempt);
    attempt.result ??= client.withdrawalRequests.recordWithdrawalRequest(attempt.requestId, input).then(
      ({ requestId }) => ({
        requestId,
        acknowledge() {
          if (attempts.current.get(key) === attempt) attempts.current.delete(key);
        },
      }),
      (error: unknown) => {
        attempt.result = undefined;
        if (error instanceof DexClientError && error.status === 409) attempts.current.delete(key);
        throw error;
      },
    );
    return attempt.result;
  };
}
