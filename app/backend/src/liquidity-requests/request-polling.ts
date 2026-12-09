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

/** What one request kind polls: its settlement queue and ledger, and how it records the requests Canton recorded. */
export interface PolledRequestKind<Request, Result> {
  kind: LiquidityRequestKind;
  store: SettlementStore<Request, Result>;
  ledger: SettlementLedger<Request, Result>;
  recordRequests: (db: Db, onError: (error: unknown, requestId: string) => void) => Promise<void>;
}

/**
 * Records the requests of the kind that Canton recorded and settles them every second. Each pass runs independently, so a
 * slow ledger read cannot delay the other. `stop` waits for both before it returns.
 */
export function startRequestPolling<Request, Result>(
  { db, settlementDb, log }: RequestPollingServices,
  { kind, store, ledger, recordRequests }: PolledRequestKind<Request, Result>,
) {
  const engine = createSettlementEngine(settlementDb, store, ledger, (err) => {
    log.error({ err, kind }, 'Liquidity request settlement failed');
  });
  function onRecordError(err: unknown, requestId?: string) {
    log.error({ err, kind, requestId }, 'Recording liquidity requests failed');
  }
  let recording: Promise<void> | undefined;

  function pollRequests() {
    void engine.poll();
    recording ??= recordRequests(db, onRecordError)
      .catch(onRecordError)
      .finally(() => {
        recording = undefined;
      });
  }

  const timer = setInterval(pollRequests, POLL_INTERVAL_MS);
  pollRequests();
  return {
    async stop() {
      clearInterval(timer);
      await Promise.all([recording, engine.drain()]);
    },
  };
}
