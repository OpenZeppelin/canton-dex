import { DexClientError, type OwnSwapRequestPage, type PoolSummary, type SwapRequest } from '@canton-dex/client';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { WalletConnectionProvider } from '../../app/walletConnection';
import { createClientForTest, createPoolForTest } from '../../test/client';
import { WalletError } from '@canton-dex/client/wallets';
import { clickButton, closeRequestDetails, signer } from '../../test/onboarding';
import {
  createSwapRecoveryPreparationForTest,
  createSwapRecoveryForTest,
  createSwapRequestForTest,
  swapTerms,
} from '../../test/swaps';
import {
  createCip103WalletForTest,
  createSnapWalletForTest,
  createUserRejection,
  createWalletConnectionForTest,
} from '../../test/wallets';
import { OperatorSwapRequests } from './OperatorSwapRequests';
import { SwapActivity } from './SwapActivity';

const swapPool = createPoolForTest('pool', 'dCBTC');
const beforeDeadline = Date.parse('2026-12-09T11:45:00.000Z');
const afterDeadline = Date.parse('2026-12-09T12:00:00.000Z');
const lockedSwap = createSwapRequestForTest('input-A');
const inputReturnedSwap = createSwapRequestForTest('input-B', { inputReturned: true });
const receiptReleasedSwap = createSwapRequestForTest('input-C', { outputReleased: true });
const recoveredSwap = createSwapRequestForTest('input-D', { inputReturned: true, outputReleased: true });
/** The second pair under the request ID of `lockedSwap`. */
const repeatedSwap = createSwapRequestForTest('input-E');
/**
 * A swap whose settlement is final with its allocations still open, so that no check of the list runs on its own while
 * a test reads the list with real timers and then sets the replies of the next reads.
 */
const skip = (swap: SwapRequest): SwapRequest => ({
  ...swap,
  settlement: { outcome: 'skipped', reason: 'allocation-inactive' },
});
const submittedNote = /Your wallet was asked to withdraw the allocation\./;
const settled = {
  outcome: 'settled',
  amountOut: '27.198326',
  receiptCid: 'receipt-S',
  stateCid: 'state-S',
  updateId: 'update-S',
} as const;
/** A swap in the other direction that settled with more than its signed minimum. */
const settledSwap = createSwapRequestForTest('input-S', {
  terms: { ...swapTerms, direction: 'QuoteToBase' },
  settlement: settled,
});

afterEach(() => {
  vi.useRealTimers();
});

const createPage = (
  items: SwapRequest[],
  nextCursor: string | null = null,
  reportedAtMs = Date.now(),
): OwnSwapRequestPage => ({ items, nextCursor, reportedAtMs });

/** The pair as the list shows it once the venue indexes the withdrawal of `leg`. */
const markWithdrawn = (swap: SwapRequest, leg: 'input' | 'output'): SwapRequest =>
  leg === 'input' ? { ...swap, inputReturned: true } : { ...swap, outputReleased: true };

/** What follows the request ID in the swap ID, which the check of a submitted leg searches for. */
const searchOf = ({ swapId, terms }: SwapRequest) => swapId.slice(`swap:${terms.requestId}`.length);

const listSearches = (client: ClientForTest) =>
  client.swaps.listOwnSwapRequests.mock.calls.map(([query]) => query?.search);

/** Holds the next check of a submitted leg until the test answers with the pair the list shows. */
function deferRecoveryCheck(client: ClientForTest) {
  const check = Promise.withResolvers<SwapRequest>();
  client.swaps.listOwnSwapRequests.mockImplementationOnce(async () => createPage([await check.promise]));
  return check;
}

type ClientForTest = ReturnType<typeof createClientForTest>;

/**
 * Shows Alice's swap activity at `now` with the `wallet` kind connected, by default a CIP-0103 wallet. Alice has no pool
 * access.
 * The catalogue lists `pools`. The first page lists `items` unless `listPages` sets the replies of the list before the
 * first read. The client fails any read of the onboarding.
 */
function renderActivity(
  items: SwapRequest[],
  {
    now = afterDeadline,
    reportedAtMs = now,
    wallet = 'cip103',
    listPages,
    pools = [{ ...swapPool, hasPoolAccess: false }],
  }: {
    now?: number;
    reportedAtMs?: number;
    wallet?: 'cip103' | 'snap' | 'none';
    listPages?: (list: ClientForTest['swaps']['listOwnSwapRequests']) => void;
    pools?: PoolSummary[];
  } = {},
) {
  vi.useFakeTimers({ toFake: ['Date'], now });
  const client = createClientForTest();
  client.pools.listPools.mockResolvedValue(pools);
  client.swaps.listOwnSwapRequests.mockResolvedValue(createPage(items, null, reportedAtMs));
  listPages?.(client.swaps.listOwnSwapRequests);
  const connection = createWalletConnectionForTest('trader');
  const cip103Wallet = createCip103WalletForTest({ reserve: vi.fn(), release: vi.fn() });
  const snapWallet = createSnapWalletForTest();
  if (wallet === 'cip103') connection.setSnapshot({ cip103Wallet });
  if (wallet === 'snap') connection.setSnapshot({ snapSession: { wallet: snapWallet, isCurrent: () => true } });
  render(
    <WalletConnectionProvider identity="trader" connection={connection}>
      <SwapActivity client={client} />
    </WalletConnectionProvider>,
  );
  return { client, cip103Wallet, snapWallet };
}

