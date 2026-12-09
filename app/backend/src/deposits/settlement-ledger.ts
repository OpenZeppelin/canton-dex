import { toDepositTerms } from '@canton-dex/shared';
import { createSettlementLedger } from '../liquidity-requests/settlement-ledger.js';
import { parseDepositSettlementId } from './deposit-ledger.js';

export const SETTLE_DEPOSITS_CHOICE = 'VenueDelegation_SettleDeposits';

export const depositSettlementLedger = createSettlementLedger({
  choice: SETTLE_DEPOSITS_CHOICE,
  toTerms: toDepositTerms,
  parseSettlementId: parseDepositSettlementId,
});
