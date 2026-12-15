/**
 * Checks on a prepared faucet claim. The backend prepares the claim and the wallet adapter runs these
 * before signing, because a signature over an unchecked hash authorizes whatever transaction has that hash.
 */
import type { Exercise, PreparedTransaction, Value } from '@canton-network/core-ledger-proto';
import { decodePreparedTransaction, hashPreparedTransaction } from '@canton-network/core-tx-visualizer';
import {
  decimalToUnits,
  isSameAmount,
  FAUCET_CLAIM_CHOICE,
  FAUCET_GRANT_MODULE,
  FAUCET_GRANT_TEMPLATE,
  PREPARED_TRANSACTION_HASHING_SCHEME,
  unitsToDecimal,
  type FaucetPreparation,
  type TokenAmount,
} from './api.js';
import { base64ToBytes } from './bytes.js';

const HASH_BYTES = 32;

/** The operations whose prepared transaction a wallet checks before it signs. */
export type PreparedOperation = 'claim' | 'deposit' | 'withdrawal' | 'swap' | 'swap recovery';

/** A checked prepared transaction: the hash to sign and the amounts the signer authorizes. */
export interface VerifiedAmounts {
  hash: Uint8Array<ArrayBuffer>;
  amounts: TokenAmount[];
}

export function verifyPreparedValue(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

export function isOnlyParty(parties: readonly string[] | undefined, party: string): boolean {
  return parties?.length === 1 && parties[0] === party;
}

/** Reads a record's fields by label. A record without labels, or with a repeated one, has no readable fields. */
export function getRecordFields(value: Value | undefined): Map<string, Value> {
  const fields = new Map<string, Value>();
  if (value?.sum.oneofKind !== 'record') return fields;
  for (const { label, value: field } of value.sum.record.fields) {
    if (!label || !field || fields.has(label)) return new Map();
    fields.set(label, field);
  }
  return fields;
}

export function getScalar(
  value: Value | undefined,
  kind: 'party' | 'text' | 'numeric' | 'contractId' | 'timestamp' | 'int64',
): string | undefined {
  const sum = value?.sum;
  if (sum?.oneofKind === 'int64' && kind === 'int64') return sum.int64;
  if (sum?.oneofKind === 'party' && kind === 'party') return sum.party;
  if (sum?.oneofKind === 'text' && kind === 'text') return sum.text;
  if (sum?.oneofKind === 'numeric' && kind === 'numeric') return sum.numeric;
  if (sum?.oneofKind === 'contractId' && kind === 'contractId') return sum.contractId;
  if (sum?.oneofKind === 'timestamp' && kind === 'timestamp') return sum.timestamp;
  return undefined;
}

function parseGrantedAmounts(value: Value | undefined): TokenAmount[] {
  verifyPreparedValue(value?.sum.oneofKind === 'list', 'The grant lists no amounts');
  return value.sum.list.elements.map((element) => {
    const fields = getRecordFields(element);
    const instrumentId = getScalar(fields.get('instrumentId'), 'text');
    const amount = getScalar(fields.get('amount'), 'numeric');
    verifyPreparedValue(instrumentId && amount && /^\d+(\.\d+)?$/.test(amount), 'The grant holds an unreadable amount');
    return { instrumentId, amount: unitsToDecimal(decimalToUnits(amount)) };
  });
}

/** Recomputes the participant's 32-byte hash of a base64 prepared transaction. */
export async function computePreparedTransactionHash(preparedTransaction: string | PreparedTransaction) {
  return base64ToBytes(
    await hashPreparedTransaction(preparedTransaction, 'base64', {
      hashingScheme: PREPARED_TRANSACTION_HASHING_SCHEME,
    }),
  );
}

/** Verifies the signing party, transaction tree and hash against the same decoded bytes. */
export async function verifyPreparedExercise(
  preparation: { preparedTransaction: string; hash: string },
  partyId: string,
  operation: PreparedOperation,
) {
  const decoded = decodePreparedTransaction(preparation.preparedTransaction);
  const { transaction, metadata } = decoded;
  verifyPreparedValue(transaction && metadata, `The prepared ${operation} is incomplete`);
  verifyPreparedValue(
    isOnlyParty(metadata.submitterInfo?.actAs, partyId),
    `The ${operation} does not act as this party alone`,
  );

  const created = new Set<string>();
  const nodes = new Map<string, Exercise | null>();
  for (const { nodeId, versionedNode } of transaction.nodes) {
    verifyPreparedValue(
      versionedNode.oneofKind === 'v1' && !nodes.has(nodeId),
      `The ${operation} holds an unreadable node`,
    );
    const { nodeType } = versionedNode.v1;
    verifyPreparedValue(
      nodeType.oneofKind !== 'rollback' && nodeType.oneofKind !== undefined,
      `The ${operation} holds an unexpected node`,
    );
    if (nodeType.oneofKind === 'create') created.add(nodeType.create.contractId);
    nodes.set(nodeId, nodeType.oneofKind === 'exercise' ? nodeType.exercise : null);
  }

  const [rootId] = transaction.roots;
  const root = transaction.roots.length === 1 && rootId !== undefined ? nodes.get(rootId) : undefined;
  verifyPreparedValue(root, `The transaction is not a single ${operation}`);
  const inputs = metadata.inputContracts.flatMap(({ contract }) => (contract.oneofKind === 'v1' ? [contract.v1] : []));
  const consumedInputs = [...nodes.values()].filter(
    (exercise): exercise is Exercise => !!exercise?.consuming && !created.has(exercise.contractId),
  );
  const described = base64ToBytes(preparation.hash);
  const hash = await computePreparedTransactionHash(decoded);
  verifyPreparedValue(
    hash.length === HASH_BYTES &&
      described.length === hash.length &&
      hash.every((byte, index) => byte === described[index]),
    `The hash is not the hash of the prepared ${operation}`,
  );
  return { root, inputs, metadata, consumedInputs, hash };
}

/**
 * Checks that the prepared transaction is exactly this party's claim of the described grant and that
 * the hash is the transaction's own. Returns the hash to sign and the amounts read from the transaction.
 *
 * The transaction must have one root, the party's `TestTokenGrant_Claim` on a grant issued to it with
 * the described grant ID and amounts, and it may consume only that grant and contracts it creates itself.
 */
export async function verifyPreparedClaim(preparation: FaucetPreparation, partyId: string): Promise<VerifiedAmounts> {
  const { root: claim, inputs, consumedInputs, hash } = await verifyPreparedExercise(preparation, partyId, 'claim');
  verifyPreparedValue(
    claim.choiceId === FAUCET_CLAIM_CHOICE &&
      claim.templateId?.moduleName === FAUCET_GRANT_MODULE &&
      claim.templateId.entityName === FAUCET_GRANT_TEMPLATE &&
      !claim.interfaceId &&
      claim.consuming &&
      isOnlyParty(claim.actingParties, partyId),
    'The transaction does not claim a test-token grant as this party',
  );
  verifyPreparedValue(
    consumedInputs.every((exercise) => exercise === claim),
    'The claim consumes a contract other than its grant',
  );

  const grant = inputs.find(({ contractId }) => contractId === claim.contractId);
  verifyPreparedValue(
    grant?.templateId?.packageId === claim.templateId.packageId &&
      grant.templateId.moduleName === FAUCET_GRANT_MODULE &&
      grant.templateId.entityName === FAUCET_GRANT_TEMPLATE,
    'The claimed contract is not a test-token grant',
  );
  const fields = getRecordFields(grant.argument);
  verifyPreparedValue(getScalar(fields.get('recipient'), 'party') === partyId, 'The grant is issued to another party');
  verifyPreparedValue(
    getScalar(fields.get('grantId'), 'text') === preparation.grantId,
    'The grant is not the one requested',
  );
  const amounts = parseGrantedAmounts(fields.get('amounts'));
  verifyPreparedValue(
    amounts.length === preparation.amounts.length &&
      amounts.every(
        ({ instrumentId, amount }, index) =>
          instrumentId === preparation.amounts[index]?.instrumentId &&
          isSameAmount(amount, preparation.amounts[index].amount),
      ),
    'The grant holds other amounts than the venue described',
  );

  return { hash, amounts };
}
