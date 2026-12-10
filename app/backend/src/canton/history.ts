import type { Ledger, ReadableParties, Transaction } from './ledger.js';

/**
 * How a search of the update history ended. `incomplete` means the participant could not show the
 * whole range, so a match that was not seen may still exist.
 */
export type HistoryScan<T> =
  | { outcome: 'found'; end: number; result: T }
  | { outcome: 'absent'; end: number }
  | { outcome: 'incomplete' };

const INCOMPLETE = { outcome: 'incomplete' } as const;
const HISTORY_PAGE_SIZE = 100;

type HistoryPages = {
  interfaces: readonly string[];
  savePage: (begin: number, end: number, transactions: readonly Transaction[]) => Promise<void>;
};

/** Searches the bounded update range. A match can survive pruning, but missing history cannot establish absence. */
export function scanHistory<T>(
  ledger: Ledger,
  beginOffset: number,
  loadReaders: () => ReadableParties | Promise<ReadableParties>,
  templates: readonly string[],
  match: (transaction: Transaction) => T | undefined,
): Promise<HistoryScan<T>> {
  return readHistory(ledger, beginOffset, loadReaders, templates, match);
}

/** Saves each complete, ordered page in the bounded update range. */
export function scanHistoryPages(
  ledger: Ledger,
  beginOffset: number,
  loadReaders: () => ReadableParties | Promise<ReadableParties>,
  templates: readonly string[],
  pages: HistoryPages,
): Promise<HistoryScan<never>> {
  return readHistory<never>(ledger, beginOffset, loadReaders, templates, pages);
}

async function readHistory<T>(
  ledger: Ledger,
  beginOffset: number,
  loadReaders: () => ReadableParties | Promise<ReadableParties>,
  templates: readonly string[],
  visit: ((transaction: Transaction) => T | undefined) | HistoryPages,
): Promise<HistoryScan<T>> {
  const end = await ledger.loadLedgerEnd();
  if (!Number.isSafeInteger(beginOffset) || beginOffset < 0 || beginOffset > end) return INCOMPLETE;
  if (beginOffset === end) return { outcome: 'absent', end };
  const readers = await loadReaders();
  const { participantPrunedUpToInclusive: prunedOffset = 0 } = await ledger.api.get('/v2/state/latest-pruned-offsets');
  if (!Number.isSafeInteger(prunedOffset) || prunedOffset < 0) return INCOMPLETE;
  const pages = typeof visit === 'function' ? undefined : visit;
  if (pages && prunedOffset > beginOffset) return INCOMPLETE;
  const cumulative = [
    ...templates.map((templateId) => ({ identifierFilter: { TemplateFilter: { value: { templateId } } } })),
    ...(pages?.interfaces ?? []).map((interfaceId) => ({
      identifierFilter: { InterfaceFilter: { value: { interfaceId, includeInterfaceView: true } } },
    })),
  ];
  const filters =
    readers.scope === 'any'
      ? { filtersForAnyParty: { cumulative } }
      : { filtersByParty: Object.fromEntries(readers.parties.map((party) => [party, { cumulative }])) };
  let cursor = Math.max(beginOffset, prunedOffset);
  while (cursor < end) {
    const page = await ledger.api.post('/v2/updates/get-updates-page', {
      body: {
        beginOffsetExclusive: cursor,
        endOffsetInclusive: end,
        maxPageSize: HISTORY_PAGE_SIZE,
        updateFormat: {
          includeTransactions: {
            eventFormat: { ...filters, verbose: true },
            transactionShape: 'TRANSACTION_SHAPE_LEDGER_EFFECTS',
          },
        },
      },
    });
    const pageEnd = page.highestPageOffsetInclusive;
    if (
      page.lowestPageOffsetExclusive !== cursor ||
      !Number.isSafeInteger(pageEnd) ||
      pageEnd <= cursor ||
      pageEnd > end ||
      (!page.nextPageToken && pageEnd !== end)
    )
      return INCOMPLETE;
    const { updates = [] } = page;
    if (!Array.isArray(updates)) return INCOMPLETE;
    const transactions: Transaction[] = [];
    let result: T | undefined;
    for (const { update } of updates) {
      if (!update) return INCOMPLETE;
      if (!('Transaction' in update)) {
        if ('OffsetCheckpoint' in update || 'Reassignment' in update || 'TopologyTransaction' in update) continue;
        return INCOMPLETE;
      }
      const transaction = update.Transaction.value;
      if (!Number.isSafeInteger(transaction.offset) || transaction.offset <= cursor || transaction.offset > pageEnd) {
        return INCOMPLETE;
      }
      if (typeof visit === 'function') {
        if (result === undefined) result = visit(transaction);
      } else {
        if (transaction.offset <= (transactions.at(-1)?.offset ?? cursor)) return INCOMPLETE;
        transactions.push(transaction);
      }
    }
    if (result !== undefined) return { outcome: 'found', end, result };
    if (pages) await pages.savePage(cursor, pageEnd, transactions);
    cursor = pageEnd;
  }
  // Pruning may have removed a matching transaction from the requested range.
  if (prunedOffset > beginOffset) return INCOMPLETE;
  return { outcome: 'absent', end };
}