const swapReference = /^Details for request /;
const settlementLabels =
  /^(Queued|Settlement in progress|Deferred|Withdrawn|Return in progress|Funds returned|Settled)$/;

/** Opens the details of the swap in row `index` from its reference, since pairs can share a request ID. */
async function openSwapDetails(index = 0) {
  fireEvent.click((await screen.findAllByRole('button', { name: swapReference })).at(index) ?? document.body);
  return within(await screen.findByRole('dialog'));
}

/** What `read` finds in the details of each swap, which open one at a time. */
async function readEachSwap<T>(read: (details: Awaited<ReturnType<typeof openSwapDetails>>) => T) {
  const results: T[] = [];
  const count = screen.getAllByRole('button', { name: swapReference }).length;
  for (let index = 0; index < count; index++) {
    results.push(read(await openSwapDetails(index)));
    closeRequestDetails();
  }
  return results;
}

/** Each shown swap as its terms and, per allocation, its ID, its state and its action if any. */
const listShownSwaps = () =>
  readEachSwap((details) => ({
    terms: details.getAllByRole('definition')[0]?.textContent,
    allocations: details
      .getAllByRole('listitem')
      .map((item) => [
        item.querySelector('code')?.title,
        within(item).getByText(/^(Locked|Returned|Paid|Open|Released|Received)$/).textContent,
        within(item).queryByRole('button')?.textContent ?? null,
      ]),
  }));

it('lists each swap pair by its input allocation with the ledger evidence of each allocation', async () => {
  const { client } = renderActivity([lockedSwap, inputReturnedSwap, receiptReleasedSwap, recoveredSwap, repeatedSwap]);
  await screen.findByText('5 swaps loaded');
  await screen.findAllByText('dCBTC/cUSDC');

  const terms = '10 dCBTC for at least 20 cUSDC';
  const withdraw = 'Withdraw 10 dCBTC';
  const release = 'Release receipt permission';
  expect(await listShownSwaps()).toEqual([
    {
      terms,
      allocations: [
        ['input-A', 'Locked', withdraw],
        ['output-A', 'Open', release],
      ],
    },
    {
      terms,
      allocations: [
        ['input-B', 'Returned', null],
        ['output-B', 'Open', release],
      ],
    },
    {
      terms,
      allocations: [
        ['input-C', 'Locked', withdraw],
        ['output-C', 'Released', null],
      ],
    },
    {
      terms,
      allocations: [
        ['input-D', 'Returned', null],
        ['output-D', 'Released', null],
      ],
    },
    {
      terms,
      allocations: [
        ['input-E', 'Locked', withdraw],
        ['output-E', 'Open', release],
      ],
    },
  ]);
  expect(screen.getAllByTitle(swapTerms.requestId)).toHaveLength(5);
  expect(client.swaps.listOwnSwapRequests).toHaveBeenCalledOnce();
});

