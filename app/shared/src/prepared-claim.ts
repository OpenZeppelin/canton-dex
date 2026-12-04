/**
 * Checks on a prepared faucet claim. The backend prepares the claim and the wallet adapter runs these
 * before signing, because a signature over an unchecked hash authorizes whatever transaction has that hash.
 */
import type { Exercise, Value } from '@canton-network/core-ledger-proto';
import { decodePreparedTransaction, hashPreparedTransaction } from '@canton-network/core-tx-visualizer';
import {
  decimalToUnits,
  PREPARED_TRANSACTION_HASHING_SCHEME,
  unitsToDecimal,
  type FaucetPreparation,
  type TokenAmount,
} from './api.js';
import { base64ToBytes } from './bytes.js';

const GRANT_MODULE = 'TestTokenFaucet';
const GRANT_TEMPLATE = 'TestTokenGrant';
const CLAIM_CHOICE = 'TestTokenGrant_Claim';

/** The prepared transaction is not the claim the venue described. */
export class ClaimMismatch extends Error {}

function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new ClaimMismatch(message);
}

function isOnlyParty(parties: readonly string[] | undefined, party: string): boolean {
  return parties?.length === 1 && parties[0] === party;
}

/** Reads a record's fields by label. A record without labels, or with a repeated one, has no readable fields. */
function getRecordFields(value: Value | undefined): Map<string, Value> {
  const fields = new Map<string, Value>();
  if (value?.sum.oneofKind !== 'record') return fields;
  for (const { label, value: field } of value.sum.record.fields) {
    if (!label || !field || fields.has(label)) return new Map();
    fields.set(label, field);
  }
  return fields;
}

function getScalar(value: Value | undefined, kind: 'party' | 'text' | 'numeric'): string | undefined {
  const sum = value?.sum;
  if (sum?.oneofKind === 'party' && kind === 'party') return sum.party;
  if (sum?.oneofKind === 'text' && kind === 'text') return sum.text;
  if (sum?.oneofKind === 'numeric' && kind === 'numeric') return sum.numeric;
  return undefined;
}

function parseGrantedAmounts(value: Value | undefined): TokenAmount[] {
  check(value?.sum.oneofKind === 'list', 'The grant lists no amounts');
  return value.sum.list.elements.map((element) => {
    const fields = getRecordFields(element);
    const instrumentId = getScalar(fields.get('instrumentId'), 'text');
    const amount = getScalar(fields.get('amount'), 'numeric');
    check(instrumentId && amount && /^\d+(\.\d+)?$/.test(amount), 'The grant holds an unreadable amount');
    return { instrumentId, amount: unitsToDecimal(decimalToUnits(amount)) };
  });
}

/** Recomputes the participant's 32-byte hash of a base64 prepared transaction. */
export async function computePreparedTransactionHash(preparedTransaction: string): Promise<Uint8Array<ArrayBuffer>> {
  return base64ToBytes(
    await hashPreparedTransaction(preparedTransaction, 'base64', {
      hashingScheme: PREPARED_TRANSACTION_HASHING_SCHEME,
    }),
  );
}

/**
 * Checks that the prepared transaction is exactly this party's claim of the described grant and that
 * the hash is the transaction's own. Returns the hash to sign and the amounts read from the transaction.
 *
 * The transaction must have one root, the party's `TestTokenGrant_Claim` on a grant issued to it with
 * the described grant ID and amounts, and it may consume only that grant and contracts it creates itself.
 */
export async function verifyPreparedClaim(
  preparation: FaucetPreparation,
  partyId: string,
): Promise<{ hash: Uint8Array<ArrayBuffer>; amounts: TokenAmount[] }> {
  const { transaction, metadata } = decodePreparedTransaction(preparation.preparedTransaction);
  check(transaction && metadata, 'The prepared claim is incomplete');
  check(isOnlyParty(metadata.submitterInfo?.actAs, partyId), 'The claim does not act as this party alone');

  const exercises: Exercise[] = [];
  const created = new Set<string>();
  const nodes = new Map<string, Exercise | null>();
  for (const { nodeId, versionedNode } of transaction.nodes) {
    check(versionedNode.oneofKind === 'v1' && !nodes.has(nodeId), 'The claim holds an unreadable node');
    const { nodeType } = versionedNode.v1;
    check(nodeType.oneofKind !== 'rollback' && nodeType.oneofKind !== undefined, 'The claim holds an unexpected node');
    if (nodeType.oneofKind === 'create') created.add(nodeType.create.contractId);
    if (nodeType.oneofKind === 'exercise') exercises.push(nodeType.exercise);
    nodes.set(nodeId, nodeType.oneofKind === 'exercise' ? nodeType.exercise : null);
  }

  const [rootId] = transaction.roots;
  const claim = transaction.roots.length === 1 && rootId !== undefined ? nodes.get(rootId) : undefined;
  check(claim, 'The transaction is not a single claim');
  check(
    claim.choiceId === CLAIM_CHOICE &&
      claim.templateId?.moduleName === GRANT_MODULE &&
      claim.templateId.entityName === GRANT_TEMPLATE &&
      !claim.interfaceId &&
      claim.consuming &&
      isOnlyParty(claim.actingParties, partyId),
    'The transaction does not claim a test-token grant as this party',
  );
  for (const exercise of exercises) {
    check(
      !exercise.consuming || exercise === claim || created.has(exercise.contractId),
      'The claim consumes a contract other than its grant',
    );
  }

  const inputs = metadata.inputContracts.flatMap(({ contract }) => (contract.oneofKind === 'v1' ? [contract.v1] : []));
  const grant = inputs.find(({ contractId }) => contractId === claim.contractId);
  check(
    grant?.templateId?.packageId === claim.templateId.packageId &&
      grant.templateId.moduleName === GRANT_MODULE &&
      grant.templateId.entityName === GRANT_TEMPLATE,
    'The claimed contract is not a test-token grant',
  );
  const fields = getRecordFields(grant.argument);
  check(getScalar(fields.get('recipient'), 'party') === partyId, 'The grant is issued to another party');
  check(getScalar(fields.get('grantId'), 'text') === preparation.grantId, 'The grant is not the one requested');
  const amounts = parseGrantedAmounts(fields.get('amounts'));
  check(
    amounts.length === preparation.amounts.length &&
      amounts.every(
        ({ instrumentId, amount }, index) =>
          instrumentId === preparation.amounts[index]?.instrumentId &&
          decimalToUnits(amount) === decimalToUnits(preparation.amounts[index].amount),
      ),
    'The grant holds other amounts than the venue described',
  );

  const described = base64ToBytes(preparation.hash);
  const hash = await computePreparedTransactionHash(preparation.preparedTransaction);
  check(
    hash.length === 32 && described.length === hash.length && hash.every((byte, index) => byte === described[index]),
    'The hash is not the hash of the prepared claim',
  );
  return { hash, amounts };
}
