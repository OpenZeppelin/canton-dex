import { startRequestPolling, type RequestPollingServices } from '../liquidity-requests/request-polling.js';
import { depositLedger } from './deposit-ledger.js';
import { depositSettlementLedger } from './settlement-ledger.js';
import { depositSettlementStore } from './store.js';
import { recordDepositRequests } from './workflow.js';

/** Records the deposit requests Canton recorded and settles them until stopped. */
export const startDepositPolling = (services: RequestPollingServices) =>
  startRequestPolling(services, {
    kind: 'deposit',
    store: depositSettlementStore,
    ledger: depositSettlementLedger,
    recordRequests: (db, onError) => recordDepositRequests({ db, ledger: depositLedger }, onError),
  });
