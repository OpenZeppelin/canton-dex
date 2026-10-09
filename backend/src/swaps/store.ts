import { readWalletRequest, type RequestRow } from '../operations/requests.js';
import { swapView, type Swap } from '../operations/wallet-model.js';

/** Decodes a wallet journal row as a swap response, checking its request family. */
export function readSwap(row: RequestRow): Swap {
  const request = readWalletRequest(row);
  if (request.family !== 'swap') throw new Error('Stored swap belongs to another family');
  return swapView(request);
}
