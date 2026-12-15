import type { FastifyBaseLogger } from 'fastify';
import type { Db, SettlementKind } from '../platform/database.js';
import { createSettlementEngine, type SettlementLedger, type SettlementStore } from './settlement-engine.js';
import { hasSettlementTurn } from './store.js';

const POLL_INTERVAL_MS = 1_000;

export interface PollingServices {
  readonly db: Db;
  /** Settlement holds a connection per active pool while Canton processes its command. */
  readonly settlementDb: Db;
  readonly log: Pick<FastifyBaseLogger, 'error'>;
}

/** A pass that runs every second beside settlement, such as recording requests or returning funds. */
export interface PollingPass {
  failureMessage: string;
  run(db: Db, onError: (error: unknown, requestId: string) => void): Promise<void>;
}

/** One settlement kind as the polling sees it: whether its queue is ready for a pool, and how it starts. */
export interface PolledSettlementKind {
  kind: SettlementKind;
  hasReady(db: Db, poolId: string): Promise<boolean>;
  /** Settles and runs the kind's passes every second; the returned stop waits for all. */
  start(services: PollingServices, hasOtherReady: (db: Db, poolId: string) => Promise<boolean>): () => Promise<void>;
}

/**
 * Lets a kind open a new attempt only on its turn: liquidity requests and swaps of a pool alternate while the other
 * side has a request ready.
 */
export function withSettlementTurn<Request, Result>(
  store: SettlementStore<Request, Result>,
  kind: SettlementKind,
  hasOtherReady: (connection: Db, poolId: string) => Promise<boolean>,
): SettlementStore<Request, Result> {
  return {
    ...store,
    async findNextSettlement(connection, poolId, selected) {
      if (selected !== undefined) return store.findNextSettlement(connection, poolId, selected);
      const next = await store.findNextSettlement(connection, poolId);
      if (
        next?.outcome === 'queued' &&
        !(await hasSettlementTurn(connection, poolId, kind, () => hasOtherReady(connection, poolId)))
      )
        return;
      return next;
    },
  };
}

/** A kind's settlement queue and ledger, with its other passes. Each pass runs on its own, so a slow one delays none. */
export function createPolledSettlementKind<Request, Result>({
  kind,
  store,
  ledger,
  passes = [],
}: {
  kind: SettlementKind;
  store: SettlementStore<Request, Result>;
  ledger: SettlementLedger<Request, Result>;
  passes?: readonly PollingPass[];
}): PolledSettlementKind {
  return {
    kind,
    hasReady: async (db, poolId) => Boolean(await store.findNextSettlement(db, poolId)),
    start({ db, settlementDb, log }, hasOtherReady) {
      const engine = createSettlementEngine(
        settlementDb,
        withSettlementTurn(store, kind, hasOtherReady),
        ledger,
        (err) => {
          log.error({ err, kind }, 'Settlement failed');
        },
      );
      const running = new Map<PollingPass, Promise<void>>();
      function poll() {
        void engine.poll();
        for (const pass of passes) {
          if (running.has(pass)) continue;
          const onError = (err: unknown, requestId?: string) => {
            log.error({ err, kind, requestId }, pass.failureMessage);
          };
          const run = pass
            .run(db, onError)
            .catch(onError)
            .finally(() => running.delete(pass));
          running.set(pass, run);
        }
      }
      const timer = setInterval(poll, POLL_INTERVAL_MS);
      poll();
      return async () => {
        clearInterval(timer);
        await Promise.all([...running.values(), engine.drain()]);
      };
    },
  };
}

/**
 * Polls every kind. Liquidity requests and swaps of a pool take turns; a queue that cannot be read counts as not ready,
 * so it never blocks the other side.
 */
export function startSettlementPolling(services: PollingServices, kinds: readonly PolledSettlementKind[]) {
  const stops = kinds.map((polled) => {
    const others = kinds.filter((other) => (other.kind === 'swap') !== (polled.kind === 'swap'));
    async function hasOtherReady(connection: Db, poolId: string) {
      for (const other of others) {
        try {
          if (await other.hasReady(connection, poolId)) return true;
        } catch (err) {
          services.log.error({ err, kind: other.kind, poolId }, 'Checking the settlement queue failed');
        }
      }
      return false;
    }
    return polled.start(services, hasOtherReady);
  });
  return async () => {
    await Promise.all(stops.map((stop) => stop()));
  };
}
