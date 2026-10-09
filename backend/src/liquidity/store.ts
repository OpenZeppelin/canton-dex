import { readWalletRequest, type RequestRow } from '../operations/requests.js';
import { liquidityView, type LiquidityRequest } from '../operations/wallet-model.js';

/** Decodes a wallet journal row as a liquidity response, checking its request family. */
export function readRequest(row: RequestRow): LiquidityRequest {
  const request = readWalletRequest(row);
  if (request.family === 'swap') throw new Error('Stored liquidity belongs to another family');
  return liquidityView(request);
}
