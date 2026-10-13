import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
} from 'kysely';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Account } from '../../../src/iam/accounts.js';
import { readWalletRequest, WalletRequestStore, type RequestRow } from '../../../src/operations/requests.js';
import type { WalletFamily } from '../../../src/operations/wallet-model.js';
import type { Database } from '../../../src/platform/database.js';

const CALLER: Account = {
  id: '00000000-0000-4000-8000-000000000100',
  issuer: 'issuer',
  subject: 'trader',
  displayName: 'Trader',
  role: 'TRADER',
};
const FAMILIES = ['swap', 'deposit', 'withdraw'] as const;
const CREATED = '2026-10-10 12:00:00.000001+00';
const LIVE_DEADLINE = '9999-01-01T00:00:00Z';
const PAST_DEADLINE = '2000-01-01T00:00:00Z';
const TERMINAL_FILTER = "status NOT IN ('SETTLED','WITHDRAWN','RECOVERED','FAILED','CANCELLED')";
const LIVE_DRAFT_FILTER = "(status <> 'PREPARED' OR (terms->>'settlementDeadline')::timestamptz > now())";

function requestRow(family: WalletFamily, id: string, status = 'READY', deadline = LIVE_DEADLINE): RequestRow {
  const created = deadline === PAST_DEADLINE ? '1999-12-31 12:00:00.000001+00' : CREATED;
  const pool = {
    poolId: 'pool',
    poolName: 'Pool',
    trader: 'trader',
    settlementDeadline: deadline,
  };
  const instruments = {
    baseInstrument: { admin: 'issuer', id: 'BASE' },
    quoteInstrument: { admin: 'issuer', id: 'QUOTE' },
    lpInstrument: { admin: 'dvv', id: 'LP' },
  };
  const terms =
    family === 'swap'
      ? {
          ...pool,
          direction: 'BaseToQuote',
          inputInstrument: instruments.baseInstrument,
          outputInstrument: instruments.quoteInstrument,
          amountIn: '1',
          expectedOut: '2',
          feeAmount: '0.003',
          minOut: '1.98',
        }
      : family === 'deposit'
        ? {
            ...pool,
            ...instruments,
            mode: 'PROPORTIONAL',
            maxBaseAmount: '1',
            maxQuoteAmount: '2',
            expectedBaseAmount: '1',
            expectedQuoteAmount: '2',
            expectedBaseRefund: '0',
            expectedQuoteRefund: '0',
            expectedLpOut: '1',
            minLpOut: '0.99',
            minRatio: '1.98',
            maxRatio: '2.02',
            initialMinimumLp: null,
          }
        : {
            ...pool,
            ...instruments,
            lpAmount: '1',
            expectedBaseOut: '1',
            expectedQuoteOut: '2',
            minBaseOut: '0.99',
            minQuoteOut: '1.98',
          };
  return {
    id,
    account_id: CALLER.id,
    quote_id: id,
    family,
    terms: JSON.stringify(terms),
    status,
    arrival_sequence: status === 'PREPARED' ? null : 1n,
    settlement_id: null,
    amount_out: null,
    result: null,
    allocation_cids:
      status === 'PREPARED' ? '[]' : JSON.stringify(family === 'swap' ? ['input', 'output'] : ['base', 'quote', 'lp']),
    cancellation: null,
    deferred_at: null,
    update_id: null,
    error_code: null,
    error: null,
    created_at: created,
    submitted_at: status === 'PREPARED' ? null : created,
    updated_at: CREATED,
  };
}

