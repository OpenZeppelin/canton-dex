import { expect, it, vi } from 'vitest';
import { scanHistory } from '../../../src/canton/history.js';
import type { Ledger, ReadableParties, Transaction } from '../../../src/canton/ledger.js';

type Call = (resource: string, args?: { body: Record<string, unknown> }) => Promise<unknown>;

interface LedgerState {
  end?: number;
  pruned?: number;
  pages?: object[];
}

const templates = ['#app:Module:Template'];
const reader = 'reader::1220';
const matchingTransaction = { commandId: 'command', updateId: 'matched' };

function createPage(from: number, to: number, updates: object[] = [], nextPageToken?: string) {
  return {
    lowestPageOffsetExclusive: from,
    highestPageOffsetInclusive: to,
    updates,
    ...(nextPageToken ? { nextPageToken } : {}),
  };
}

function update(offset: number, fields = matchingTransaction) {
  return { update: { Transaction: { value: { ...fields, offset } } } };
}

function scan({ end = 110, pruned, pages = [] }: LedgerState = {}) {
  const loadLedgerEnd = vi.fn().mockResolvedValue(end);
  const get = vi.fn<Call>().mockResolvedValue(pruned === undefined ? {} : { participantPrunedUpToInclusive: pruned });
  const post = vi.fn<Call>();
  for (const response of pages) post.mockResolvedValueOnce(response);
  const ledger = { loadLedgerEnd, api: { get, post } } as unknown as Ledger;
  const loadReaders = vi.fn<() => ReadableParties>().mockReturnValue({ scope: 'parties', parties: [reader] });
  const match = (transaction: Transaction) =>
    transaction.commandId === matchingTransaction.commandId ? transaction.updateId : undefined;
  return {
    get,
    post,
    loadReaders,
    run: (beginOffset = 100) => scanHistory(ledger, beginOffset, loadReaders, templates, match),
  };
}

it('does not read history or resolve readers when the ledger has not moved', async () => {
  const { get, post, loadReaders, run } = scan({ end: 100 });
  await expect(run()).resolves.toEqual({ outcome: 'absent', end: 100 });
  expect(loadReaders).not.toHaveBeenCalled();
  expect(get).not.toHaveBeenCalled();
  expect(post).not.toHaveBeenCalled();
});

it('follows the requested projections in order and ignores checkpoints', async () => {
  const checkpoint = { update: { OffsetCheckpoint: { value: { offset: 105 } } } };
  const pages = [
    createPage(100, 104, [], 'next'),
    createPage(104, 107, [checkpoint], 'next'),
    createPage(107, 110, [update(108)]),
  ];
  const cumulative = templates.map((templateId) => ({
    identifierFilter: { TemplateFilter: { value: { templateId } } },
  }));
  for (const [readers, filters] of [
    [
      { scope: 'parties', parties: [reader, 'other'] },
      { filtersByParty: { [reader]: { cumulative }, other: { cumulative } } },
    ],
    [{ scope: 'any' }, { filtersForAnyParty: { cumulative } }],
  ] as const) {
    const { post, loadReaders, run } = scan({ pages });
    loadReaders.mockReturnValue(readers);
    await expect(run()).resolves.toEqual({ outcome: 'found', end: 110, result: matchingTransaction.updateId });
    expect(post.mock.calls.map(([, args]) => args?.body.beginOffsetExclusive)).toEqual([100, 104, 107]);
    expect(post.mock.calls[0]?.[1]?.body).toMatchObject({
      endOffsetInclusive: 110,
      updateFormat: {
        includeTransactions: {
          eventFormat: { verbose: true, ...filters },
          transactionShape: 'TRANSACTION_SHAPE_LEDGER_EFFECTS',
        },
      },
    });
  }
});

it('finds a surviving match after pruning and reports incomplete history when there is no match', async () => {
  const matched = scan({ pruned: 105, pages: [createPage(105, 110, [update(106)])] });
  await expect(matched.run()).resolves.toEqual({ outcome: 'found', end: 110, result: matchingTransaction.updateId });
  expect(matched.post.mock.calls[0]?.[1]).toMatchObject({ body: { beginOffsetExclusive: 105 } });
  await expect(scan({ pruned: 105, pages: [createPage(105, 110)] }).run()).resolves.toEqual({ outcome: 'incomplete' });
  await expect(scan({ pruned: 100, pages: [createPage(100, 110)] }).run()).resolves.toEqual({
    outcome: 'absent',
    end: 110,
  });
});

it.each<[string, LedgerState, number]>([
  ['a begin offset beyond the ledger end', { end: 99 }, 100],
  ['a negative begin offset', {}, -1],
  ['a fractional begin offset', {}, 100.5],
  ['a negative pruning offset', { pruned: -1 }, 100],
  ['a fractional pruning offset', { pruned: 100.5 }, 100],
  ['a page that starts elsewhere', { pages: [createPage(101, 110)] }, 100],
  ['a page that does not advance', { pages: [createPage(100, 100)] }, 100],
  ['a page that ends beyond the ledger end', { pages: [createPage(100, 111)] }, 100],
  ['a last page that stops short', { pages: [createPage(100, 105)] }, 100],
  ['a missing update entry', { pages: [createPage(100, 110, [{}])] }, 100],
  ['a page without an end offset', { pages: [{ lowestPageOffsetExclusive: 100, updates: [] }] }, 100],
])('reports incomplete history for %s', async (_case, state, beginOffset) => {
  await expect(scan(state).run(beginOffset)).resolves.toEqual({ outcome: 'incomplete' });
});

it.each([{}, { UnknownUpdate: {} }])(
  'reports incomplete history for an unrecognized ledger update %o',
  async (value) => {
    await expect(scan({ pages: [createPage(100, 110, [{ update: value }])] }).run()).resolves.toEqual({
      outcome: 'incomplete',
    });
  },
);
