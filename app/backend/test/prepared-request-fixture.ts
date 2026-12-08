import { POOL_TEMPLATES } from '@canton-dex/shared';
import { computePreparedTransactionHash } from '@canton-dex/shared/prepared-claim';
import { PreparedTransaction } from '@canton-network/core-ledger-proto';

/** The synthetic prepared requests act as this trader on contracts whose IDs repeat one byte. */
export const traderPartyId = 'trader';
export const cid = (byte: string) => '00' + byte.repeat(32);
export const expiresAt = '2099-01-01T00:00:00Z';

const packageId = 'ab'.repeat(32);
function disclosure(byte: string, template: string) {
  return { contractId: cid(byte), templateId: packageId + ':' + template, createdEventBlob: 'disclosure' };
}
const grant = disclosure('02', POOL_TEMPLATES.access);

/** The command both synthetic vectors exercise: the grant 02 on pool 01 with configuration 03. */
export const command = {
  partyId: traderPartyId,
  synchronizerId: 'sync',
  grantTemplateId: grant.templateId,
  grantContractId: grant.contractId,
  configCid: cid('03'),
  disclosedContracts: [grant, disclosure('01', POOL_TEMPLATES.pool), disclosure('03', POOL_TEMPLATES.config)],
};

/** Changes the request exercise and the consuming exercise of a vector, then returns it with its new hash. */
export async function changePreparedRequest(
  preparedTransaction: string,
  change: (
    request: NonNullable<ReturnType<typeof listExercises>[number]>,
    spend: NonNullable<ReturnType<typeof listExercises>[number]>,
  ) => void,
) {
  const tx = PreparedTransaction.fromBinary(Buffer.from(preparedTransaction, 'base64'));
  const [request, spend] = listExercises(tx);
  if (!request || !spend) throw new Error('Expected a request and a consuming exercise');
  change(request, spend);
  const bytes = Buffer.from(PreparedTransaction.toBinary(tx)).toString('base64');
  const hash = Buffer.from(await computePreparedTransactionHash(bytes)).toString('base64');
  return { preparedTransaction: bytes, hash };
}

function listExercises(tx: PreparedTransaction) {
  return (
    tx.transaction?.nodes.flatMap(({ versionedNode }) =>
      versionedNode.oneofKind === 'v1' && versionedNode.v1.nodeType.oneofKind === 'exercise'
        ? [versionedNode.v1.nodeType.exercise]
        : [],
    ) ?? []
  );
}
