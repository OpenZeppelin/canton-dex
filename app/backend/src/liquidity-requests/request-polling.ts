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

/**
 * What one request kind polls: its settlement queue and ledger, how it records the requests Canton recorded and how it
 * returns the funds of those that closed without settling.
 */
export interface PolledRequestKind<Request, Result> {
  kind: LiquidityRequestKind;
  store: SettlementStore<Request, Result>;
  ledger: SettlementLedger<Request, Result>;
  recordRequests: (db: Db, onError: (error: unknown, requestId: string) => void) => Promise<void>;
  returnFunds: (db: Db, onError: (error: unknown, requestId: string) => void) => Promise<void>;
}

/**
 * Records the requests of the kind that Canton recorded, settles them and returns the funds of those that did not
 * settle, every second. Each pass runs independently, so a slow ledger read cannot delay another. `stop` waits for all.
 */
export function startRequestPolling<Request, Result>(
  { db, settlementDb, log }: RequestPollingServices,
  { kind, store, ledger, recordRequests, returnFunds }: PolledRequestKind<Request, Result>,
) {
  const engine = createSettlementEngine(settlementDb, store, ledger, (err) => {
    log.error({ err, kind }, 'Liquidity request settlement failed');
  });
  const logError = (message: string) => (err: unknown, requestId?: string) => {
    log.error({ err, kind, requestId }, message);
  };
  const onRecordError = logError('Recording liquidity requests failed');
  const onReturnError = logError('Returning liquidity request funds failed');
  let recording: Promise<void> | undefined;
  let returning: Promise<void> | undefined;

  function pollRequests() {
    void engine.poll();
    recording ??= recordRequests(db, onRecordError)
      .catch(onRecordError)
      .finally(() => {
        recording = undefined;
      });
    returning ??= returnFunds(db, onReturnError)
      .catch(onReturnError)
      .finally(() => {
        returning = undefined;
      });
  }

  const timer = setInterval(pollRequests, POLL_INTERVAL_MS);
  pollRequests();
  return {
    async stop() {
      clearInterval(timer);
      await Promise.all([recording, returning, engine.drain()]);
    },
  };
}
