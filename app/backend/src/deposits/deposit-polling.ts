import { startRequestPolling, type RequestPollingServices } from '../liquidity-requests/request-polling.js';
import { depositLedger } from './deposit-ledger.js';
import { depositSettlementLedger } from './settlement-ledger.js';
import { depositSettlementStore } from './store.js';
import { confirmLockedDeposits } from './workflow.js';

/** Confirms locked deposits and settles confirmed ones until stopped. */
export const startDepositPolling = (services: RequestPollingServices) =>
  startRequestPolling(services, {
    kind: 'deposit',
    store: depositSettlementStore,
    ledger: depositSettlementLedger,
    confirmLocked: (db, onError) => confirmLockedDeposits({ db, ledger: depositLedger }, onError),
  });
