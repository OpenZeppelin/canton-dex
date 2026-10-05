import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { sql } from 'kysely';
import { Value } from 'typebox/value';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { registerActivityRoutes } from '../../src/activity/routes.js';
import type { Account } from '../../src/iam/accounts.js';
import { WalletRequestStore } from '../../src/operations/requests.js';
import { SwapTerms } from '../../src/operations/wallet-model.js';
import { jsonText } from '../../src/platform/json.js';
import { INVALID_REQUEST } from '../../src/platform/errors.js';
import { createServer } from '../../src/platform/server.js';
import { requestId, type QueueRequest } from '../../src/settlements/model.js';
import { liquidity, swap } from '../unit/settlements/fixtures.js';
import { scenario } from './support/scenario.js';
import { scratchDatabase, type ScratchDatabase } from './support/scratch-database.js';

const DATABASE_URL = process.env.DEX_SETTLEMENT_TEST_DATABASE_URL;
const caller: Account = { id: randomUUID(), issuer: 'test', subject: 'trader', displayName: 'Trader', role: 'TRADER' };
const other = { ...caller, id: randomUUID(), subject: 'other' };
const unused = () => {
  throw new Error('Combined activity must not reach a workflow or ledger');
};

describe.runIf(scenario('swaps') && DATABASE_URL)('combined trader activity', () => {
  let scratch: ScratchDatabase;
  let app: FastifyInstance;
  let requests: QueueRequest[];
  let privateId: string;

  beforeEach(async () => {
    scratch = await scratchDatabase(DATABASE_URL ?? '');
    for (const account of [caller, other]) {
      await sql`INSERT INTO accounts(id,issuer,subject,display_name,role)
        VALUES(${account.id},${account.issuer},${account.subject},${account.displayName},${account.role})`.execute(
        scratch.db,
      );
    }
    requests = [swap(1n), liquidity(2n, 'DEPOSIT', 'READY'), liquidity(3n, 'WITHDRAW', 'EXPIRED')].map(
      (entry, index) => {
        const id = `00000000-0000-0000-0000-${String(index + 1).padStart(12, '0')}`;
        return entry.type === 'swap'
          ? { ...entry, request: { ...entry.request, swapId: id } }
          : { ...entry, request: { ...entry.request, requestId: id } };
      },
    );
    const hidden = swap(4n);
    privateId = requestId(hidden);
    for (const entry of [...requests, hidden]) {
      const account = entry === hidden ? other : caller;
      const terms = entry.type === 'swap' ? Value.Decode(SwapTerms, entry.request) : entry.request.terms;
      await sql`INSERT INTO request_quotes(id,account_id,family,payload)
        VALUES(${entry.request.quoteId},${account.id},${entry.type},'{}')`.execute(scratch.db);
      await sql`INSERT INTO requests(id,account_id,quote_id,family,terms,status,created_at)
        VALUES(${requestId(entry)},${account.id},${entry.request.quoteId},${entry.type},${jsonText(terms)}::jsonb,
          ${entry.request.status},${entry.request.createdAt}::timestamptz)`.execute(scratch.db);
    }
    app = createServer();
    app.decorateRequest('caller', null);
    app.addHook('onRequest', (request, _reply, done) => {
      request.caller = { account: caller, accessToken: 'request-token' };
      done();
    });
    registerActivityRoutes(app, () => ({
      swaps: { activity: unused } as never,
      liquidity: { activity: unused } as never,
      history: new WalletRequestStore(scratch.db, 10),
    }));
  });

  afterEach(async () => {
    await app.close();
    await scratch.drop();
  });

  function page(query = '') {
    return app.inject({ method: 'GET', url: `/v1/activity?type=all${query}` });
  }

  function id(index: number): string {
    const request = requests[index];
    if (!request) throw new Error('Missing activity fixture');
    return requestId(request);
  }

  it('orders and pages every family together without exposing another owner', async () => {
    const first = await page('&limit=2');
    expect(first.statusCode).toBe(200);
    const body = first.json<{ items: QueueRequest[]; nextCursor: string }>();
    expect(body.items.map((item) => [item.type, requestId(item)])).toEqual(
      requests
        .slice(1)
        .reverse()
        .map((item) => [item.type, requestId(item)]),
    );
    expect(body.nextCursor).toBe(`deposit:${id(1)}`);
    expect(body.items.every((item) => !('family' in item.request))).toBe(true);
    const second = await page(`&limit=2&cursor=${body.nextCursor}`);
    expect(second.statusCode).toBe(200);
    expect(second.json<{ items: QueueRequest[]; nextCursor: null }>().items.map(requestId)).toEqual([id(0)]);
    expect(second.json<{ nextCursor: null }>().nextCursor).toBeNull();
    const ready = await page('&status=READY');
    expect(ready.statusCode).toBe(200);
    expect(ready.json<{ items: QueueRequest[] }>().items.map(requestId)).toEqual(
      requests.slice(0, 2).reverse().map(requestId),
    );
  });

  it('keeps cursor ownership, family validation and status precedence', async () => {
    expect((await page(`&cursor=swap:${privateId}`)).statusCode).toBe(404);
    expect((await page(`&cursor=withdraw:${id(1)}`)).statusCode).toBe(400);
    expect((await page(`&cursor=deposit:${id(0)}`)).statusCode).toBe(404);
    const response = await page(`&status=INVALID&cursor=swap:${privateId}`);
    expect(response.statusCode).toBe(400);
    expect(response.json<{ detail: string }>().detail).toBe(INVALID_REQUEST);
  });
});