it('shows the settlement of each swap and offers withdrawal only of the open allocations it leaves', async () => {
  renderActivity([
    lockedSwap,
    createSwapRequestForTest('input-B', { settlement: { outcome: 'settling' } }),
    createSwapRequestForTest('input-C', { settlement: { outcome: 'deferred', reason: 'BelowMinOut' } }),
    createSwapRequestForTest('input-H', {
      settlement: { outcome: 'deferred', reason: 'BelowMinOut' },
      outputReleased: true,
    }),
    createSwapRequestForTest('input-D', {
      settlement: { outcome: 'skipped', reason: 'allocation-inactive' },
      inputReturned: true,
    }),
    createSwapRequestForTest('input-E', { settlement: { outcome: 'returning' } }),
    createSwapRequestForTest('input-I', { settlement: { outcome: 'returning' }, inputReturned: true }),
    createSwapRequestForTest('input-F', { settlement: { outcome: 'returned' } }),
    createSwapRequestForTest('input-G', { settlement: settled }),
  ]);
  await screen.findAllByText('dCBTC/cUSDC');

  const withdraw = 'Withdraw 10 dCBTC';
  const release = 'Release receipt permission';
  // The badge, the reason the venue gave, the payout and its receipt after the five terms, then the withdrawals.
  expect(
    await readEachSwap((details) => [
      details.getByText(settlementLabels).textContent,
      ...details.queryAllByText(/^Deferred \(/).map((detail) => detail.textContent),
      ...details
        .getAllByRole('definition')
        .slice(5)
        .map((value) => value.textContent),
      ...details.queryAllByRole('button', { name: /^(Withdraw|Release)/ }).map((button) => button.textContent),
    ]),
  ).toEqual([
    ['Queued', withdraw, release],
    ['Settlement in progress', withdraw, release],
    ['Deferred', 'Deferred (BelowMinOut)', withdraw, release],
    ['Withdrawn', withdraw],
    ['Withdrawn', release],
    ['Return in progress', withdraw, release],
    ['Return in progress', release],
    ['Funds returned'],
    ['Settled', '27.198326 cUSDC', 'receipt-S'],
  ]);
  expect(screen.getAllByText('10 dCBTC')).toHaveLength(9);
});

it.each([
  [
    'before the deadline',
    beforeDeadline,
    'cip103',
    [],
    ['You can withdraw the open allocations after the settlement deadline.'],
  ],
  [
    'without a wallet',
    afterDeadline,
    'none',
    [true, true],
    ['Connect the wallet for your verified party to withdraw.'],
  ],
  ['after the deadline', afterDeadline, 'cip103', [false, false], []],
] as const)('offers withdrawal of the open allocations %s', async (_case, now, wallet, disabled, captions) => {
  renderActivity([lockedSwap], { now, wallet });
  await screen.findByText('1 swap loaded');
  await openSwapDetails();
  expect(
    screen.queryAllByRole<HTMLButtonElement>('button', { name: /^(Withdraw|Release)/ }).map((b) => b.disabled),
  ).toEqual(disabled);
  expect(
    screen
      .queryAllByText(/^(You can withdraw the open allocations|Connect the wallet for your verified party to withdraw)/)
      .map((caption) => caption.textContent),
  ).toEqual(captions);
});

it('offers withdrawal only after the deadline passes, also when the deadline is later than the longest browser timer', async () => {
  const longestTimerMs = 2 ** 31 - 1;
  const deadline = Date.parse(swapTerms.settlementDeadline);
  const now = deadline - longestTimerMs - 1_000;
  const caption = 'You can withdraw the open allocations after the settlement deadline.';
  // A final settlement, so that no check of the list comes before the deadline timer.
  renderActivity([skip(lockedSwap)], { now });
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'], now });
  await act(() => vi.advanceTimersByTimeAsync(0));
  expect(screen.getByText('1 swap loaded')).toBeDefined();
  fireEvent.click(screen.getByRole('button', { name: swapReference }));
  await act(() => vi.advanceTimersByTimeAsync(0));
  expect(screen.getByRole('dialog')).toBeDefined();

  // jsdom schedules one 60 Hz frame when the dialog takes the focus.
  await act(() => vi.advanceTimersByTimeAsync(20));
  await act(() => vi.advanceTimersToNextTimerAsync());
  expect(Date.now()).toBe(now + longestTimerMs);
  await act(() => vi.advanceTimersByTimeAsync(deadline - Date.now()));
  expect(screen.getByText(caption)).toBeDefined();
  expect(screen.queryByRole('button', { name: 'Withdraw 10 dCBTC' })).toBeNull();
  await act(() => vi.advanceTimersByTimeAsync(1));
  expect(screen.queryByText(caption)).toBeNull();
  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Withdraw 10 dCBTC' }).disabled).toBe(false);
});

it.each([
  ['ahead of', afterDeadline, beforeDeadline, false],
  ['behind', beforeDeadline, afterDeadline, true],
] as const)(
  'uses the venue deadline when the browser clock is %s the venue',
  async (_case, now, reportedAtMs, open) => {
    renderActivity([lockedSwap], { now, reportedAtMs });
    await screen.findByText('1 swap loaded');
    await openSwapDetails();
    expect(Boolean(screen.queryByRole('button', { name: 'Withdraw 10 dCBTC' }))).toBe(open);
  },
);

it.each([
  ['the input of a locked swap', skip(lockedSwap), 'Withdraw 10 dCBTC', 'input', ['output-A']],
  [
    'the receipt left after an external withdrawal of the input',
    inputReturnedSwap,
    'Release receipt permission',
    'output',
    [],
  ],
  ['the input left after an external release of the receipt', receiptReleasedSwap, 'Withdraw 10 dCBTC', 'input', []],
] as const)(
  'withdraws %s and waits for confirmation of that allocation',
  async (_case, swap, action, leg, stillOpen) => {
    const { client, cip103Wallet } = renderActivity([swap]);
    const recover = vi
      .spyOn(await import('@canton-dex/client/wallets'), 'approveCip103SwapRecovery')
      .mockResolvedValue(undefined);
    client.swaps.loadSwapRecovery.mockImplementation((_inputAllocation, chosen) =>
      Promise.resolve(createSwapRecoveryForTest(swap, chosen)),
    );
    const check = deferRecoveryCheck(client);
    await openSwapDetails();
    await clickButton(action);

    await screen.findByText(submittedNote);
    const card = within(screen.getByRole('dialog'));
    expect(card.getByRole('heading', { name: /^Swap request / })).toBe(document.activeElement);
    expect(card.getByText(leg === 'input' ? 'Locked' : 'Open')).toBeDefined();
    await act(async () => {
      check.resolve(markWithdrawn(swap, leg));
      await check.promise;
    });
    expect(card.getByText(leg === 'input' ? 'Returned' : 'Released')).toBeDefined();
    expect(card.queryByText(submittedNote)).toBeNull();
    expect(
      card
        .queryAllByRole('button', { name: /^(Withdraw|Release)/ })
        .map((button) => button.closest('li')?.querySelector('code')?.title),
    ).toEqual(stillOpen);
    expect(client.swaps.loadSwapRecovery.mock.calls).toEqual([[swap.inputAllocation, leg]]);
    expect(recover.mock.calls).toEqual([
      [cip103Wallet, createSwapRecoveryForTest(swap, leg), swap, leg, 'Alice', expect.any(Function)],
    ]);
    expect(cip103Wallet.release).toHaveBeenCalledAfter(recover);
    expect(listSearches(client)).toEqual([undefined, searchOf(swap)]);
  },
);

it('withdraws only the pair the trader chose when two pairs share a request ID', async () => {
  const { client } = renderActivity([lockedSwap, repeatedSwap]);
  const recover = vi
    .spyOn(await import('@canton-dex/client/wallets'), 'approveCip103SwapRecovery')
    .mockResolvedValue(undefined);
  client.swaps.loadSwapRecovery.mockImplementation((_inputAllocation, leg) =>
    Promise.resolve(createSwapRecoveryForTest(repeatedSwap, leg)),
  );
  await screen.findByText('2 swaps loaded');
  const repeated = await openSwapDetails(1);
  fireEvent.click(repeated.getByRole('button', { name: 'Withdraw 10 dCBTC' }));

  await screen.findByText(submittedNote);
  expect(client.swaps.loadSwapRecovery.mock.calls).toEqual([['input-E', 'input']]);
  expect(recover.mock.calls.map(([, , swap]) => swap)).toEqual([repeatedSwap]);
});

it('checks a submitted leg again until the list shows the withdrawal of its own pair', async () => {
  const [first, second] = [skip(lockedSwap), skip(repeatedSwap)];
  const { client } = renderActivity([first, second]);
  const recover = vi
    .spyOn(await import('@canton-dex/client/wallets'), 'approveCip103SwapRecovery')
    .mockResolvedValue(undefined);
  client.swaps.loadSwapRecovery.mockResolvedValue(createSwapRecoveryForTest(second, 'input'));
  await screen.findByText('2 swaps loaded');
  const target = await openSwapDetails(1);
  client.swaps.listOwnSwapRequests
    .mockResolvedValueOnce(createPage([first, second]))
    .mockResolvedValueOnce(createPage([markWithdrawn(first, 'input'), second]))
    .mockResolvedValueOnce(createPage([first, markWithdrawn(second, 'input')]));

  const withdraw = target.getByRole<HTMLButtonElement>('button', { name: 'Withdraw 10 dCBTC' });
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'], now: afterDeadline });
  await act(async () => {
    fireEvent.click(withdraw);
    await vi.advanceTimersByTimeAsync(0);
  });
  expect(target.getByText(submittedNote)).toBeDefined();
  await act(() => vi.advanceTimersByTimeAsync(2_000));
  expect(target.getByText('Locked')).toBeDefined();
  expect(withdraw.disabled).toBe(true);
  await act(() => vi.advanceTimersByTimeAsync(4_000));
  expect(target.getByText('Returned')).toBeDefined();

  // The rows keep the withdrawal once its details close.
  closeRequestDetails();
  const [firstRow, secondRow] = screen.getAllByRole('row').slice(1);
  expect(within(firstRow ?? document.body).getByText('Input locked')).toBeDefined();
  expect(within(secondRow ?? document.body).getByText('Input returned')).toBeDefined();
  expect(listSearches(client)).toEqual([undefined, ...Array<string>(3).fill(searchOf(second))]);
  expect(recover).toHaveBeenCalledOnce();
});

it.each([
  ['a return', { settlement: { outcome: 'returned' } }, 'Funds returned', []],
  ['the payout of a settlement', { settlement: settled }, 'Paid 27.198326 cUSDC', []],
  ['the withdrawal of the input', { inputReturned: true }, 'Withdrawn', ['Release receipt permission']],
] as const)('keeps %s when a later list read lags the ledger', async (_case, evidence, shown, actions) => {
  const { client } = renderActivity([skip(lockedSwap)]);
  await screen.findByText('1 swap loaded');
  const lagging = Promise.withResolvers<OwnSwapRequestPage>();
  client.swaps.listOwnSwapRequests
    .mockResolvedValueOnce(createPage([{ ...skip(lockedSwap), ...evidence }]))
    .mockReturnValueOnce(lagging.promise);
  await clickButton('Refresh');
  await screen.findByText(shown);
  await clickButton('Refresh');

  await act(async () => {
    // Each answer of the venue is a new row, here without the evidence of the earlier read.
    lagging.resolve(createPage([skip(lockedSwap)]));
    await lagging.promise;
  });
  expect(screen.getByText(shown)).toBeDefined();
  await openSwapDetails();
  expect(screen.queryAllByRole('button', { name: /^(Withdraw|Release)/ }).map((button) => button.textContent)).toEqual(
    actions,
  );
  expect(client.swaps.listOwnSwapRequests).toHaveBeenCalledTimes(3);
});

it.each(['pending', 'hanging'] as const)('allows retry after the status deadline when a check is %s', async (check) => {
  const { client } = renderActivity([skip(lockedSwap)]);
  const recover = vi
    .spyOn(await import('@canton-dex/client/wallets'), 'approveCip103SwapRecovery')
    .mockResolvedValue(undefined);
  client.swaps.loadSwapRecovery.mockResolvedValue(createSwapRecoveryForTest(lockedSwap, 'input'));
  if (check === 'hanging') deferRecoveryCheck(client);
  const withdraw = (await openSwapDetails()).getByRole<HTMLButtonElement>('button', { name: 'Withdraw 10 dCBTC' });
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'], now: afterDeadline });

  await act(async () => {
    fireEvent.click(withdraw);
    await vi.advanceTimersByTimeAsync(0);
  });
  expect(withdraw.disabled).toBe(true);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(30_000);
  });
  expect(withdraw.disabled).toBe(false);
  if (check === 'hanging') expect(client.swaps.listOwnSwapRequests.mock.calls[1]?.[0]?.signal?.aborted).toBe(true);
  expect(screen.getByText(/Canton has not confirmed this withdrawal/)).toBeDefined();
  expect(recover).toHaveBeenCalledOnce();

  await act(async () => {
    fireEvent.click(withdraw);
    await vi.advanceTimersByTimeAsync(0);
  });
  expect(recover.mock.calls.map(([, , row, leg]) => [row.inputAllocation, leg])).toEqual([
    [lockedSwap.inputAllocation, 'input'],
    [lockedSwap.inputAllocation, 'input'],
  ]);
});

