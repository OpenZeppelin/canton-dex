import type { Ledger, Transaction } from './ledger.js';

type HistoryReaders = readonly string[] | 'any';

/** Searches the bounded update range. A match can survive pruning, but missing history cannot establish absence. */
export async function scanHistory<T>(
  ledger: Ledger,
  beginOffset: number,
  loadReaders: () => HistoryReaders | Promise<HistoryReaders>,
  templates: readonly string[],
  match: (transaction: Transaction) => T | undefined,
): Promise<{ end: number; result?: T } | 'incomplete'> {
  const end = await ledger.loadLedgerEnd();
  if (!Number.isSafeInteger(beginOffset) || beginOffset < 0 || beginOffset > end) return 'incomplete';
  if (beginOffset === end) return { end };
  const readers = await loadReaders();
  const { participantPrunedUpToInclusive: prunedOffset = 0 } = await ledger.api.get('/v2/state/latest-pruned-offsets');
  if (!Number.isSafeInteger(prunedOffset) || prunedOffset < 0) return 'incomplete';
  const cumulative = templates.map((templateId) => ({
    identifierFilter: { TemplateFilter: { value: { templateId } } },
  }));
  const filters =
    readers === 'any'
      ? { filtersForAnyParty: { cumulative } }
      : { filtersByParty: Object.fromEntries(readers.map((party) => [party, { cumulative }])) };
  let cursor = Math.max(beginOffset, prunedOffset);
  while (cursor < end) {
    const page = await ledger.api.post('/v2/updates/get-updates-page', {
      body: {
        beginOffsetExclusive: cursor,
        endOffsetInclusive: end,
        maxPageSize: 100,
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
      return 'incomplete';
    const { updates = [] } = page;
    if (!Array.isArray(updates)) return 'incomplete';
    let result: T | undefined;
    for (const { update } of updates) {
      if (!update) return 'incomplete';
      if (!('Transaction' in update)) {
        if ('OffsetCheckpoint' in update || 'Reassignment' in update || 'TopologyTransaction' in update) continue;
        return 'incomplete';
      }
      const transaction = update.Transaction.value;
      if (!Number.isSafeInteger(transaction.offset) || transaction.offset <= cursor || transaction.offset > pageEnd) {
        return 'incomplete';
      }
      if (result === undefined) result = match(transaction);
    }
    if (result !== undefined) return { end, result };
    cursor = pageEnd;
  }
  // Pruning may have removed a matching transaction from the requested range.
  if (prunedOffset > beginOffset) return 'incomplete';
  return { end };
}
