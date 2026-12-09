import { DexClientError, type PoolSummary, type SwapRequest, type SwapRequestPage } from '@canton-dex/client';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { WalletConnectionProvider } from '../../app/walletConnection';
import { createClientForTest, createPoolForTest } from '../../test/client';
import { WalletError } from '@canton-dex/client/wallets';
import { clickButton, signer } from '../../test/onboarding';
import {
  createSnapSwapRecoveryPreparationForTest,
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
const submittedNote = 'Your wallet submitted the withdrawal. This list shows the change when Canton records it.';

afterEach(() => {
  vi.useRealTimers();
});

const createPage = (items: SwapRequest[], nextCursor: string | null = null): SwapRequestPage => ({ items, nextCursor });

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
    wallet = 'cip103',
    listPages,
    pools = [{ ...swapPool, hasPoolAccess: false }],
  }: {
    now?: number;
    wallet?: 'cip103' | 'snap' | 'none';
    listPages?: (list: ClientForTest['swaps']['listOwnSwapRequests']) => void;
    pools?: PoolSummary[];
  } = {},
) {
  vi.useFakeTimers({ toFake: ['Date'], now });
  const client = createClientForTest();
  client.pools.listPools.mockResolvedValue(pools);
  client.swaps.listOwnSwapRequests.mockResolvedValue(createPage(items));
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

/** Each shown swap as its heading and, per allocation, its ID, its state and its action if any. */
function listShownSwaps() {
  return screen.getAllByRole('group').map((group) => ({
    heading: within(group).getByRole('heading').textContent,
    allocations: within(group)
      .getAllByRole('listitem')
      .map((item) => [
        item.querySelector('code')?.title,
        within(item).getByText(/^(Locked|Returned|Open|Released)$/).textContent,
        within(item).queryByRole('button')?.textContent ?? null,
      ]),
  }));
}

it('lists each swap pair by its input allocation with the ledger evidence of each allocation', async () => {
  const { client } = renderActivity([lockedSwap, inputReturnedSwap, receiptReleasedSwap, recoveredSwap, repeatedSwap]);
  expect(screen.getByRole('heading', { level: 1, name: 'Swap activity' })).toBe(document.activeElement);
  await screen.findByText('5 swaps loaded');
  await screen.findAllByText(/^dCBTC\/cUSDC · Created/);

  const heading = '10 dCBTC for at least 20 cUSDC';
  const withdraw = 'Withdraw 10 dCBTC';
  const release = 'Release receipt permission';
  expect(listShownSwaps()).toEqual([
    {
      heading,
      allocations: [
        ['input-A', 'Locked', withdraw],
        ['output-A', 'Open', release],
      ],
    },
    {
      heading,
      allocations: [
        ['input-B', 'Returned', null],
        ['output-B', 'Open', release],
      ],
    },
    {
      heading,
      allocations: [
        ['input-C', 'Locked', withdraw],
        ['output-C', 'Released', null],
      ],
    },
    {
      heading,
      allocations: [
        ['input-D', 'Returned', null],
        ['output-D', 'Released', null],
      ],
    },
    {
      heading,
      allocations: [
        ['input-E', 'Locked', withdraw],
        ['output-E', 'Open', release],
      ],
    },
  ]);
  expect(screen.getAllByTitle(swapTerms.requestId)).toHaveLength(5);
  expect(client.swaps.listOwnSwapRequests).toHaveBeenCalledOnce();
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
  renderActivity([lockedSwap], { now });
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'], now });
  await act(() => vi.advanceTimersByTimeAsync(0));
  expect(screen.getByText('1 swap loaded')).toBeDefined();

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
  ['the input of a locked swap', lockedSwap, 'Withdraw 10 dCBTC', 'input', { inputReturned: true }, ['output-A']],
  [
    'the receipt left after an external withdrawal of the input',
    inputReturnedSwap,
    'Release receipt permission',
    'output',
    { outputReleased: true },
    [],
  ],
  [
    'the input left after an external release of the receipt',
    receiptReleasedSwap,
    'Withdraw 10 dCBTC',
    'input',
    { inputReturned: true },
    [],
  ],
] as const)(
  'withdraws %s and shows the change only from the refreshed list',
  async (_case, swap, action, leg, evidence, stillOpen) => {
    const { client, cip103Wallet } = renderActivity([swap]);
    const recover = vi
      .spyOn(await import('@canton-dex/client/wallets'), 'approveCip103SwapRecovery')
      .mockResolvedValue(undefined);
    client.swaps.loadSwapRecovery.mockImplementation((_inputAllocation, chosen) =>
      Promise.resolve(createSwapRecoveryForTest(swap, chosen)),
    );
    const refreshed = Promise.withResolvers<SwapRequestPage>();
    client.swaps.listOwnSwapRequests.mockReturnValueOnce(refreshed.promise);
    await clickButton(action);

    await screen.findByText(submittedNote);
    const card = within(screen.getByRole('group'));
    expect(card.getByRole('heading')).toBe(document.activeElement);
    expect(card.getByText(leg === 'input' ? 'Locked' : 'Open')).toBeDefined();
    await act(async () => {
      refreshed.resolve(createPage([{ ...swap, ...evidence }]));
      await refreshed.promise;
    });
    expect(card.getByText(leg === 'input' ? 'Returned' : 'Released')).toBeDefined();
    expect(card.queryByText(submittedNote)).toBeNull();
    expect(
      card
        .queryAllByRole('button', { name: /^(Withdraw|Release)/ })
        .map((button) => button.closest('li')?.querySelector('code')?.title),
    ).toEqual(stillOpen);
    expect(client.swaps.loadSwapRecovery.mock.calls).toEqual([[swap.inputAllocation, leg]]);
    expect(recover.mock.calls).toEqual([[cip103Wallet, createSwapRecoveryForTest(swap, leg), swap, leg, 'Alice']]);
    expect(cip103Wallet.release).toHaveBeenCalledAfter(recover);
    expect(client.swaps.listOwnSwapRequests).toHaveBeenCalledTimes(2);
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
  const [, repeated] = screen.getAllByRole('group');
  fireEvent.click(within(repeated ?? document.body).getByRole('button', { name: 'Withdraw 10 dCBTC' }));

  await screen.findByText(submittedNote);
  expect(client.swaps.loadSwapRecovery.mock.calls).toEqual([['input-E', 'input']]);
  expect(recover.mock.calls.map(([, , swap]) => swap)).toEqual([repeatedSwap]);
});

it('checks the submitted leg again when the first refresh still shows it locked', async () => {
  const { client } = renderActivity([lockedSwap, repeatedSwap]);
  const recover = vi
    .spyOn(await import('@canton-dex/client/wallets'), 'approveCip103SwapRecovery')
    .mockResolvedValue(undefined);
  client.swaps.loadSwapRecovery.mockResolvedValue(createSwapRecoveryForTest(repeatedSwap, 'input'));
  await screen.findByText('2 swaps loaded');
  const [firstRow, secondRow] = screen.getAllByRole('group');
  const target = within(secondRow ?? document.body);
  client.swaps.listOwnSwapRequests
    .mockResolvedValueOnce(createPage([repeatedSwap]))
    .mockResolvedValueOnce(createPage([{ ...repeatedSwap, inputReturned: true }]));

  const withdraw = target.getByRole<HTMLButtonElement>('button', { name: 'Withdraw 10 dCBTC' });
  fireEvent.click(withdraw);
  await target.findByText(submittedNote);
  expect(target.getByText('Locked')).toBeDefined();
  expect(withdraw.disabled).toBe(true);
  await target.findByText('Returned', {}, { timeout: 5_000 });

  expect(within(firstRow ?? document.body).getByText('Locked')).toBeDefined();
  expect(client.swaps.listOwnSwapRequests.mock.calls.slice(1).map(([query]) => query?.cursor)).toEqual([
    lockedSwap.inputAllocation,
    lockedSwap.inputAllocation,
  ]);
  expect(recover).toHaveBeenCalledOnce();
});

it('allows a manual retry when the submitted withdrawal is still unconfirmed after the checks', async () => {
  const { client } = renderActivity([lockedSwap]);
  const recover = vi
    .spyOn(await import('@canton-dex/client/wallets'), 'approveCip103SwapRecovery')
    .mockResolvedValue(undefined);
  client.swaps.loadSwapRecovery.mockResolvedValue(createSwapRecoveryForTest(lockedSwap, 'input'));
  const withdraw = await screen.findByRole<HTMLButtonElement>('button', { name: 'Withdraw 10 dCBTC' });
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

it('withdraws as the party of the listed swap without onboarding or a pool in the catalogue', async () => {
  const { client, cip103Wallet } = renderActivity([lockedSwap], { pools: [] });
  const recover = vi
    .spyOn(await import('@canton-dex/client/wallets'), 'approveCip103SwapRecovery')
    .mockResolvedValue(undefined);
  client.swaps.loadSwapRecovery.mockResolvedValue(createSwapRecoveryForTest(lockedSwap, 'input'));
  await clickButton('Withdraw 10 base');

  await screen.findByText(submittedNote);
  expect(recover.mock.calls).toEqual([
    [cip103Wallet, createSwapRecoveryForTest(lockedSwap, 'input'), lockedSwap, 'input', 'Alice'],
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
  await clickButton('Withdraw 10 dCBTC');

  await screen.findByText('You rejected the request in your wallet.');
  expect(screen.queryByText(submittedNote)).toBeNull();
  expect(screen.getByText('Locked')).toBeDefined();
  expect(cip103Wallet.release).toHaveBeenCalledOnce();
  expect(client.swaps.listOwnSwapRequests).toHaveBeenCalledOnce();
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

it('says when swap activity needs a verified party', async () => {
  renderActivity([], {
    listPages: (list) =>
      list.mockRejectedValue(
        new DexClientError('http', 'Verify your party to see your swaps', {
          status: 409,
          problem: { code: 'PARTY_REQUIRED' },
        }),
      ),
  });
  await screen.findByText('Verify your party to see your swaps');
  expect(screen.getByText('Could not load swap activity')).toBeDefined();
});

it('lists the swap requests of delegated pools for the operator, one row per pair', async () => {
  const client = createClientForTest();
  client.swaps.listSwapRequests
    .mockResolvedValueOnce({ items: [lockedSwap, repeatedSwap], nextCursor: 'input-E', pools: [swapPool] })
    .mockResolvedValueOnce({ items: [inputReturnedSwap], nextCursor: null, pools: [swapPool] });
  render(<OperatorSwapRequests client={client} />);
  await screen.findByText('2 requests loaded');
  await clickButton('Load more');
  await screen.findByText('3 requests loaded');

  const deadline = new Date(swapTerms.settlementDeadline).toLocaleString();
  const created = new Date(lockedSwap.createdAt).toLocaleString();
  const reference = '6f39b35d-2…350d3e';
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
      ['Input locked', 'Receipt open'],
      ['Input locked', 'Receipt open'],
      ['Input returned', 'Receipt open'],
    ].map((badges) => [
      `${reference}Alice`,
      'dCBTC/cUSDC',
      '10 dCBTC for at least 20 cUSDC',
      deadline,
      badges.join(''),
      created,
    ]),
  );
  expect(client.swaps.listSwapRequests.mock.calls.map(([query]) => query?.cursor)).toEqual([undefined, 'input-E']);
});

it('waits for the refreshed list before showing an allocation as returned', async () => {
  const { client } = renderActivity([lockedSwap]);
  vi.spyOn(await import('@canton-dex/client/wallets'), 'approveCip103SwapRecovery').mockResolvedValue(undefined);
  client.swaps.loadSwapRecovery.mockImplementation((_inputAllocation, leg) =>
    Promise.resolve(createSwapRecoveryForTest(lockedSwap, leg)),
  );
  client.swaps.listOwnSwapRequests.mockResolvedValue(createPage([lockedSwap]));
  await clickButton('Withdraw 10 dCBTC');

  await waitFor(() => {
    expect(client.swaps.listOwnSwapRequests).toHaveBeenCalledTimes(2);
  });
  expect(screen.getByText(submittedNote)).toBeDefined();
  expect(screen.getByText('Locked')).toBeDefined();
  expect(screen.getByRole('button', { name: 'Withdraw 10 dCBTC' })).toBeDefined();
});

const venueNote = 'The venue received your signed withdrawal. This list shows the change when Canton records it.';
const unknownNote =
  'Your signed withdrawal may have reached Canton. This list shows the change when Canton records it.';

/**
 * Shows Alice's activity of `swap` with a Snap, after Alice lost the pool access. The venue prepares each withdrawal
 * for the listed swap and reports it pending after submission.
 */
async function renderSnapActivity(swap: SwapRequest) {
  const rendered = renderActivity([swap], { wallet: 'snap' });
  const { client, snapWallet } = rendered;
  client.swaps.prepareSnapSwapRecovery.mockImplementation((_inputAllocation, leg) =>
    createSnapSwapRecoveryPreparationForTest(swap, leg),
  );
  snapWallet.signSwapRecovery.mockResolvedValue({ signature: 'signature', fingerprint: signer.fingerprint });
  client.swaps.submitSnapSwapRecovery.mockImplementation(({ commandId }) =>
    Promise.resolve({ requestId: commandId, outcome: 'pending' }),
  );
  await screen.findByText('1 swap loaded');
  const refreshed = Promise.withResolvers<SwapRequestPage>();
  client.swaps.listOwnSwapRequests.mockReturnValueOnce(refreshed.promise);
  return { ...rendered, refreshed };
}

it('withdraws one allocation with the chosen Snap key as the party of the listed swap', async () => {
  const { client, snapWallet, refreshed } = await renderSnapActivity(lockedSwap);
  const keyIndex = screen.getByRole('spinbutton', { name: 'Wallet key index' });
  const withdraw = screen.getByRole<HTMLButtonElement>('button', { name: 'Withdraw 10 dCBTC' });
  fireEvent.change(keyIndex, { target: { value: '' } });
  expect(withdraw.disabled).toBe(true);
  fireEvent.change(keyIndex, { target: { value: '2' } });
  fireEvent.click(withdraw);

  await screen.findByText(venueNote);
  expect(screen.getByText('Locked')).toBeDefined();
  await act(async () => {
    refreshed.resolve(createPage([{ ...lockedSwap, inputReturned: true }]));
    await refreshed.promise;
  });
  expect(listShownSwaps()).toEqual([
    {
      heading: '10 dCBTC for at least 20 cUSDC',
      allocations: [
        ['input-A', 'Returned', null],
        ['output-A', 'Open', 'Release receipt permission'],
      ],
    },
  ]);
  const preparation = await createSnapSwapRecoveryPreparationForTest(lockedSwap, 'input');
  expect(client.swaps.prepareSnapSwapRecovery.mock.calls).toEqual([[lockedSwap.inputAllocation, 'input']]);
  expect(snapWallet.signSwapRecovery.mock.calls).toEqual([[preparation, lockedSwap, 'input', 'Alice', 2]]);
  expect(client.swaps.submitSnapSwapRecovery.mock.calls).toEqual([[preparation, { signature: 'signature' }]]);
  expect(client.onboarding.loadOwnOnboarding).not.toHaveBeenCalled();
  expect(client.swaps.loadSwapRecovery).not.toHaveBeenCalled();
});

it.each([
  ['the trader rejects the Snap signature', 'sign', 'You rejected the request in MetaMask.'],
  ['the venue does not prepare the withdrawal', 'prepare', 'The allocation is no longer open.'],
  ['the venue rejects the signature before Canton', 'submit', 'The signature does not match your party key.'],
] as const)('lets the trader withdraw again at once when %s', async (_case, step, message) => {
  const { client, snapWallet } = await renderSnapActivity(lockedSwap);
  if (step === 'sign') snapWallet.signSwapRecovery.mockRejectedValueOnce(new WalletError('rejected', message));
  if (step === 'prepare')
    client.swaps.prepareSnapSwapRecovery.mockRejectedValueOnce(new DexClientError('http', message, { status: 409 }));
  if (step === 'submit')
    client.swaps.submitSnapSwapRecovery.mockRejectedValueOnce(
      new DexClientError('http', message, { status: 400, problem: { code: 'INVALID_PREPARATION_SIGNATURE' } }),
    );
  await clickButton('Withdraw 10 dCBTC');

  await screen.findByText(message);
  expect(screen.queryByText(unknownNote)).toBeNull();
  expect(client.swaps.listOwnSwapRequests).toHaveBeenCalledOnce();
  await clickButton('Withdraw 10 dCBTC');
  await screen.findByText(venueNote);
  expect(client.swaps.prepareSnapSwapRecovery).toHaveBeenCalledTimes(2);
});

it.each([
  ['a lost answer', new DexClientError('network', 'The venue is unreachable.')],
  ['a request timeout', new DexClientError('http', 'Request Timeout', { status: 408 })],
])('checks the activity and asks for no new signature after %s to a sent withdrawal', async (_case, failure) => {
  const { client, snapWallet, refreshed } = await renderSnapActivity(lockedSwap);
  client.swaps.submitSnapSwapRecovery.mockRejectedValueOnce(failure);
  const withdraw = screen.getByRole<HTMLButtonElement>('button', { name: 'Withdraw 10 dCBTC' });
  fireEvent.click(withdraw);

  await screen.findByText(unknownNote);
  expect(screen.getByText(failure.message)).toBeDefined();
  expect(withdraw.disabled).toBe(true);
  await act(async () => {
    refreshed.resolve(createPage([{ ...lockedSwap, inputReturned: true }]));
    await refreshed.promise;
  });
  expect(screen.getByText('Returned')).toBeDefined();
  expect(snapWallet.signSwapRecovery).toHaveBeenCalledOnce();
  expect(client.swaps.submitSnapSwapRecovery).toHaveBeenCalledOnce();
  expect(client.swaps.listOwnSwapRequests).toHaveBeenCalledTimes(2);
});
