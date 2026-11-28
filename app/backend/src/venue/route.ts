import { WalletCompletion, WalletExecute, WalletTransaction } from '@canton-dex/shared';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { ledgerForCaller, type LedgerApi } from '../canton/ledger.js';
import { requireCaller } from '../iam/authentication.js';
import { requireTradingParty } from '../onboarding/store.js';
import { ledgerApiUrl } from '../platform/config.js';
import type { Db } from '../platform/database.js';
import type { OperatorPools } from './pools.js';
import {
  executeWalletTransaction,
  listPools,
  prepareWalletTransaction,
  walletTransactionCompletion,
} from './workflow.js';

/** Serves venue pools and interactive transactions for an approved trader. */
export function registerVenueRoutes(app: FastifyInstance, db: Db, operatorPools: OperatorPools): void {
  app.get('/v1/pools', { config: { access: 'authenticated' } }, (request) =>
    listPools(requireCaller(request), operatorPools),
  );

  function asTrader<Body extends Pick<WalletTransaction, 'partyId' | 'synchronizerId'>>(
    operation: (api: LedgerApi, userId: string, body: Body) => Promise<unknown>,
  ) {
    return async (request: FastifyRequest & { body: Body }) => {
      const caller = requireCaller(request);
      await requireTradingParty(db, caller.account.id, request.body.partyId, request.body.synchronizerId);
      return operation(ledgerForCaller(ledgerApiUrl, caller.accessToken), caller.account.subject, request.body);
    };
  }

  const trader = { access: 'TRADER' } as const;
  app.post<{ Body: WalletTransaction }>(
    '/v1/transactions/prepare',
    { config: trader, schema: { body: WalletTransaction } },
    asTrader(prepareWalletTransaction),
  );
  app.post<{ Body: WalletExecute }>(
    '/v1/transactions/execute',
    { config: trader, schema: { body: WalletExecute } },
    asTrader(executeWalletTransaction),
  );
  app.post<{ Body: WalletCompletion }>(
    '/v1/transactions/completion',
    { config: trader, schema: { body: WalletCompletion } },
    asTrader(walletTransactionCompletion),
  );
}
