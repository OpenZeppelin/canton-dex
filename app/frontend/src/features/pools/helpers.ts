import type { PoolSummary } from '@canton-dex/client';

export const poolLoadErrorMessage = 'Could not load pools';
export const poolsLoadingMessage = 'Loading pools…';

export function getPoolAccessLabel(hasPoolAccess: boolean, catalogueError?: Error) {
  if (catalogueError) return 'Access unavailable';
  return hasPoolAccess ? 'Access approved' : 'Access required';
}

export function formatPoolSpotPrice({ spotPrice, quoteSymbol, baseSymbol }: PoolSummary, catalogueError?: Error) {
  return spotPrice === null || catalogueError
    ? 'Spot price unavailable'
    : `${spotPrice} ${quoteSymbol} per ${baseSymbol}`;
}
