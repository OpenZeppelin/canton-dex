import { readWalletRequest, type RequestRow } from '../operations/requests.js';
import { liquidityView, type LiquidityRequest } from '../operations/wallet-model.js';

/** The public liquidity projection used by settlement history. */
export function readRequest(row: RequestRow): LiquidityRequest {
  const request = readWalletRequest(row);
  if (request.family === 'swap') throw new Error('Stored liquidity belongs to another family');
  return liquidityView(request);
}
