import { readWalletRequest, type RequestRow } from '../operations/requests.js';
import { swapView, type Swap } from '../operations/wallet-model.js';

/** The public swap projection used by settlement history. */
export function readSwap(row: RequestRow): Swap {
  const request = readWalletRequest(row);
  if (request.family !== 'swap') throw new Error('Stored swap belongs to another family');
  return swapView(request);
}
