import { depositLedger } from '../deposits/deposit-ledger.js';
import { depositSettlementLedger } from '../deposits/settlement-ledger.js';
import { depositSettlementStore } from '../deposits/store.js';
import { recordDepositRequests } from '../deposits/workflow.js';
import { startRequestPolling, type RequestPollingServices } from '../liquidity-requests/request-polling.js';
import { returnUnsettledRequestFunds } from '../liquidity-requests/workflow.js';
import type { Db, SettlementKind } from '../platform/database.js';
import { swapSettlementLedger } from '../swaps/settlement-ledger.js';
import { swapSettlementStore } from '../swaps/settlement-store.js';
import { withdrawalSettlementLedger } from '../withdrawals/settlement-ledger.js';
import { withdrawalSettlementStore } from '../withdrawals/store.js';
import { withdrawalLedger } from '../withdrawals/withdrawal-ledger.js';
import { recordWithdrawalRequests } from '../withdrawals/workflow.js';
import { createSettlementEngine, type SettlementStore } from './settlement-engine.js';
import { hasSettlementTurn } from './store.js';

const SWAP_SETTLEMENT_POLL_INTERVAL_MS = 1_000;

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

export function startSettlementPolling(services: RequestPollingServices) {
  const { settlementDb, log } = services;
  async function hasSwapReady(connection: Db, poolId: string) {
    try {
      return Boolean(await swapSettlementStore.findNextSettlement(connection, poolId));
    } catch (err) {
      // Keep liquidity moving if reading the swap queue fails before it has an open attempt.
      log.error({ err, poolId }, 'Checking the swap queue failed');
      return false;
    }
  }

  async function hasLiquidityReady(connection: Db, poolId: string) {
    return Boolean(
      (await depositSettlementStore.findNextSettlement(connection, poolId)) ??
        (await withdrawalSettlementStore.findNextSettlement(connection, poolId)),
    );
  }

  const stopDeposits = startRequestPolling(services, {
    kind: 'deposit',
    store: withSettlementTurn(depositSettlementStore, 'deposit', hasSwapReady),
    ledger: depositSettlementLedger,
    recordRequests: (db, onError) => recordDepositRequests({ db, ledger: depositLedger }, onError),
    returnFunds: (db, onError) => returnUnsettledRequestFunds(db, 'deposit', depositSettlementLedger, onError),
  });
  const stopWithdrawals = startRequestPolling(services, {
    kind: 'withdrawal',
    store: withSettlementTurn(withdrawalSettlementStore, 'withdrawal', hasSwapReady),
    ledger: withdrawalSettlementLedger,
    recordRequests: (db, onError) => recordWithdrawalRequests({ db, ledger: withdrawalLedger }, onError),
    returnFunds: (db, onError) => returnUnsettledRequestFunds(db, 'withdrawal', withdrawalSettlementLedger, onError),
  });
  const swaps = createSettlementEngine(
    settlementDb,
    withSettlementTurn(swapSettlementStore, 'swap', hasLiquidityReady),
    swapSettlementLedger,
    (err) => {
      log.error({ err }, 'Swap settlement failed');
    },
  );
  const timer = setInterval(() => void swaps.poll(), SWAP_SETTLEMENT_POLL_INTERVAL_MS);
  void swaps.poll();

  return async () => {
    clearInterval(timer);
    await Promise.all([stopDeposits(), stopWithdrawals(), swaps.drain()]);
  };
}
