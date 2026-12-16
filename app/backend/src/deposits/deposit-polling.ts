import { createRequestPasses } from '../liquidity-requests/request-polling.js';
import { createPolledSettlementKind } from '../settlements/polling.js';
import { depositLedger } from './deposit-ledger.js';
import { depositSettlementLedger } from './settlement-ledger.js';
import { depositSettlementStore } from './store.js';
import { recordDepositRequests } from './workflow.js';

/** Settles deposit requests, records those Canton recorded and returns the funds of those that did not settle. */
export const depositPolling = createPolledSettlementKind({
  kind: 'deposit',
  store: depositSettlementStore,
  ledger: depositSettlementLedger,
  passes: createRequestPasses('deposit', depositSettlementLedger, (db, onError) =>
    recordDepositRequests({ db, ledger: depositLedger }, onError),
  ),
});
