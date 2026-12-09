import { randomUUID } from 'node:crypto';
import { toSwapSettlementId, type SwapTerms } from '@canton-dex/shared';
import { depositPoolId } from './deposit-fixture.js';

/** A pair already observed on the ledger, before either allocation has been withdrawn. */
export function createSwapRequestRow(terms: SwapTerms, partyId: string, updateId: string = randomUUID()) {
  return {
    trader_party: partyId,
    terms: JSON.stringify(terms),
    swap_id: toSwapSettlementId(terms),
    pool_id: depositPoolId,
    grant_id: 'access',
    update_id: updateId,
    input_allocation: updateId + '-input',
    output_allocation: updateId + '-output',
    created_at: new Date().toISOString(),
    ledger_offset: '1',
    node_id: 0,
    synchronizer_id: 'sync',
  };
}
