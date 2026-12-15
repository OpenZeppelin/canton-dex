import { isDeepStrictEqual } from 'node:util';
import { PING_PACKAGE_ID, PING_TEMPLATE_ID } from '@canton-dex/shared';
import { scanHistory } from './history.js';
import { type Ledger, type Transaction } from './ledger.js';
import { parseEpochNanos, requireObject } from './helpers.js';

export { PING_PACKAGE_ID as pingPackageId, PING_TEMPLATE_ID as pingTemplateId };
const pingTemplate = PING_TEMPLATE_ID.replace(PING_PACKAGE_ID, '#canton-builtin-admin-workflow-ping');

interface PingQuery {
  initiator: string;
  responder: string;
  id: string;
  synchronizerId: string;
  afterOffset: number;
  recordedThrough: string;
}

/** Looks for the named Ping in the responder's projection. `incomplete` means the history could not be read in full. */
export async function findPing(
  ledger: Ledger,
  { initiator, responder, id, synchronizerId, afterOffset, recordedThrough }: PingQuery,
): Promise<'found' | 'absent' | 'incomplete'> {
  const cutoff = parseEpochNanos(recordedThrough);
  function match(tx: Transaction) {
    if (tx.synchronizerId !== synchronizerId || parseEpochNanos(tx.recordTime) > cutoff) return;
    if (!Array.isArray(tx.events)) throw new Error('Expected a list of transaction events');
    for (const event of tx.events) {
      if (!('CreatedEvent' in event)) continue;
      const { templateId, signatories, observers, witnessParties, createArgument } = event.CreatedEvent;
      if (
        templateId !== PING_TEMPLATE_ID ||
        !isDeepStrictEqual(signatories, [initiator]) ||
        !isDeepStrictEqual(observers, [responder])
      )
        continue;
      if (!Array.isArray(witnessParties)) throw new Error('Expected a list of witness parties');
      if (!witnessParties.includes(responder)) continue;
      const args = requireObject(createArgument);
      if (args.initiator === initiator && args.responder === responder && args.id === id) return true;
    }
  }
  const readers = { scope: 'parties', parties: [responder] } as const;
  const scan = await scanHistory(ledger, afterOffset, () => readers, [pingTemplate], match);
  return scan.outcome;
}
