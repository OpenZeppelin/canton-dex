import { createPolledSettlementKind } from '../settlements/polling.js';
import { swapSettlementLedger } from './settlement-ledger.js';
import { swapSettlementStore } from './settlement-store.js';

/** Settles or cancels swap requests one at a time per pool. */
export const swapPolling = createPolledSettlementKind({
  kind: 'swap',
  store: swapSettlementStore,
  ledger: swapSettlementLedger,
});
