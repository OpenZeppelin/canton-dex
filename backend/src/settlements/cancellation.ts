import type { FastifyBaseLogger } from 'fastify';
import { clockNanos } from '../platform/time.js';
import {
  CancellationExcluded,
  CancellationRejected,
  type CancellationLedger,
  type CancellationProgress,
} from './ports.js';

/** Releases durable rejection intents even when automatic settlement is disabled. */
export class CancellationWorkflow {
  constructor(
    private readonly store: CancellationProgress,
    private readonly ledger: CancellationLedger,
    private readonly log: Pick<FastifyBaseLogger, 'warn'>,
    private readonly clock: () => bigint = clockNanos,
  ) {}

  async reconcile(): Promise<void> {
    for (const candidate of await this.store.pendingCancellations()) {
      const pending = await this.store.beginCancellation(candidate);
      if (!pending) continue;
      const first = pending.intent.status === 'SUBMITTING';
      try {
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
