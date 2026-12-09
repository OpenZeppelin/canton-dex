import type { LiquidityRequestKind } from '@canton-dex/shared';
import type { FastifyBaseLogger } from 'fastify';
import type { Db } from '../platform/database.js';
import {
  createSettlementEngine,
  type SettlementLedger,
  type SettlementStore,
} from '../settlements/settlement-engine.js';

const POLL_INTERVAL_MS = 1_000;

export interface RequestPollingServices {
  readonly db: Db;
  /** Settlement holds a connection per active pool while Canton processes its command. */
  readonly settlementDb: Db;
  readonly log: Pick<FastifyBaseLogger, 'error'>;
}

/** What one request kind polls: its settlement queue and ledger, and the confirmation of its locked requests. */
export interface PolledRequestKind<Request, Result> {
  kind: LiquidityRequestKind;
  store: SettlementStore<Request, Result>;
  ledger: SettlementLedger<Request, Result>;
  confirmLocked: (db: Db, onError: (error: unknown, requestId: string) => void) => Promise<void>;
}

/**
 * Confirms locked requests of the kind and settles confirmed ones every second. Each pass runs independently, so a
 * slow ledger read cannot delay the other. `stop` waits for both before it returns.
 */
export function startRequestPolling<Request, Result>(
  { db, settlementDb, log }: RequestPollingServices,
  { kind, store, ledger, confirmLocked }: PolledRequestKind<Request, Result>,
) {
  const engine = createSettlementEngine(settlementDb, store, ledger, (err) => {
    log.error({ err, kind }, 'Liquidity request settlement failed');
  });
  function onConfirmationError(err: unknown, requestId?: string) {
    log.error({ err, kind, requestId }, 'Liquidity request confirmation failed');
  }
  let confirmation: Promise<void> | undefined;

  function pollRequests() {
    void engine.poll();
    confirmation ??= confirmLocked(db, onConfirmationError)
      .catch(onConfirmationError)
      .finally(() => {
        confirmation = undefined;
      });
  }

  const timer = setInterval(pollRequests, POLL_INTERVAL_MS);
  pollRequests();
  return {
    async stop() {
      clearInterval(timer);
      await Promise.all([confirmation, engine.drain()]);
    },
  };
}
