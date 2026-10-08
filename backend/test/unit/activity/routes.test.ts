import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { registerActivityRoutes } from '../../../src/activity/routes.js';
import type { Caller } from '../../../src/iam/authentication.js';
import { LiquidityWorkflow } from '../../../src/liquidity/workflow.js';
import { WalletRequestStore } from '../../../src/operations/requests.js';
import { WalletWorkflow } from '../../../src/operations/wallet-workflow.js';
import { NotFound } from '../../../src/platform/errors.js';
import { createServer } from '../../../src/platform/server.js';
import { epochNanos } from '../../../src/platform/time.js';
import { SwapWorkflow } from '../../../src/swaps/workflow.js';
import { WalletJournalFixture, WalletLedgerFixture } from '../operations/wallet-fixture.js';
import { NOW, withoutDatabase } from '../settlements/fixtures.js';

const CALLER: Caller = {
  account: { id: randomUUID(), issuer: 'issuer', subject: 'trader', displayName: 'Trader', role: 'TRADER' },
  accessToken: 'token',
};

describe('activity cursor errors', () => {
  const database = withoutDatabase();
  const history = new WalletRequestStore(database, 10);
  let app: FastifyInstance;
  let requestId: string;
  let owned: MockInstance<WalletRequestStore['ownedFrom']>;
  let readHistory: MockInstance<WalletRequestStore['history']>;

  beforeEach(async () => {
    const journal = new WalletJournalFixture('liquidity', () => NOW);
    const ledger = new WalletLedgerFixture('liquidity', () => NOW);
    app = createServer();
    app.decorateRequest('caller', null);
    app.addHook('onRequest', (request, _reply, done) => {
      request.caller = CALLER;
      done();
    });
    const wallet = new WalletWorkflow(journal, ledger, journal, app.log, () => NOW);
    const liquidity = new LiquidityWorkflow(wallet);
    const quote = await liquidity.quoteDeposit(CALLER.account, CALLER.accessToken, {
      poolId: 'pool',
      maxBaseAmount: '10',
      maxQuoteAmount: '25',
      slippageBps: 100,
    });
    const prepared = await liquidity.prepareDeposit(CALLER.account, CALLER.accessToken, {
      quoteId: quote.quoteId,
      minLpOut: quote.minLpOut,
      minRatio: quote.minRatio,
      maxRatio: quote.maxRatio,
      settlementDeadline: epochNanos(quote.settlementDeadline),
    });
    requestId = prepared.requestId;
    owned = vi.spyOn(history, 'ownedFrom').mockResolvedValue(await journal.owned('deposit', requestId, CALLER.account));
    readHistory = vi.spyOn(history, 'history');
    registerActivityRoutes(app, () => ({ swaps: new SwapWorkflow(wallet), liquidity, history }));
  });

  afterEach(async () => {
    await app.close();
    vi.restoreAllMocks();
  });

  afterAll(() => database.destroy());

  it('identifies the wrong family after checking ownership', async () => {
    const response = await app.inject({ url: `/v1/activity?type=all&cursor=withdraw:${requestId}` });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toEqual({
      status: 400,
      title: 'Bad Request',
      code: 'INVALID_ACTIVITY_CURSOR',
      detail: 'Invalid activity cursor',
    });
    expect(owned).toHaveBeenCalledWith(['deposit', 'withdraw'], requestId, CALLER.account);
    expect(readHistory).not.toHaveBeenCalled();
  });

  it("keeps another account's cursor private instead of disclosing its family", async () => {
    owned.mockRejectedValueOnce(new NotFound());
    const response = await app.inject({ url: `/v1/activity?type=all&cursor=withdraw:${requestId}` });
    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({ status: 404, title: 'Not Found', detail: 'Resource not found' });
    expect(readHistory).not.toHaveBeenCalled();
  });
});