it.each([
  ['refuses the session', new DexClientError('authentication', 'No access token is available')],
  ['refuses access', new DexClientError('http', 'Forbidden', { status: 403 })],
])('stops checking a submitted leg and shows why when the venue %s', async (_case, refusal) => {
  const { client } = renderActivity([skip(lockedSwap)]);
  vi.spyOn(await import('@canton-dex/client/wallets'), 'approveCip103SwapRecovery').mockResolvedValue(undefined);
  client.swaps.loadSwapRecovery.mockResolvedValue(createSwapRecoveryForTest(lockedSwap, 'input'));
  const withdraw = (await openSwapDetails()).getByRole<HTMLButtonElement>('button', { name: 'Withdraw 10 dCBTC' });
  client.swaps.listOwnSwapRequests.mockRejectedValueOnce(refusal);
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'], now: afterDeadline });

  await act(async () => {
    fireEvent.click(withdraw);
    await vi.advanceTimersByTimeAsync(10_000);
  });
  expect(screen.getByText(refusal.message)).toBeDefined();
  expect(screen.getByText(/Canton has not confirmed this withdrawal/)).toBeDefined();
  expect(withdraw.disabled).toBe(false);
  expect(client.swaps.listOwnSwapRequests).toHaveBeenCalledTimes(2);
});

