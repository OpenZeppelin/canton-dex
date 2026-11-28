import { PreparedTransaction } from '@canton-network/core-ledger-proto';
import { status } from '@grpc/grpc-js';
import { Value } from '@sinclair/typebox/value';
import {
  disclosuresMatchSynchronizer,
  matchesSynchronizerId,
  WalletHashingScheme,
  type WalletExecute,
  type PreparedWalletTransaction,
  type WalletCompletion,
  type WalletCompletionResult,
  type WalletReceipt,
  type WalletTransaction,
} from '@canton-dex/shared';
import type { LedgerApi } from '../canton/ledger.js';
import { HttpError } from '../platform/errors.js';
import type { Caller } from '../iam/authentication.js';
import type { OperatorPools } from './pools.js';

/** Lists pools the operator may approve. Traders and operators without a delegation get an empty list. */
export async function listPools(caller: Caller, operatorPools: OperatorPools) {
  return caller.account.role === 'OPERATOR' ? ((await operatorPools(caller)) ?? []) : [];
}

function ledgerFailure(error: unknown): never {
  const { grpcCodeValue }: { grpcCodeValue?: unknown } = typeof error === 'object' && error !== null ? error : {};
  if (grpcCodeValue === status.INVALID_ARGUMENT || grpcCodeValue === status.FAILED_PRECONDITION)
    throw new HttpError(400, 'The participant rejected the wallet transaction');
  if (grpcCodeValue === status.PERMISSION_DENIED || grpcCodeValue === status.UNAUTHENTICATED)
    throw new HttpError(403, 'The trader cannot perform this Ledger API operation');
  throw new HttpError(503, 'The participant could not confirm the wallet transaction');
}

export async function prepareWalletTransaction(
  api: LedgerApi,
  userId: string,
  { partyId, synchronizerId, commandId, commands, disclosedContracts = [] }: WalletTransaction,
): Promise<PreparedWalletTransaction> {
  if (!disclosuresMatchSynchronizer(synchronizerId, disclosedContracts))
    throw new HttpError(400, 'The disclosed contract belongs to a different synchronizer');
  const { preparedTransaction, preparedTransactionHash, hashingSchemeVersion } = await api
    .post('/v2/interactive-submission/prepare', {
      body: {
        userId,
        commandId,
        commands,
        actAs: [partyId],
        readAs: [],
        synchronizerId,
        disclosedContracts,
        packageIdSelectionPreference: [],
        prefetchContractKeys: [],
      },
    })
    .catch(ledgerFailure);
  if (!Value.Check(WalletHashingScheme, hashingSchemeVersion))
    throw new HttpError(503, 'The participant selected an unsupported transaction hashing scheme');
  return { preparedTransaction, preparedTransactionHash, hashingSchemeVersion };
}

export async function executeWalletTransaction(
  api: LedgerApi,
  userId: string,
  {
    partyId,
    synchronizerId,
    submissionId,
    preparedTransaction,
    hashingSchemeVersion,
    signature,
    fingerprint,
  }: WalletExecute,
): Promise<WalletReceipt> {
  // Verify the signed bytes carry this account's sole authorizer and synchronizer before forwarding them.
  let metadata: PreparedTransaction['metadata'];
  try {
    metadata = PreparedTransaction.fromBinary(Buffer.from(preparedTransaction, 'base64')).metadata;
  } catch {
    throw new HttpError(400, 'Invalid prepared transaction');
  }
  const actors = metadata?.submitterInfo?.actAs;
  if (!matchesSynchronizerId(synchronizerId, metadata?.synchronizerId) || actors?.length !== 1 || actors[0] !== partyId)
    throw new HttpError(400, 'The prepared transaction does not match this party and synchronizer');
  return api
    .post('/v2/interactive-submission/executeAndWait', {
      body: {
        userId,
        submissionId,
        preparedTransaction,
        hashingSchemeVersion,
        deduplicationPeriod: { Empty: {} },
        partySignatures: {
          signatures: [
            {
              party: partyId,
              signatures: [
                {
                  signature,
                  signedBy: fingerprint,
                  format: 'SIGNATURE_FORMAT_DER',
                  signingAlgorithmSpec: 'SIGNING_ALGORITHM_SPEC_EC_DSA_SHA_256',
                },
              ],
            },
          ],
        },
      },
    })
    .catch(ledgerFailure);
}

export async function walletTransactionCompletion(
  api: LedgerApi,
  userId: string,
  { partyId, synchronizerId, submissionId, preparedTransactionHash }: WalletCompletion,
): Promise<WalletCompletionResult> {
  const result = await api
    .post('/v2/commands/completion-by-hash', { body: { transactionHash: preparedTransactionHash } })
    .catch((error: unknown) => {
      if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'COMPLETION_NOT_FOUND')
        return undefined;
      return ledgerFailure(error);
    });
  type Completion = NonNullable<NonNullable<typeof result>['acceptedCompletion']>;
  const matches = (entry: Completion) =>
    entry.userId === userId &&
    entry.actAs.length === 1 &&
    entry.actAs[0] === partyId &&
    matchesSynchronizerId(synchronizerId, entry.synchronizerTime.synchronizerId) &&
    entry.submissionId === submissionId;
  const accepted = result?.acceptedCompletion;
  if (accepted?.updateId && matches(accepted))
    return { status: 'confirmed', updateId: accepted.updateId, completionOffset: accepted.offset };
  if (result?.lastRejectedCompletions?.some(matches)) return { status: 'rejected' };
  return { status: 'pending' };
}
