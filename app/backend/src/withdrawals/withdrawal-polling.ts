import { createRequestPasses } from '../liquidity-requests/request-polling.js';
import { createPolledSettlementKind } from '../settlements/polling.js';
import { withdrawalSettlementLedger } from './settlement-ledger.js';
import { withdrawalSettlementStore } from './store.js';
import { withdrawalLedger } from './withdrawal-ledger.js';
import { recordWithdrawalRequests } from './workflow.js';

/** Settles withdrawal requests, records those Canton recorded and returns the funds of those that did not settle. */
export const withdrawalPolling = createPolledSettlementKind({
  kind: 'withdrawal',
  store: withdrawalSettlementStore,
  ledger: withdrawalSettlementLedger,
  passes: createRequestPasses('withdrawal', withdrawalSettlementLedger, (db, onError) =>
    recordWithdrawalRequests({ db, ledger: withdrawalLedger }, onError),
  ),
});