it('withdraws as the party of the listed swap without onboarding or a pool in the catalogue', async () => {
  const { client, cip103Wallet } = renderActivity([lockedSwap], { pools: [] });
  const recover = vi
    .spyOn(await import('@canton-dex/client/wallets'), 'approveCip103SwapRecovery')
    .mockResolvedValue(undefined);
  client.swaps.loadSwapRecovery.mockResolvedValue(createSwapRecoveryForTest(lockedSwap, 'input'));
  await openSwapDetails();
  await clickButton('Withdraw 10 base');

  await screen.findByText(submittedNote);
  expect(recover.mock.calls).toEqual([
    [cip103Wallet, createSwapRecoveryForTest(lockedSwap, 'input'), lockedSwap, 'input', 'Alice', expect.any(Function)],
  ]);
  expect(client.onboarding.loadOwnOnboarding).not.toHaveBeenCalled();
});

it('keeps an allocation open and the list as it was when the wallet does not withdraw it', async () => {
  const { client, cip103Wallet } = renderActivity([lockedSwap]);
  vi.spyOn(await import('@canton-dex/client/wallets'), 'approveCip103SwapRecovery').mockRejectedValue(
    createUserRejection(),
  );
  client.swaps.loadSwapRecovery.mockImplementation((_inputAllocation, leg) =>
    Promise.resolve(createSwapRecoveryForTest(lockedSwap, leg)),
  );
  await openSwapDetails();
  await clickButton('Withdraw 10 dCBTC');

  await screen.findByText('You rejected the request in your wallet.');
  expect(screen.queryByText(submittedNote)).toBeNull();
  expect(screen.getByText('Locked')).toBeDefined();
  expect(cip103Wallet.release).toHaveBeenCalledOnce();
  expect(client.swaps.listOwnSwapRequests).toHaveBeenCalledOnce();
});

it('keeps a withdrawal rejected by a late wallet event out of the pending state', async () => {
  const { client } = renderActivity([lockedSwap]);
  const recover = vi
    .spyOn(await import('@canton-dex/client/wallets'), 'approveCip103SwapRecovery')
    .mockResolvedValue(undefined);
  client.swaps.loadSwapRecovery.mockResolvedValue(createSwapRecoveryForTest(lockedSwap, 'input'));
  const check = deferRecoveryCheck(client);
  await openSwapDetails();
  await clickButton('Withdraw 10 dCBTC');
  await screen.findByText(submittedNote);
  const onLateFailure = recover.mock.calls[0]?.[5];
  expect(onLateFailure).toBeTypeOf('function');
  await act(async () => {
    onLateFailure?.(createUserRejection());
    check.resolve(lockedSwap);
    await check.promise;
  });
  expect(screen.getByText('You rejected the request in your wallet.')).toBeDefined();
  expect(screen.queryByText(submittedNote)).toBeNull();
  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Withdraw 10 dCBTC' }).disabled).toBe(false);
});

it('pages through and searches swap activity', async () => {
  const { client } = renderActivity([], {
    listPages: (list) =>
      list
        .mockResolvedValueOnce(createPage([lockedSwap], lockedSwap.inputAllocation))
        .mockResolvedValueOnce(createPage([repeatedSwap])),
  });
  await clickButton('Load more');
  await screen.findByText('2 swaps loaded');
  const searchbox = screen.getByRole<HTMLInputElement>('searchbox', { name: 'Search swaps' });
  expect(searchbox.placeholder).toBe('Search by request or pool ID');
  fireEvent.change(searchbox, { target: { value: ' input-Z ' } });
  fireEvent.submit(screen.getByRole('search', { name: 'Swap activity' }));

  await screen.findByText('No matching swaps.');
  expect(client.swaps.listOwnSwapRequests.mock.calls.map(([query]) => [query?.cursor, query?.search])).toEqual([
    [undefined, undefined],
    ['input-A', undefined],
    [undefined, 'input-Z'],
  ]);
});

