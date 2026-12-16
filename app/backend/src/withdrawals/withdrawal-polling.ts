import { startRequestPolling, type RequestPollingServices } from '../liquidity-requests/request-polling.js';
import { returnUnsettledRequestFunds } from '../liquidity-requests/workflow.js';
import { withdrawalSettlementLedger } from './settlement-ledger.js';
import { withdrawalSettlementStore } from './store.js';
import { withdrawalLedger } from './withdrawal-ledger.js';
import { recordWithdrawalRequests } from './workflow.js';

/** Records the withdrawal requests Canton recorded, settles them and returns the funds of the others until stopped. */
export const startWithdrawalPolling = (services: RequestPollingServices) =>
  startRequestPolling(services, {
    kind: 'withdrawal',
    store: withdrawalSettlementStore,
    ledger: withdrawalSettlementLedger,
    recordRequests: (db, onError) => recordWithdrawalRequests({ db, ledger: withdrawalLedger }, onError),
    returnFunds: (db, onError) => returnUnsettledRequestFunds(db, 'withdrawal', withdrawalSettlementLedger, onError),
  });
