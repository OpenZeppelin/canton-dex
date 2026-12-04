import { randomUUID } from 'node:crypto';
import { PREPARED_TRANSACTION_HASHING_SCHEME as HASHING_SCHEME, type PartyTopology } from '@canton-dex/shared';
import type { Command, Contract, LedgerApi } from './ledger.js';
import { toLedgerSignature, computeSigningIdentity } from './party-topology.js';

/**
 * Prepares commands for an external party to sign, disclosing the contracts it cannot see. Returns the
 * transaction and the base64 hash the wallet signs. The participant refuses the transaction after `maxRecordTime`.
 */
export async function prepareSubmission(
  api: LedgerApi,
  party: Pick<PartyTopology, 'partyId' | 'synchronizerId'>,
  commands: Command[],
  disclosed: readonly Contract[],
  maxRecordTime: string,
) {
  // The SDK's ledger.prepare takes no maximum record time, and the backend's SDK instance is not the caller's.
  const { preparedTransaction, preparedTransactionHash } = await api.post('/v2/interactive-submission/prepare', {
    body: {
      commandId: randomUUID(),
      commands,
      actAs: [party.partyId],
      disclosedContracts: disclosed.map(({ templateId, contractId, createdEventBlob }) => ({
        templateId,
        contractId,
        createdEventBlob,
      })),
      // The participant requires both the party's synchronizer and an explicit, empty package preference.
      synchronizerId: party.synchronizerId,
      packageIdSelectionPreference: [],
      hashingSchemeVersion: HASHING_SCHEME,
      maxRecordTime,
    },
  });
  return { preparedTransaction, hash: preparedTransactionHash };
}

/** Executes a prepared transaction with the signature of the party's wallet key and waits for Canton to commit it. */
export async function executeSubmission(
  api: LedgerApi,
  party: Pick<PartyTopology, 'partyId' | 'publicKey'>,
  preparedTransaction: string,
  signature: string,
): Promise<void> {
  const { algorithm, fingerprint } = await computeSigningIdentity(party.publicKey);
  await api.post('/v2/interactive-submission/executeAndWait', {
    body: {
      preparedTransaction,
      partySignatures: {
        signatures: [{ party: party.partyId, signatures: [toLedgerSignature(algorithm, signature, fingerprint)] }],
      },
      // The participant requires the field; `Empty` selects its configured maximum.
      deduplicationPeriod: { Empty: {} },
      submissionId: randomUUID(),
      hashingSchemeVersion: HASHING_SCHEME,
    },
  });
}
