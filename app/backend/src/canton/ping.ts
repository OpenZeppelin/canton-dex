import { isDeepStrictEqual } from 'node:util';
import { scanHistory } from './history.js';
import { type Ledger, type Transaction } from './ledger.js';
import { parseEpochNanos, requireObject } from './helpers.js';

const pingName = 'Canton.Internal.Ping:Ping';
const pingTemplate = `#canton-builtin-admin-workflow-ping:${pingName}`;
// UPGRADE(Canton 3.7.3): its built-in Ping requires the initiator's authorization.
export const pingPackageId = 'de2cc2f90eb523414ff54e899951dadd8789a4c07e0f71f6d6c9eaf57d412a54';
export const pingTemplateId = `${pingPackageId}:${pingName}`;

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
        templateId !== pingTemplateId ||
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
