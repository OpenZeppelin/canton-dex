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
import { epochNanos, instantText } from '../../../src/platform/time.js';
import { SwapWorkflow } from '../../../src/swaps/workflow.js';
import { WalletJournalFixture, WalletLedgerFixture } from '../operations/wallet-fixture.js';
import { NOW, withoutDatabase } from '../settlements/fixtures.js';

const CALLER: Caller = {
  account: { id: randomUUID(), issuer: 'issuer', subject: 'trader', displayName: 'Trader', role: 'TRADER' },
  accessToken: 'token',
};

describe('trader activity', () => {
  const database = withoutDatabase();
  const history = new WalletRequestStore(database, 10);
  let app: FastifyInstance;
  let requestId: string;
  let owned: MockInstance<WalletRequestStore['ownedFrom']>;
  let readHistory: MockInstance<WalletRequestStore['history']>;
  let swapActivity: MockInstance<SwapWorkflow['activity']>;
  let liquidityActivity: MockInstance<LiquidityWorkflow['activity']>;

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
    readHistory = vi.spyOn(history, 'history').mockResolvedValue({ items: [], nextCursor: null });
    const swaps = new SwapWorkflow(wallet);
    swapActivity = vi.spyOn(swaps, 'activity').mockResolvedValue({ items: [], nextCursor: null });
    liquidityActivity = vi.spyOn(liquidity, 'activity').mockResolvedValue({ items: [], nextCursor: null });
    registerActivityRoutes(app, () => ({ swaps, liquidity, history }));
  });

  afterEach(async () => {
    await app.close();
    vi.restoreAllMocks();
  });

  afterAll(() => database.destroy());

  it.each(['', '&unfinished=false'])('keeps combined history unfiltered by default (%s)', async (query) => {
    const response = await app.inject({ url: `/v1/activity?type=all${query}` });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ items: [], nextCursor: null });
    expect(readHistory).toHaveBeenCalledWith(CALLER.account, ['swap', 'deposit', 'withdraw'], 50, null, null, false);
  });

  it('keeps the status, page size and owned cursor with the unfinished filter', async () => {
    const response = await app.inject({
      url: `/v1/activity?type=all&unfinished=true&status=READY&limit=2&cursor=deposit:${requestId}`,
    });
    expect(response.statusCode).toBe(200);
    expect(owned).toHaveBeenCalledWith(['deposit', 'withdraw'], requestId, CALLER.account);
    expect(readHistory).toHaveBeenCalledWith(
      CALLER.account,
      ['swap', 'deposit', 'withdraw'],
      2,
      { createdAt: instantText(NOW), id: requestId },
      'READY',
      true,
    );
  });

  it.each(['true', '%20TRUE%20'])('parses unfinished=%s through the boolean reader', async (value) => {
    const response = await app.inject({ url: `/v1/activity?type=all&unfinished=${value}` });
    expect(response.statusCode).toBe(200);
    expect(readHistory).toHaveBeenCalledWith(CALLER.account, ['swap', 'deposit', 'withdraw'], 50, null, null, true);
  });

  it.each(['PREPARED', 'EXPIRED'])('combines unfinished with status=%s', async (status) => {
    const response = await app.inject({ url: `/v1/activity?type=all&unfinished=true&status=${status}` });
    expect(response.statusCode).toBe(200);
    expect(readHistory).toHaveBeenCalledWith(CALLER.account, ['swap', 'deposit', 'withdraw'], 50, null, status, true);
  });

  it.each(['', '&type=swap', '&type=deposit', '&type=withdraw'])(
    'refuses unfinished requests on a single-family route (%s)',
    async (query) => {
      const response = await app.inject({ url: `/v1/activity?unfinished=true${query}` });
      expect(response.statusCode).toBe(400);
      expect(response.json()).toMatchObject({ detail: 'Invalid request fields or request body' });
      expect(readHistory).not.toHaveBeenCalled();
      expect(swapActivity).not.toHaveBeenCalled();
      expect(liquidityActivity).not.toHaveBeenCalled();
    },
  );

  it.each(['1', 'yes', ''])('refuses invalid unfinished=%s', async (value) => {
    const response = await app.inject({ url: `/v1/activity?type=all&unfinished=${value}` });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ detail: 'Invalid request fields or request body' });
    expect(readHistory).not.toHaveBeenCalled();
  });

  it.each(['swap', 'deposit', 'withdraw'])('leaves %s history unchanged for unfinished=false', async (type) => {
    const response = await app.inject({ url: `/v1/activity?type=${type}&unfinished=false` });
    expect(response.statusCode).toBe(200);
    expect(readHistory).not.toHaveBeenCalled();
    if (type === 'swap') expect(swapActivity).toHaveBeenCalledWith(CALLER.account, 50, null, null);
    else expect(liquidityActivity).toHaveBeenCalledWith(CALLER.account, type.toUpperCase(), 50, null, null);
  });

  it('validates status and page size before reading unfinished history', async () => {
    for (const query of ['status=UNKNOWN', 'limit=101']) {
      const response = await app.inject({ url: `/v1/activity?type=all&unfinished=true&${query}` });
      expect(response.statusCode).toBe(400);
    }
    expect(readHistory).not.toHaveBeenCalled();
  });

  it('identifies the wrong family after checking ownership', async () => {
    const response = await app.inject({ url: `/v1/activity?type=all&unfinished=true&cursor=withdraw:${requestId}` });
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
    const response = await app.inject({ url: `/v1/activity?type=all&unfinished=true&cursor=withdraw:${requestId}` });
    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({ status: 404, title: 'Not Found', detail: 'Resource not found' });
    expect(readHistory).not.toHaveBeenCalled();
  });
});
