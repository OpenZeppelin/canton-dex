import { InvalidSigningKey, InvalidWalletSignature, verifyWalletSignature } from '../canton/party-topology.js';
import { HttpError } from '../platform/errors.js';

export function verifySwapSignature(publicKey: string, hash: string, signature: string): void {
  try {
    verifyWalletSignature(publicKey, hash, signature);
  } catch (error) {
    if (error instanceof InvalidSigningKey)
      throw new HttpError(400, error.message, 'INVALID_PARTY_KEY', { cause: error });
    if (error instanceof InvalidWalletSignature)
      throw new HttpError(400, error.message, 'INVALID_PREPARATION_SIGNATURE', { cause: error });
    throw error;
  }
}