it('reads the loaded swaps again while they settle, keeping their pages and search, until each is final', async () => {
  const settling = createSwapRequestForTest('input-B', { settlement: { outcome: 'settling' } });
  const pageOf = (first: SwapRequest, second: SwapRequest) => (list: ClientForTest['swaps']['listOwnSwapRequests']) =>
    list.mockResolvedValueOnce(createPage([first], first.inputAllocation)).mockResolvedValueOnce(createPage([second]));
  const { client } = renderActivity([], {
    listPages: (list) => {
      list.mockResolvedValueOnce(createPage([recoveredSwap]));
      pageOf(settling, lockedSwap)(list);
      pageOf(settling, lockedSwap)(list);
      pageOf({ ...settling, settlement: settled }, lockedSwap)(list);
      pageOf({ ...settling, settlement: settled }, { ...lockedSwap, settlement: { outcome: 'returned' } })(list);
    },
  });
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'], now: afterDeadline });
  await act(() => vi.advanceTimersByTimeAsync(0));
  // A withdrawn swap is final, so the list is read again only after the search and the next page.
  await act(() => vi.advanceTimersByTimeAsync(60_000));
  fireEvent.change(screen.getByRole('searchbox', { name: 'Search swaps' }), { target: { value: 'input' } });
  fireEvent.submit(screen.getByRole('search', { name: 'Swap activity' }));
  await act(() => vi.advanceTimersByTimeAsync(0));
  fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
  await act(() => vi.advanceTimersByTimeAsync(0));
  const readCount = () => client.swaps.listOwnSwapRequests.mock.calls.length;
  expect(readCount()).toBe(3);

  // The first check comes after 2 s. An unchanged list doubles the wait, a change starts it again from 2 s.
  await act(() => vi.advanceTimersByTimeAsync(2_000));
  expect(readCount()).toBe(5);
  await act(() => vi.advanceTimersByTimeAsync(3_999));
  expect(readCount()).toBe(5);
  await act(() => vi.advanceTimersByTimeAsync(1));
  expect(readCount()).toBe(7);
  expect(screen.getByText('Settled')).toBeDefined();
  await act(() => vi.advanceTimersByTimeAsync(2_000));
  expect(screen.getByText('Funds returned')).toBeDefined();
  await act(() => vi.advanceTimersByTimeAsync(60_000));
  expect(screen.getByText('2 swaps loaded')).toBeDefined();
  expect(client.swaps.listOwnSwapRequests.mock.calls.map(([query]) => [query?.cursor, query?.search])).toEqual([
    [undefined, undefined],
    ...Array<unknown>(4)
      .fill([
        [undefined, 'input'],
        ['input-B', 'input'],
      ])
      .flat(),
  ]);
});

it('reads the swaps again through the last loaded one when new swaps come first', async () => {
  const settling = createSwapRequestForTest('input-B', { settlement: { outcome: 'settling' } });
  const newer = createSwapRequestForTest('input-N');
  const { client } = renderActivity([], {
    listPages: (list) => {
      list.mockResolvedValueOnce(createPage([settling, lockedSwap]));
      list.mockResolvedValueOnce(createPage([newer, settling], settling.inputAllocation));
      list.mockResolvedValueOnce(createPage([lockedSwap]));
    },
  });
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'], now: afterDeadline });
  await act(() => vi.advanceTimersByTimeAsync(0));
  expect(screen.getByText('2 swaps loaded')).toBeDefined();

  await act(() => vi.advanceTimersByTimeAsync(2_000));
  expect(screen.getByText('3 swaps loaded')).toBeDefined();
  expect(
    screen
      .getAllByRole('row')
      .slice(1)
      .map((row) => row.getAttribute('data-row-key')),
  ).toEqual(['input-N', 'input-B', 'input-A']);
  expect(client.swaps.listOwnSwapRequests.mock.calls.map(([query]) => query?.cursor)).toEqual([
    undefined,
    undefined,
    'input-B',
  ]);
});

it('clears a failed read of the next page once the loaded swaps are read again', async () => {
  const settling = createSwapRequestForTest('input-B', { settlement: { outcome: 'settling' } });
  const { client } = renderActivity([], {
    listPages: (list) => {
      list.mockResolvedValueOnce(createPage([settling], settling.inputAllocation));
      list.mockRejectedValueOnce(new DexClientError('network', 'The request did not complete'));
      list.mockResolvedValueOnce(createPage([settling], settling.inputAllocation));
    },
  });
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'], now: afterDeadline });
  await act(() => vi.advanceTimersByTimeAsync(0));
  fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
  await act(() => vi.advanceTimersByTimeAsync(0));
  expect(screen.getByText('Could not load swap activity')).toBeDefined();

  await act(() => vi.advanceTimersByTimeAsync(2_000));
  expect(client.swaps.listOwnSwapRequests).toHaveBeenCalledTimes(3);
  expect(screen.queryByText('Could not load swap activity')).toBeNull();
  expect(screen.getByRole('button', { name: 'Load more' })).toBeDefined();
});

it('pauses the reads of settling swaps while the tab is hidden', async () => {
  const settling = createSwapRequestForTest('input-B', { settlement: { outcome: 'settling' } });
  const { client } = renderActivity([settling]);
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'], now: afterDeadline });
  await act(() => vi.advanceTimersByTimeAsync(0));
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
  await act(() => vi.advanceTimersByTimeAsync(60_000));
  expect(client.swaps.listOwnSwapRequests).toHaveBeenCalledOnce();

  client.swaps.listOwnSwapRequests.mockResolvedValueOnce(createPage([{ ...settling, settlement: settled }]));
  hidden.mockReturnValue(false);
  await act(async () => {
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(0);
  });
  expect(screen.getByText('Settled')).toBeDefined();
  expect(client.swaps.listOwnSwapRequests).toHaveBeenCalledTimes(2);
});

