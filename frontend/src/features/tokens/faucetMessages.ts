export const PREPARING_TEST_TOKENS = 'Preparing test tokens';
export const CLAIM_DID_NOT_COMPLETE = 'The claim did not complete.';

/** Copy for the venue outcomes that have a specific action in the Faucet. */
export function faucetVenueMessage(code: string | null | undefined): string | undefined {
  switch (code) {
    case 'PREPARATION_EXPIRED':
      return 'The signing window closed. Review your claim again.';
    case 'PREPARATION_MISMATCH':
      return 'The signing request changed. Review your claim again.';
    case 'CLAIM_REJECTED':
      return CLAIM_DID_NOT_COMPLETE;
    case 'GRANT_REJECTED':
      return 'Test tokens could not be prepared. Review your claim again.';
    case 'GRANT_UNRESOLVED':
      return PREPARING_TEST_TOKENS;
    case 'CLAIM_UNRESOLVED':
      return 'Waiting for claim confirmation.';
    case 'IDEMPOTENCY_CONFLICT':
      return 'This claim was already signed. Check its confirmation.';
  }
}
