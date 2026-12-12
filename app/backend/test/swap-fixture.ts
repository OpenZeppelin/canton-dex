import { randomUUID } from 'node:crypto';
import type { SwapTerms } from '@canton-dex/shared';

/** Reviewed terms whose settlement deadline passed in 2020. */
export const createSwapTerms = (changes: Partial<SwapTerms> = {}): SwapTerms => ({
  requestId: randomUUID(),
  direction: 'BaseToQuote',
  amountIn: '2',
  minOut: '1',
  settlementDeadline: '2020-01-01T00:00:00Z',
  ...changes,
});