it('keeps the loaded swaps and checks them again when the access token could not be refreshed', async () => {
  const settling = createSwapRequestForTest('input-B', { settlement: { outcome: 'settling' } });
  const { client } = renderActivity([settling]);
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'], now: afterDeadline });
  await act(() => vi.advanceTimersByTimeAsync(0));
  client.swaps.listOwnSwapRequests
    .mockRejectedValueOnce(new DexClientError('network', 'Could not refresh the access token'))
    .mockResolvedValueOnce(createPage([{ ...settling, settlement: settled }]));

  await act(() => vi.advanceTimersByTimeAsync(2_000));
  expect(client.swaps.listOwnSwapRequests).toHaveBeenCalledTimes(2);
  expect(screen.getByText('1 swap loaded')).toBeDefined();
  await act(() => vi.advanceTimersByTimeAsync(4_000));
  expect(screen.getByText('Settled')).toBeDefined();
});

it('asks for a verified party and refreshes the list after verification', async () => {
  const prerequisite = Promise.withResolvers<OwnSwapRequestPage>();
  renderActivity([], {
    listPages: (list) => list.mockReturnValueOnce(prerequisite.promise).mockResolvedValue(createPage([lockedSwap])),
  });
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'], now: afterDeadline });
  await act(async () => {
    const problem = { code: 'PARTY_REQUIRED' } as const;
    prerequisite.reject(new DexClientError('http', 'Verify your party to see your swaps', { status: 409, problem }));
    await prerequisite.promise.catch(() => undefined);
  });
  expect(screen.getByText(/Verify your party to see your swaps/)).toBeDefined();
  expect(screen.queryByText('Could not load swap activity')).toBeNull();
  await act(() => vi.advanceTimersToNextTimerAsync());
  expect(screen.getByText('1 swap loaded')).toBeDefined();
});

it('lists the swap requests of delegated pools for the operator, one row per pair', async () => {
  const client = createClientForTest();
  client.swaps.listSwapRequests
    .mockResolvedValueOnce({ items: [lockedSwap, repeatedSwap], nextCursor: 'input-E', pools: [swapPool] })
    .mockResolvedValueOnce({ items: [inputReturnedSwap, settledSwap], nextCursor: null, pools: [swapPool] });
  render(<OperatorSwapRequests client={client} />);
  await screen.findByText('2 requests loaded');
  await clickButton('Load more');
  await screen.findByText('4 requests loaded');

  const createdAt = new Date(lockedSwap.createdAt);
  const created =
    createdAt.toLocaleDateString(undefined, { dateStyle: 'medium' }) +
    createdAt.toLocaleTimeString(undefined, { timeStyle: 'short' });
  expect(
    screen
      .getAllByRole('row')
      .slice(1)
      .map((row) =>
        within(row)
          .getAllByRole('cell')
          .map((cell) => cell.textContent),
      ),
  ).toEqual(
    [
      ['10 dCBTCMin. 20 cUSDC', 'QueuedInput locked'],
      ['10 dCBTCMin. 20 cUSDC', 'QueuedInput locked'],
      ['10 dCBTCMin. 20 cUSDC', 'WithdrawnInput returned'],
      ['10 cUSDCMin. 20 dCBTC', 'SettledPaid 27.198326 dCBTC'],
    ].map(([terms, settlement]) => ['6f39…0d3eAlice', 'dCBTC/cUSDC', terms, settlement, created, '']),
  );
  expect(client.swaps.listSwapRequests.mock.calls.map(([query]) => query?.cursor)).toEqual([undefined, 'input-E']);

  fireEvent.click(screen.getByText('Paid 27.198326 dCBTC'));
  const dialog = within(screen.getByRole('dialog', { name: 'Swap request 6f39…0d3e' }));
  expect(dialog.getAllByRole('definition').map(({ textContent }) => textContent)).toEqual([
    '10 cUSDC for at least 20 dCBTC',
    new Date(swapTerms.settlementDeadline).toLocaleString(),
    swapTerms.requestId,
    'Alice',
    'dCBTC/cUSDC',
    'pool',
    'Input paidinput-S',
    'Receipt receivedoutput-S',
    'receipt-S',
  ]);
  expect(dialog.getByText('Paid 27.198326 dCBTC')).toBeDefined();
  expect(client.swaps.listSwapRequests).toHaveBeenCalledTimes(2);
});

const venueNote = /The venue received your signed withdrawal\./;
const unknownNote = /Your signed withdrawal may have reached Canton\./;

/**
 * Shows Alice's activity of `swap` with a Snap, after Alice lost the pool access. The venue prepares each withdrawal
 * for the listed swap and reports it pending after submission.
 */
async function renderSnapActivity(swap: SwapRequest) {
  const rendered = renderActivity([swap], { wallet: 'snap' });
  const { client, snapWallet } = rendered;
  client.swaps.prepareSwapRecovery.mockImplementation((_inputAllocation, leg) =>
    createSwapRecoveryPreparationForTest(swap, leg),
  );
  snapWallet.signSwapRecovery.mockResolvedValue({ signature: 'signature', fingerprint: signer.fingerprint });
  client.swaps.submitSwapRecovery.mockImplementation(({ commandId }) =>
    Promise.resolve({ requestId: commandId, outcome: 'pending' }),
  );
  await screen.findByText('1 swap loaded');
  await openSwapDetails();
  return rendered;
}

