import { isKeyIndex } from '@canton-dex/client/wallets';

export function toError(cause: unknown): Error {
  return cause instanceof Error ? cause : new Error(String(cause));
}

/** The fragment that opens the trader's activity on the Account page. */
export const accountActivityHash = '#account-activity';

export function formatCount(count: number, noun: string): string {
  return `${String(count)} ${noun}${count === 1 ? '' : 's'}`;
}

/** The Snap key index the trader entered, or undefined if it is not a valid index. */
export const parseSnapKeyIndex = (text: string) => (text !== '' && isKeyIndex(Number(text)) ? Number(text) : undefined);