describe('wallet request SQL', () => {
  let database: Kysely<Database>;
  let store: WalletRequestStore;
  let returnedRows: RequestRow[];
  let queries: CompiledQuery[];

  beforeEach(() => {
    returnedRows = [
      requestRow('swap', '00000000-0000-4000-8000-000000000003'),
      requestRow('deposit', '00000000-0000-4000-8000-000000000002', 'BLOCKED'),
      requestRow('withdraw', '00000000-0000-4000-8000-000000000001', 'SETTLING'),
    ];
    queries = [];
    database = new Kysely<Database>({
      dialect: {
        createAdapter: () => new PostgresAdapter(),
        createDriver: () => new DummyDriver(),
        createIntrospector: (db) => new PostgresIntrospector(db),
        createQueryCompiler: () => new PostgresQueryCompiler(),
      },
      // Compile the store's SQL and supply database results without simulating its predicates.
      plugins: [
        {
          transformQuery: ({ node }) => node,
          transformResult: ({ result }) => Promise.resolve({ ...result, rows: returnedRows }),
        },
      ],
      log: (event) => {
        if (event.level === 'query') queries.push(event.query);
      },
    });
    store = new WalletRequestStore(database, 10);
  });

  afterEach(() => database.destroy());

  it('observes funded requests without selecting or decoding prepared transactions and signatures', async () => {
    returnedRows = returnedRows.map((row, index) => ({
      ...row,
      preparation_id: `preparation-${String(index)}`,
      begin_offset: index === 0 ? null : BigInt(index),
    }));

    const tracked = await store.tracked();

    expect(tracked).toEqual(
      returnedRows.map((row, index) => ({
        request: readWalletRequest(row),
        preparationId: `preparation-${String(index)}`,
        beginOffset: BigInt(index),
      })),
    );
    expect(queries).toHaveLength(1);
    const projection = queries[0]?.sql.split('FROM')[0]?.trim();
    expect(projection).toBe('SELECT r.*,p.id AS preparation_id,p.begin_offset');
  });

  it.each([
    ['swap', "r.family='swap'"],
    ['liquidity', "r.family IN ('deposit','withdraw')"],
  ] as const)('checks for any %s progress without fetching request or signing payloads', async (family, predicate) => {
    returnedRows = [];
    expect(await store.hasProgress(family)).toBe(false);
    returnedRows = [requestRow('swap', '00000000-0000-4000-8000-000000000003')];
    expect(await store.hasProgress(family)).toBe(true);

    expect(queries).toHaveLength(2);
    const query = queries[0]?.sql.replace(/\s+/g, ' ');
    expect(query).toBe(
      `SELECT 1 FROM request_preparations p JOIN requests r ON r.id=p.request_id WHERE ${predicate} AND (p.status IN ('SUBMITTING','UNRESOLVED') OR p.action='SUBMIT' AND p.status='CONFIRMED' AND r.status IN ('READY','BLOCKED','EXPIRED','SETTLING','WITHDRAWING','WITHDRAWAL_UNRESOLVED','RECOVERING','RECOVERY_UNRESOLVED','CANCELLING')) LIMIT 1`,
    );
    expect(queries[0]?.parameters).toEqual([]);
  });

  it.each([
    ['swap', "r.family='swap'"],
    ['liquidity', "r.family IN ('deposit','withdraw')"],
  ] as const)(
    'preserves %s observation eligibility, pool scope and submission ordering in SQL',
    async (family, predicate) => {
      returnedRows = [];

      await store.tracked(family, ['pool-one', 'pool-two']);

      expect(queries).toHaveLength(1);
      const query = queries[0];
      expect(query?.sql.replace(/\s+/g, ' ')).toContain(
        `WHERE ${predicate} AND p.action='SUBMIT' AND p.status='CONFIRMED' AND r.status IN ('READY','BLOCKED','EXPIRED','SETTLING','WITHDRAWING','WITHDRAWAL_UNRESOLVED','RECOVERING','RECOVERY_UNRESOLVED','CANCELLING') AND r.terms->>'poolId' IN ($1, $2) ORDER BY r.submitted_at,r.id`,
      );
      expect(query?.parameters).toEqual(['pool-one', 'pool-two']);
    },
  );

  it('retains the complete signed preparation projection for uncertain commands', async () => {
    returnedRows = [];

    await store.unresolved('swap', ['pool']);

    expect(queries).toHaveLength(1);
    const query = queries[0];
    expect(query?.sql.split('FROM')[0]?.trim()).toBe(
      'SELECT r.*,p.id AS preparation_id,p.command_id,p.action,p.signing,p.signature,p.begin_offset',
    );
    expect(query?.sql.replace(/\s+/g, ' ')).toContain(
      "WHERE r.family='swap' AND p.status IN ('SUBMITTING','UNRESOLVED') AND r.terms->>'poolId' IN ($1) ORDER BY p.created_at,p.id",
    );
    expect(query?.parameters).toEqual(['pool']);
  });

  it('does not query progress for an operator with no pools', async () => {
    expect(await store.tracked('swap', [])).toEqual([]);
    expect(await store.unresolved('liquidity', [])).toEqual([]);
    expect(queries).toEqual([]);
  });

  it('filters terminal states in SQL before applying the 100-item history limit', async () => {
    const page = await store.history(CALLER, FAMILIES, 100, null, null, true);

    expect(page.items.map(({ family, status }) => ({ family, status }))).toEqual([
      { family: 'swap', status: 'READY' },
      { family: 'deposit', status: 'BLOCKED' },
      { family: 'withdraw', status: 'SETTLING' },
    ]);
    expect(page.nextCursor).toBeNull();
    expect(queries).toHaveLength(1);
    const [query] = queries;
    expect(query?.sql).toContain('WHERE account_id=$1');
    expect(query?.sql).toMatch(/AND family IN \(\$2,\s*\$3,\s*\$4\)/);
    expect(query?.sql.replace(/\s+/g, ' ')).toContain(
      `AND ${TERMINAL_FILTER} AND ${LIVE_DRAFT_FILTER} AND true ORDER BY created_at DESC,id DESC LIMIT $7`,
    );
    expect(query?.parameters).toEqual([CALLER.id, ...FAMILIES, null, null, 101]);
  });

  it.each([undefined, false])('keeps terminal history and expired drafts when unfinished is %s', async (unfinished) => {
    returnedRows = [
      requestRow('swap', '00000000-0000-4000-8000-000000000005', 'SETTLED'),
      requestRow('swap', '00000000-0000-4000-8000-000000000004', 'WITHDRAWN'),
      requestRow('deposit', '00000000-0000-4000-8000-000000000003', 'RECOVERED'),
      requestRow('withdraw', '00000000-0000-4000-8000-000000000002', 'FAILED'),
      requestRow('swap', '00000000-0000-4000-8000-000000000001', 'CANCELLED'),
      requestRow('swap', '00000000-0000-4000-8000-000000000008', 'PREPARED', PAST_DEADLINE),
      requestRow('deposit', '00000000-0000-4000-8000-000000000007', 'PREPARED', PAST_DEADLINE),
      requestRow('withdraw', '00000000-0000-4000-8000-000000000006', 'PREPARED', PAST_DEADLINE),
    ];
    const page =
      unfinished === undefined
        ? await store.history(CALLER, FAMILIES, 100, null, null)
        : await store.history(CALLER, FAMILIES, 100, null, null, unfinished);

    expect(page.items.map(({ status }) => status)).toEqual([
      'SETTLED',
      'WITHDRAWN',
      'RECOVERED',
      'FAILED',
      'CANCELLED',
      'PREPARED',
      'PREPARED',
      'PREPARED',
    ]);
    expect(page.nextCursor).toBeNull();
    expect(queries).toHaveLength(1);
    expect(queries[0]?.sql).not.toContain('status NOT IN');
    expect(queries[0]?.sql).not.toContain("status <> 'PREPARED'");
    expect(queries[0]?.parameters).toEqual([CALLER.id, ...FAMILIES, null, null, 101]);
  });

  it('paginates unfinished requests using creation microseconds and the last returned ID', async () => {
    const first = await store.history(CALLER, FAMILIES, 2, null, null, true);
    const last = first.items.at(-1);
    expect(first.items.map(({ family }) => family)).toEqual(['swap', 'deposit']);
    expect(last?.createdAt).toBe('2026-10-10T12:00:00.000001Z');
    expect(first.nextCursor).toBe('00000000-0000-4000-8000-000000000002');
    if (!last) throw new Error('Expected an unfinished page boundary');

    returnedRows = returnedRows.slice(2);
    const second = await store.history(
      CALLER,
      FAMILIES,
      2,
      { createdAt: last.createdAt, id: last.requestId },
      null,
      true,
    );

    expect(second.items.map(({ family }) => family)).toEqual(['withdraw']);
    expect(second.nextCursor).toBeNull();
    expect(queries).toHaveLength(2);
    expect(queries[0]?.parameters).toEqual([CALLER.id, ...FAMILIES, null, null, 3]);
    expect(queries[1]?.sql).toContain(TERMINAL_FILTER);
    expect(queries[1]?.sql.replace(/\s+/g, ' ')).toContain(LIVE_DRAFT_FILTER);
    expect(queries[1]?.sql).toContain('(created_at,id)<($7::timestamptz,$8::uuid)');
    expect(queries[1]?.parameters).toEqual([CALLER.id, ...FAMILIES, null, null, last.createdAt, last.requestId, 3]);
  });

  it('combines the unfinished filter with the requested status', async () => {
    returnedRows = [requestRow('deposit', '00000000-0000-4000-8000-000000000002', 'BLOCKED')];
    const page = await store.history(CALLER, FAMILIES, 100, null, 'BLOCKED', true);

    expect(page.items.map(({ family, status }) => ({ family, status }))).toEqual([
      { family: 'deposit', status: 'BLOCKED' },
    ]);
    expect(queries).toHaveLength(1);
    expect(queries[0]?.sql).toContain('($5::text IS NULL OR status=$6)');
    expect(queries[0]?.sql).toContain(TERMINAL_FILTER);
    expect(queries[0]?.parameters).toEqual([CALLER.id, ...FAMILIES, 'BLOCKED', 'BLOCKED', 101]);
  });

  it('applies the live-deadline SQL predicate when the requested status is PREPARED', async () => {
    returnedRows = [
      requestRow('swap', '00000000-0000-4000-8000-000000000003', 'PREPARED'),
      requestRow('deposit', '00000000-0000-4000-8000-000000000002', 'PREPARED'),
      requestRow('withdraw', '00000000-0000-4000-8000-000000000001', 'PREPARED'),
    ];
    const page = await store.history(CALLER, FAMILIES, 100, null, 'PREPARED', true);

    expect(
      page.items.map(({ family, status, terms }) => ({ family, status, deadline: terms.settlementDeadline })),
    ).toEqual([
      { family: 'swap', status: 'PREPARED', deadline: LIVE_DEADLINE },
      { family: 'deposit', status: 'PREPARED', deadline: LIVE_DEADLINE },
      { family: 'withdraw', status: 'PREPARED', deadline: LIVE_DEADLINE },
    ]);
    expect(queries).toHaveLength(1);
    expect(queries[0]?.sql).toContain('($5::text IS NULL OR status=$6)');
    expect(queries[0]?.sql.replace(/\s+/g, ' ')).toContain(LIVE_DRAFT_FILTER);
    expect(queries[0]?.parameters).toEqual([CALLER.id, ...FAMILIES, 'PREPARED', 'PREPARED', 101]);
  });

  it('decodes EXPIRED requests with elapsed deadlines in unfinished history', async () => {
    returnedRows = [
      requestRow('swap', '00000000-0000-4000-8000-000000000003', 'EXPIRED', PAST_DEADLINE),
      requestRow('deposit', '00000000-0000-4000-8000-000000000002', 'EXPIRED', PAST_DEADLINE),
      requestRow('withdraw', '00000000-0000-4000-8000-000000000001', 'EXPIRED', PAST_DEADLINE),
    ];
    const page = await store.history(CALLER, FAMILIES, 100, null, null, true);

    expect(
      page.items.map(({ family, status, terms }) => ({ family, status, deadline: terms.settlementDeadline })),
    ).toEqual([
      { family: 'swap', status: 'EXPIRED', deadline: PAST_DEADLINE },
      { family: 'deposit', status: 'EXPIRED', deadline: PAST_DEADLINE },
      { family: 'withdraw', status: 'EXPIRED', deadline: PAST_DEADLINE },
    ]);
    expect(queries).toHaveLength(1);
    expect(queries[0]?.sql).toContain(TERMINAL_FILTER);
    expect(queries[0]?.sql.replace(/\s+/g, ' ')).toContain(LIVE_DRAFT_FILTER);
    expect(page.items.every(({ canRecover }) => canRecover)).toBe(true);
  });
});
