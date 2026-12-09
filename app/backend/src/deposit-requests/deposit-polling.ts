import type { FastifyBaseLogger } from 'fastify';
import type { Db } from '../platform/database.js';
import { createSettlementEngine } from '../settlements/settlement-engine.js';
import { depositLedger } from './deposit-ledger.js';
import { settlementLedger } from './settlement-ledger.js';
import { depositSettlementStore } from './store.js';
import { confirmLockedDeposits } from './workflow.js';

const POLL_INTERVAL_MS = 1_000;

interface DepositPollingServices {
  readonly db: Db;
  /** Settlement holds a connection per active pool while Canton processes its command. */
  readonly settlementDb: Db;
  readonly log: Pick<FastifyBaseLogger, 'error'>;
}

/**
 * Confirms locked deposits and settles confirmed ones every second. Each pass runs independently, so a slow ledger
 * read cannot delay the other. `stop` waits for both before it returns.
 */
export function startDepositPolling({ db, settlementDb, log }: DepositPollingServices) {
  const engine = createSettlementEngine(settlementDb, depositSettlementStore, settlementLedger, (err) => {
    log.error({ err }, 'Deposit settlement failed');
  });
  function onConfirmationError(err: unknown, requestId?: string) {
    log.error({ err, requestId }, 'Deposit confirmation failed');
  }
  let confirmation: Promise<void> | undefined;

  function pollDeposits() {
    void engine.poll();
    confirmation ??= confirmLockedDeposits({ db, ledger: depositLedger }, onConfirmationError)
      .catch(onConfirmationError)
      .finally(() => {
        confirmation = undefined;
      });
  }

  const timer = setInterval(pollDeposits, POLL_INTERVAL_MS);
  pollDeposits();
  return {
    async stop() {
      clearInterval(timer);
      await Promise.all([confirmation, engine.drain()]);
    },
  };
}
