import type { FastifyBaseLogger } from 'fastify';
import type { WorkflowOperatorScope } from '../operations/scope.js';
import { clockNanos } from '../platform/time.js';
import { poolIdOf } from './model.js';
import {
  CancellationExcluded,
  CancellationRejected,
  type CancellationLedger,
  type CancellationProgress,
} from './ports.js';

/** Releases allocations reserved for cancellation, including when automatic settlement is disabled. */
export class CancellationWorkflow {
  constructor(
    private readonly store: CancellationProgress,
    private readonly ledger: CancellationLedger,
    private readonly log: Pick<FastifyBaseLogger, 'warn'>,
    private readonly clock: () => bigint = clockNanos,
    private readonly scope?: WorkflowOperatorScope,
  ) {}

  async reconcile(): Promise<void> {
    for (const candidate of await this.store.pendingCancellations()) {
      let pending = candidate;
      let first = false;
      try {
        if (
          this.scope &&
          !(await this.scope.ownsCommand(
            candidate.intent.commandId,
            'request-cancellation',
            poolIdOf(candidate.request),
          ))
        )
          continue;
        const claimed = await this.store.beginCancellation(candidate);
        if (!claimed) continue;
        pending = claimed;
        first = pending.intent.status === 'SUBMITTING';
        const confirmation = first ? await this.ledger.cancel(pending) : await this.ledger.recoverCancellation(pending);
        if (confirmation) await this.store.confirmCancellation(pending, confirmation);
      } catch (error) {
        if (error instanceof CancellationExcluded) {
          await this.store.retryCancellation(pending, this.clock());
        } else if (error instanceof CancellationRejected && (first || error.notPrepared)) {
          await this.store.failCancellation(pending, error.code, error.message, this.clock());
        } else {
          this.log.warn({ err: error, command: pending.intent.commandId }, 'Cancellation awaits ledger confirmation');
        }
      }
    }
  }
}
