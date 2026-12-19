import { WithdrawalQuote, WithdrawalQuoteInput } from '@canton-dex/shared';
import type { FastifyInstance } from 'fastify';
import { registerLiquidityRequestRoutes } from '../liquidity-requests/route.js';
import type { VenueServices } from '../venue/workflow.js';
import * as withdrawals from './workflow.js';

/** Registers the trader's withdrawal requests and the operator's list of them. */
export function registerWithdrawalRequestRoutes(app: FastifyInstance, services: VenueServices): void {
  registerLiquidityRequestRoutes(app, services, {
    kind: 'withdrawal',
    schemas: { quoteInput: WithdrawalQuoteInput, quote: WithdrawalQuote },
    loadLedger: async () => (await import('./withdrawal-ledger.js')).withdrawalLedger,
    workflow: {
      quote: withdrawals.quoteWithdrawal,
      prepare: withdrawals.prepareWithdrawal,
      submit: withdrawals.submitWithdrawal,
      reconcile: withdrawals.reconcileWithdrawal,
      list: withdrawals.listWithdrawalRequests,
    },
  });
}
