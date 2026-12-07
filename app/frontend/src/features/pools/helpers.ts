import type { PoolSummary } from '@canton-dex/client';
import { DAML_DECIMAL_PLACES, decimalToUnits, unitsToDecimal } from '@canton-dex/shared';

export const poolLoadErrorMessage = 'Could not load pools';
export const poolsLoadingMessage = 'Loading pools…';
export const unsignedRequestLabel = 'Unsigned';
export const positionLoadErrorMessage = 'Could not load your position';
export const withdrawalsUnavailableMessage = 'Withdrawals are not available yet.';

export function getPoolAccessLabel(hasPoolAccess: boolean, catalogueError?: Error) {
  if (catalogueError) return 'Access unavailable';
  return hasPoolAccess ? 'Access approved' : 'Access required';
}

export function formatPoolSpotPrice({ spotPrice, quoteSymbol, baseSymbol }: PoolSummary, catalogueError?: Error) {
  return spotPrice === null || catalogueError
    ? 'Spot price unavailable'
    : `${spotPrice} ${quoteSymbol} per ${baseSymbol}`;
}

const SHARE_PERCENT_DECIMALS = 4;

/** The share of the pool as a percentage with up to four decimal places, such as `4.1533%`. */
export function formatPoolShare(share: string) {
  const percentUnits = (decimalToUnits(share) * 100n) / 10n ** BigInt(DAML_DECIMAL_PLACES - SHARE_PERCENT_DECIMALS);
  return `${unitsToDecimal(percentUnits, SHARE_PERCENT_DECIMALS)}%`;
}

/** Shortens long text to its first and last characters around an ellipsis. */
export function truncateMiddle(value: string, { headLength, tailLength }: { headLength: number; tailLength: number }) {
  return value.length <= headLength + tailLength + 1
    ? value
    : `${value.slice(0, headLength)}…${value.slice(-tailLength)}`;
}
