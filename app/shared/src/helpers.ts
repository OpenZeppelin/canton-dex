import type { Identifier, Value } from '@canton-network/core-ledger-proto';
import { getRecordFields } from './prepared-claim.js';

export function isEmptyAllocationArgs(value: Value | undefined): boolean {
  const fields = getRecordFields(value);
  return (
    fields.size === 2 &&
    ['context', 'meta'].every((field) => {
      const wrapper = getRecordFields(fields.get(field));
      const values = wrapper.get('values')?.sum;
      return wrapper.size === 1 && values?.oneofKind === 'textMap' && values.textMap.entries.length === 0;
    })
  );
}

/** Physical synchronizer IDs append a protocol version and serial to the logical ID. */
export function isPreparedSynchronizer(physicalId: string, logicalId: string): boolean {
  return physicalId === logicalId || physicalId.replace(/::\d+-\d+$/, '') === logicalId;
}

export function toQualifiedId(id: Identifier | undefined): `${string}:${string}:${string}` | undefined {
  return id && `${id.packageId}:${id.moduleName}:${id.entityName}`;
}

export function getOptionalValue(value: Value | undefined) {
  return value?.sum.oneofKind === 'optional' ? value.sum.optional.value : undefined;
}
