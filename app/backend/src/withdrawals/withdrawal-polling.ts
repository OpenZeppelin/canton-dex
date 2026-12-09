import { startRequestPolling, type RequestPollingServices } from '../liquidity-requests/request-polling.js';
import { withdrawalSettlementLedger } from './settlement-ledger.js';
import { withdrawalSettlementStore } from './store.js';
import { withdrawalLedger } from './withdrawal-ledger.js';
import { confirmLockedWithdrawals } from './workflow.js';

/** Confirms locked withdrawals and settles confirmed ones until stopped. */
export const startWithdrawalPolling = (services: RequestPollingServices) =>
  startRequestPolling(services, {
    kind: 'withdrawal',
    store: withdrawalSettlementStore,
    ledger: withdrawalSettlementLedger,
    confirmLocked: (db, onError) => confirmLockedWithdrawals({ db, ledger: withdrawalLedger }, onError),
  });
