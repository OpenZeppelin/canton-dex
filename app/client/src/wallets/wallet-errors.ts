import { errorCodes } from '@canton-network/core-rpc-errors';
import type { FailureError } from '@canton-network/core-wallet-dapp-rpc-client';

export type WalletErrorKind = 'missing' | 'rejected' | 'snap' | 'response';

/** A missing wallet, a dismissed prompt, or a failed Snap request or response. */
export class WalletError extends Error {
  constructor(
    readonly kind: WalletErrorKind,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'WalletError';
  }
}

function getRpcErrorCode(cause: unknown): unknown {
  return typeof cause === 'object' && cause !== null && 'code' in cause ? cause.code : undefined;
}

/** The wallet ended this approval. A failed transaction can still have a ledger receipt. */
export class ApprovalFailure extends Error {
  readonly code: unknown;

  constructor(
    readonly outcome: 'not-submitted' | 'failed',
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.code = getRpcErrorCode(options?.cause);
  }

  static fromTransaction(error?: FailureError) {
    const message = (error?.message ?? '').trim() || 'The wallet transaction failed.';
    return new ApprovalFailure('failed', message, { cause: error });
  }
}

export function isUserRejection(cause: unknown): boolean {
  return getRpcErrorCode(cause) === errorCodes.provider.userRejectedRequest;
}

/** The wallet no longer accepts the session's credentials. The SDK reports HTTP 401 and 403 this way. */
export function isUnauthorized(cause: unknown): boolean {
  return getRpcErrorCode(cause) === errorCodes.provider.unauthorized;
}
