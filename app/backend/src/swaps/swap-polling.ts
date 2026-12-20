import { createPolledSettlementKind } from '../settlements/polling.js';
import { swapSettlementLedger } from './settlement-ledger.js';
import { swapSettlementStore } from './settlement-store.js';

/** Settles the swap requests of a pool in attempts of up to `MAX_SETTLEMENT_ATTEMPT_SIZE`, or cancels one. */
export const swapPolling = createPolledSettlementKind({
  kind: 'swap',
  store: swapSettlementStore,
  ledger: swapSettlementLedger,
});