it('withdraws with the chosen Snap key and applies confirmation directly from submission', async () => {
  const { client, snapWallet } = await renderSnapActivity(lockedSwap);
  client.swaps.submitSwapRecovery.mockImplementationOnce(({ commandId }) =>
    Promise.resolve({ requestId: commandId, outcome: 'confirmed' }),
  );
  const keyIndex = screen.getByRole('spinbutton', { name: 'Wallet key index' });
  const withdraw = screen.getByRole<HTMLButtonElement>('button', { name: 'Withdraw 10 dCBTC' });
  fireEvent.change(keyIndex, { target: { value: '' } });
  expect(withdraw.disabled).toBe(true);
  fireEvent.change(keyIndex, { target: { value: '2' } });
  fireEvent.click(withdraw);

  await screen.findByText('Returned');
  closeRequestDetails();
  expect(await listShownSwaps()).toEqual([
    {
      terms: '10 dCBTC for at least 20 cUSDC',
      allocations: [
        ['input-A', 'Returned', null],
        ['output-A', 'Open', 'Release receipt permission'],
      ],
    },
  ]);
  const preparation = await createSwapRecoveryPreparationForTest(lockedSwap, 'input');
  expect(client.swaps.prepareSwapRecovery.mock.calls).toEqual([[lockedSwap.inputAllocation, 'input']]);
  expect(snapWallet.signSwapRecovery.mock.calls).toEqual([[preparation, lockedSwap, 'input', 'Alice', 2]]);
  expect(client.swaps.submitSwapRecovery.mock.calls).toEqual([[preparation, { signature: 'signature' }]]);
  expect(client.onboarding.loadOwnOnboarding).not.toHaveBeenCalled();
  expect(client.swaps.loadSwapRecovery).not.toHaveBeenCalled();
  expect(client.swaps.listOwnSwapRequests).toHaveBeenCalledOnce();
});

it('stops a Snap withdrawal signed with another key before sending it to the venue', async () => {
  const { client, snapWallet } = await renderSnapActivity(lockedSwap);
  snapWallet.signSwapRecovery.mockResolvedValueOnce({ signature: 'signature', fingerprint: '1220other' });
  fireEvent.change(screen.getByRole('spinbutton', { name: 'Wallet key index' }), { target: { value: '1' } });
  fireEvent.click(screen.getByRole('button', { name: 'Withdraw 10 dCBTC' }));

  await screen.findByText('The Snap key at index 1 does not match your registered party.');
  expect(client.swaps.submitSwapRecovery).not.toHaveBeenCalled();
  expect(screen.getByRole('button', { name: 'Withdraw 10 dCBTC' })).toBeDefined();
});

it.each([
  ['the trader rejects the Snap signature', 'sign', 'You rejected the request in MetaMask.'],
  ['the venue does not prepare the withdrawal', 'prepare', 'The allocation is no longer open.'],
  ['the venue rejects the signature before Canton', 'submit', 'The signature does not match your party key.'],
] as const)('lets the trader withdraw again at once when %s', async (_case, step, message) => {
  const { client, snapWallet } = await renderSnapActivity(lockedSwap);
  if (step === 'sign') snapWallet.signSwapRecovery.mockRejectedValueOnce(new WalletError('rejected', message));
  if (step === 'prepare')
    client.swaps.prepareSwapRecovery.mockRejectedValueOnce(new DexClientError('http', message, { status: 409 }));
  if (step === 'submit')
    client.swaps.submitSwapRecovery.mockRejectedValueOnce(
      new DexClientError('http', message, { status: 400, problem: { code: 'INVALID_PREPARATION_SIGNATURE' } }),
    );
  await clickButton('Withdraw 10 dCBTC');

  await screen.findByText(message);
  expect(screen.queryByText(unknownNote)).toBeNull();
  await clickButton('Withdraw 10 dCBTC');
  await screen.findByText(venueNote);
  expect(client.swaps.prepareSwapRecovery).toHaveBeenCalledTimes(2);
});

it.each([
  ['a lost answer', new DexClientError('network', 'The venue is unreachable.')],
  ['a request timeout', new DexClientError('http', 'Request Timeout', { status: 408 })],
])('checks the same allocation after %s to a sent withdrawal', async (_case, failure) => {
  const { client, snapWallet } = await renderSnapActivity(lockedSwap);
  const check = deferRecoveryCheck(client);
  client.swaps.submitSwapRecovery.mockRejectedValueOnce(failure);
  const withdraw = screen.getByRole<HTMLButtonElement>('button', { name: 'Withdraw 10 dCBTC' });
  fireEvent.click(withdraw);

  await screen.findByText(unknownNote);
  expect(screen.getByText(failure.message)).toBeDefined();
  expect(withdraw.disabled).toBe(true);
  await act(async () => {
    check.resolve(markWithdrawn(lockedSwap, 'input'));
    await check.promise;
  });
  expect(screen.getByText('Returned')).toBeDefined();
  expect(snapWallet.signSwapRecovery).toHaveBeenCalledOnce();
  expect(client.swaps.submitSwapRecovery).toHaveBeenCalledOnce();
  expect(listSearches(client)).toEqual([undefined, searchOf(lockedSwap)]);
});
