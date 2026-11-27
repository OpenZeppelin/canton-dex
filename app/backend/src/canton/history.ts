import type { Ledger, Template, Transaction } from './ledger.js';

/**
 * Looks for the command after `beginOffset`, through the ledger end recorded at the start.
 * Filters by the supplied templates, the given party and the parties listed by the SDK.
 * Returns a match even if earlier updates were pruned. With no match, `{ end }` means the full
 * range was checked. Invalid offsets, gaps in the pages or missing history yield `'incomplete'`.
 */
export async function findCommandTransaction(
  ledger: Ledger,
  commandId: string,
  beginOffset: number,
  party: string,
  templates: readonly Template[],
): Promise<{ end: number; transaction?: Transaction } | 'incomplete'> {
  const end = await ledger.ledgerEnd();
  if (!Number.isSafeInteger(beginOffset) || beginOffset < 0 || beginOffset > end) return 'incomplete';
  if (beginOffset === end) return { end };
  const [{ participantPrunedUpToInclusive: prunedOffset = 0 }, readers] = await Promise.all([
    ledger.api.get('/v2/state/latest-pruned-offsets'),
    ledger.sdk().then((sdk) => sdk.party.list()),
  ]);
  if (!Number.isSafeInteger(prunedOffset) || prunedOffset < 0) return 'incomplete';
  const cumulative = templates.map((template) => ({
    identifierFilter: { TemplateFilter: { value: { templateId: template.query } } },
  }));
  const filtersByParty = Object.fromEntries([party, ...readers].map((reader) => [reader, { cumulative }]));
  let cursor = Math.max(beginOffset, prunedOffset);
  while (cursor < end) {
    const page = await ledger.api.post('/v2/updates/get-updates-page', {
      body: {
        beginOffsetExclusive: cursor,
        endOffsetInclusive: end,
        maxPageSize: 100,
        updateFormat: {
          includeTransactions: {
            eventFormat: { filtersByParty, verbose: true },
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
    for (const { update } of page.updates ?? []) {
      if (!update || !('Transaction' in update) || update.Transaction.value.commandId !== commandId) continue;
      return { end, transaction: update.Transaction.value };
    }
    cursor = pageEnd;
  }
  // Pruning may have removed a matching transaction from the requested range.
  if (prunedOffset > beginOffset) return 'incomplete';
  return { end };
}
