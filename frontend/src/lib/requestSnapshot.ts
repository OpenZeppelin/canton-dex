import type { LiquidityRequest, Swap } from './api/types';
import { compareInstants } from './instant';

function phase(request: LiquidityRequest | Swap): number {
  switch (request.status) {
    case 'PREPARED':
      return 0;
    case 'SUBMITTING':
    case 'UNRESOLVED':
      return 1;
    case 'SETTLED':
    case 'WITHDRAWN':
    case 'RECOVERED':
    case 'FAILED':
    case 'CANCELLED':
      return 3;
    default:
      return 2;
  }
}

/** Merge observations of one request; admission and final outcomes cannot be undone by an older read. */
export function newestRequest<R extends LiquidityRequest | Swap>(...observations: (R | undefined)[]): R | undefined {
  return observations.reduce<R | undefined>((current, candidate) => {
    if (!current) return candidate;
    if (!candidate) return current;
    const advance = phase(candidate) - phase(current);
    return advance > 0 || (advance === 0 && compareInstants(candidate.updatedAt, current.updatedAt) > 0)
      ? candidate
      : current;
  }, undefined);
}
