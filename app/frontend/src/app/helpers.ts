export function toError(cause: unknown): Error {
  return cause instanceof Error ? cause : new Error(String(cause));
}

/** The fragment that opens the trader's activity on the Account page. */
export const accountActivityHash = '#account-activity';
