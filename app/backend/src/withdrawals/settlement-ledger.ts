import { toWithdrawalTerms } from '@canton-dex/shared';
import { createSettlementLedger } from '../liquidity-requests/settlement-ledger.js';
import { parseWithdrawalSettlementId } from './withdrawal-ledger.js';

export const SETTLE_WITHDRAWALS_CHOICE = 'VenueDelegation_SettleWithdrawals';

export const withdrawalSettlementLedger = createSettlementLedger({
  choice: SETTLE_WITHDRAWALS_CHOICE,
  toTerms: toWithdrawalTerms,
  parseSettlementId: parseWithdrawalSettlementId,
});
