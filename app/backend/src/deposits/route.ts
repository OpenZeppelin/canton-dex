import { DepositQuote, DepositQuoteInput } from '@canton-dex/shared';
import type { FastifyInstance } from 'fastify';
import { registerLiquidityRequestRoutes } from '../liquidity-requests/route.js';
import type { VenueServices } from '../venue/workflow.js';
import * as deposits from './workflow.js';

export function registerDepositRequestRoutes(app: FastifyInstance, services: VenueServices): void {
  registerLiquidityRequestRoutes(app, services, {
    kind: 'deposit',
    schemas: { quoteInput: DepositQuoteInput, quote: DepositQuote },
    loadLedger: async () => (await import('./deposit-ledger.js')).depositLedger,
    workflow: {
      quote: deposits.quoteDeposit,
      prepare: deposits.prepareDeposit,
      submit: deposits.submitDeposit,
      reconcile: deposits.reconcileDeposit,
      list: deposits.listDepositRequests,
    },
  });
}
