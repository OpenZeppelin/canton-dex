import type { PoolSummary } from '@canton-dex/client';

export const poolLoadErrorMessage = 'Could not load pools';
export const poolsLoadingMessage = 'Loading pools…';
export const unsignedRequestLabel = 'Unsigned';

export function getPoolAccessLabel(hasPoolAccess: boolean, catalogueError?: Error) {
  if (catalogueError) return 'Access unavailable';
  return hasPoolAccess ? 'Access approved' : 'Access required';
}

export function formatPoolSpotPrice({ spotPrice, quoteSymbol, baseSymbol }: PoolSummary, catalogueError?: Error) {
  return spotPrice === null || catalogueError
    ? 'Spot price unavailable'
    : `${spotPrice} ${quoteSymbol} per ${baseSymbol}`;
}

/** Shortens long text to its first and last characters around an ellipsis. */
export function truncateMiddle(value: string, { headLength, tailLength }: { headLength: number; tailLength: number }) {
  return value.length <= headLength + tailLength + 1
    ? value
    : `${value.slice(0, headLength)}…${value.slice(-tailLength)}`;
}
