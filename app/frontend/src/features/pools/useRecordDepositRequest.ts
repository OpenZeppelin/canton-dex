import { DexClientError, type DepositRequestInput, type DexClient } from '@canton-dex/client';
import { getDepositTermsKey } from '@canton-dex/shared';
import { useRef } from 'react';

interface DepositAttempt {
  requestId: string;
  result?: Promise<DepositRequestConfirmation> | undefined;
}

export interface DepositRequestConfirmation {
  requestId: string;
  acknowledge: () => void;
}

export type RecordDepositRequest = (input: DepositRequestInput) => Promise<DepositRequestConfirmation>;

export function useRecordDepositRequest(client: DexClient): RecordDepositRequest {
  const attempts = useRef(new Map<string, DepositAttempt>());

  return (input) => {
    const key = getDepositTermsKey(input);
    const attempt = attempts.current.get(key) ?? { requestId: crypto.randomUUID() };
    attempts.current.set(key, attempt);
    attempt.result ??= client.depositRequests.recordDepositRequest(attempt.requestId, input).then(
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
