import { isDeepStrictEqual } from 'node:util';
import { scanHistory } from './history.js';
import { epochNanos, requireObject, type Ledger } from './ledger.js';

const pingName = 'Canton.Internal.Ping:Ping';
const pingTemplate = `#canton-builtin-admin-workflow-ping:${pingName}`;
// Canton 3.7.3's built-in Ping requires the initiator's authorization.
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

/** Looks for the named Ping in the responder's projection. */
export async function findPing(
  ledger: Ledger,
  { initiator, responder, id, synchronizerId, afterOffset, recordedThrough }: PingQuery,
): Promise<boolean | 'incomplete'> {
  const scan = await scanHistory(
    ledger,
    afterOffset,
    () => [responder],
    [pingTemplate],
    (tx) => {
      if (tx.synchronizerId !== synchronizerId || epochNanos(tx.recordTime) > epochNanos(recordedThrough)) return;
      const found = tx.events.some((event) => {
        if (!('CreatedEvent' in event)) return false;
        const { templateId, signatories, observers, witnessParties, createArgument } = event.CreatedEvent;
        if (
          templateId !== pingTemplateId ||
          !isDeepStrictEqual(signatories, [initiator]) ||
          !isDeepStrictEqual(observers, [responder])
        )
          return false;
        if (!Array.isArray(witnessParties)) throw new Error('Expected a list of witness parties');
        if (!witnessParties.includes(responder)) return false;
        const args = requireObject(createArgument);
        return args.initiator === initiator && args.responder === responder && args.id === id;
      });
      if (found) return true;
    },
  );
  return scan === 'incomplete' ? scan : scan.result === true;
}
