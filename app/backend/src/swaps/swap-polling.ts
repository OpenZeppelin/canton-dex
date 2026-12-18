import { createPolledSettlementKind } from '../settlements/polling.js';
import { swapSettlementLedger } from './settlement-ledger.js';
import { swapSettlementStore } from './settlement-store.js';

/** Settles swaps together per pool and cancels them individually. */
export const swapPolling = createPolledSettlementKind({
  kind: 'swap',
  store: swapSettlementStore,
  ledger: swapSettlementLedger,
});
