import { toWithdrawalSettlementId, toWithdrawalTerms, type WithdrawalQuote } from '@canton-dex/shared';
import type { StoredRequestPreparations } from '../src/platform/database.js';
import { createRequestCommand } from './deposit-fixture.js';

export function createWithdrawalQuote(poolId: string): WithdrawalQuote {
  return {
    input: { poolId, lpAmount: '3', toleranceBps: 50 },
    stateCid: 'quoted-state',
    baseAmount: '2',
    quoteAmount: '6',
    minBaseOut: '1.99',
    minQuoteOut: '5.97',
    baseDecimals: 6,
    quoteDecimals: 6,
    settlementDeadline: '2026-12-04T11:30:00.000Z',
  };
}

export function createStoredWithdrawalPreparation(
  requestId: string,
  poolId: string,
  grantContractId = 'grant',
): StoredRequestPreparations['withdrawal'] {
  const quote = createWithdrawalQuote(poolId);
  return {
    beginOffset: 4,
    settlementId: toWithdrawalSettlementId(toWithdrawalTerms(requestId, quote)),
    preparation: {
      outcome: 'prepared',
      wallet: 'cip103',
      requestId,
      quote,
      command: createRequestCommand(grantContractId),
      lpInstrument: { admin: 'dvv', id: `lp:${poolId}` },
    },
  };
}
