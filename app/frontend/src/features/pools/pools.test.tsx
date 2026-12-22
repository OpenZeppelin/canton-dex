import {
  DexClientError,
  type Balance,
  type PoolProposalOptions,
  type PoolProposalTerms,
  type Position,
  type SwapAuthorization,
  type SwapSnapshot,
  type WithdrawalQuote,
  type WithdrawalQuoteInput,
} from '@canton-dex/client';
import { createWalletConnection, WalletError, type approveCip103Swap } from '@canton-dex/client/wallets';
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
  type BoundFunctions,
  type queries,
} from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WalletConnectionProvider } from '../../app/walletConnection';
import { createBalanceForTest, createClientForTest, createPoolForTest, mockPoolBalances } from '../../test/client';
import { clickButton, closeRequestDetails, createOnboardingIn, selectTab, signer } from '../../test/onboarding';
import {
  createSnapSwapPreparationForTest,
  createSwapAuthorizationForTest,
  pendingSwapIntent,
  pendingSwapKey,
  reportSwapStatus,
  swapTerms,
} from '../../test/swaps';
import {
  createCip103WalletForTest,
  createSnapWalletForTest,
  createUserRejection,
  createWalletConnectionForTest,
} from '../../test/wallets';
import {
  poolPausedLabel,
  poolPausedMessage,
  swapReservesConflictMessage,
  swapSnapshotLoadErrorMessage,
  deadlineRangeUnavailableMessage,
  findImpliedPrice,
  findSuggestedSeedAmount,
  formatBasisPoints,
  formatPoolShare,
  formatSummaryAmount,
  formatTimeLeft,
  toImpliedQuoteAmount,
  toQuoteValue,
} from './helpers';
import { VenuePools } from './VenuePools';
import { RequestResult } from './RequestResult';
import { TraderPools } from './TraderPools';

const grantedPool = createPoolForTest('btc-pool', 'dCBTC', '100000.1234567891');
const goldPool = { ...createPoolForTest('gold-pool', 'deXAU'), hasPoolAccess: false };
const pools = [grantedPool, goldPool];
const position: Position = {
  poolId: 'btc-pool',
  lpAvailable: '7.5055534994',
  lpLocked: '0',
  share: '0.0415335463',
  redemption: { baseAmount: '4.333333', quoteAmount: '12.999999' },
};
/** The bitcoin pool with its reserves, worth twice its quote reserve. */
const valuedPool = {
  ...grantedPool,
  reserves: { baseReserve: '10.101', quoteReserve: '990228.41', lpTokenSupply: '3162.2776601683', lockedSupply: '1' },
};
/** The gold pool with its reserves and spot price. */
const valuedGoldPool = {
  ...goldPool,
  spotPrice: '4000',
  reserves: { baseReserve: '250', quoteReserve: '1000000', lpTokenSupply: '500', lockedSupply: '1' },
};
/** A position that redeems to 0.001 dCBTC + 99.5 cUSDC, about 199.50 cUSDC at the spot price. */
const valuedPosition: Position = { ...position, redemption: { baseAmount: '0.001', quoteAmount: '99.5' } };
/** What 7.5055534994 LP redeem to at the reserves of the valued bitcoin pool, and their share of its supply. */
const positionAtReserves: Position = {
  ...position,
  share: '0.0023734644',
  redemption: { baseAmount: '0.02397436', quoteAmount: '2350.271894' },
};
/** What 7.5055534994 available and 2.5 locked LP redeem to at the same reserves, and their share of the supply. */
const lockedPositionAtReserves: Position = {
  ...position,
  lpLocked: '2.5',
  share: '0.0031640338',
  redemption: { baseAmount: '0.0319599', quoteAmount: '3133.116189' },
};

function createSwapSnapshot(poolId: string, changes: Partial<SwapSnapshot> = {}): SwapSnapshot {
  const stateCid = changes.stateCid ?? `state-${poolId}`;
  return {
    poolId,
    stateCid,
    disclosedState: { templateId: 'pool-package:Pool:PoolState', contractId: stateCid, createdEventBlob: 'state-blob' },
    baseReserve: '100',
    quoteReserve: '300',
    baseDecimals: 8,
    quoteDecimals: 6,
    feeBps: 30,
    minDeadlineMs: 120_000,
    maxDeadlineMs: 86_400_000,
    reportedAtMs: Date.now(),
    ...changes,
  };
}

/** To override the default position or swap snapshot, set the mock after rendering and before opening the pool. */
function renderPools(client: ReturnType<typeof createClientForTest>, identity = 'trader') {
  client.positions.listPositions.mockResolvedValue([]);
  client.swaps.loadSwapSnapshot.mockImplementation((poolId) => Promise.resolve(createSwapSnapshot(poolId)));
  return render(
    <WalletConnectionProvider identity={identity}>
      <TraderPools client={client} />
    </WalletConnectionProvider>,
  );
}

/** Opens the pool once the catalogue has read the positions, so the pool page makes the next read. */
async function openPoolAfterCatalogue(poolName = 'dCBTC/cUSDC') {
  const card = within(await screen.findByRole('group', { name: poolName }));
  await waitFor(() => {
    expect(card.queryByText('Loading…')).toBeNull();
  });
  fireEvent.click(card.getByRole('button', { name: `View pool ${poolName}` }));
}

const listDefinitions = (scope: BoundFunctions<typeof queries>) =>
  scope.getAllByRole('definition').map(({ textContent }) => textContent);

it('lists every pool with the trader’s access, spot price, value and position from one read of the positions', async () => {
  const client = createClientForTest();
  client.pools.listPools.mockResolvedValue([valuedPool, valuedGoldPool, createPoolForTest('silver-pool', 'deXAG')]);
  renderPools(client);
  client.positions.listPositions.mockResolvedValue([valuedPosition]);
  const bitcoinCard = within(await screen.findByRole('group', { name: 'dCBTC/cUSDC' }));
  const goldCard = within(screen.getByRole('group', { name: 'deXAU/cUSDC' }));
  const silverCard = within(screen.getByRole('group', { name: 'deXAG/cUSDC' }));
  await bitcoinCard.findByText('≈ 199.50');
  expect(screen.getByRole('heading', { level: 1, name: 'Pools' })).toBe(document.activeElement);
  expect(bitcoinCard.getByText('Access approved')).toBeDefined();
  expect(goldCard.getByText('Access required')).toBeDefined();
  expect(bitcoinCard.getAllByRole('term').map(({ textContent }) => textContent)).toEqual([
    'Spot price',
    'TVL',
    'Your position',
  ]);
  expect(listDefinitions(bitcoinCard)).toEqual(['100,000.12 cUSDC per dCBTC', '1,980,456.82 cUSDC', '≈ 199.50 cUSDC']);
  expect(bitcoinCard.getByText('100,000.12').title).toBe('100000.1234567891');
  expect(bitcoinCard.getByText('≈ 199.50').title).toBe('199.5001234567891');
  expect(listDefinitions(goldCard)).toEqual(['4,000.00 cUSDC per deXAU', '2,000,000.00 cUSDC', 'No LP tokens']);
  // The positions leave out a pool without a pool state, so its position is unknown rather than empty.
  expect(listDefinitions(silverCard)).toEqual(['Unavailable', 'Unavailable', 'Unavailable']);
  expect(client.positions.listPositions).toHaveBeenCalledOnce();
});

it('shows an unknown position, not an empty one, on the page of a pool whose state is unavailable', async () => {
  const client = createClientForTest();
  client.pools.listPools.mockResolvedValue([grantedPool]);
  renderPools(client);
  fireEvent.click(await screen.findByRole('button', { name: 'View pool dCBTC/cUSDC' }));
  const card = within(await screen.findByRole('group', { name: 'Your position' }));
  expect(await card.findByText('Unavailable')).toBeDefined();
  expect(card.queryByText('No LP tokens in this pool.')).toBeNull();
  await selectTab('Withdraw');
  const withdraw = within(screen.getByRole('form', { name: 'Withdraw' }));
  expect(withdraw.getByText('Available LP unknown')).toBeDefined();
  expect(withdraw.queryByText('0 LP available')).toBeNull();
  expect(withdraw.getByRole<HTMLButtonElement>('button', { name: 'Max' }).disabled).toBe(true);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  fireEvent.change(withdraw.getByRole('textbox', { name: 'Redeem LP tokens' }), { target: { value: '1' } });
  await act(() => vi.advanceTimersByTimeAsync(1_000));
  expect(withdraw.getByRole<HTMLButtonElement>('button', { name: 'Review withdrawal' }).disabled).toBe(true);
  expect(client.withdrawalRequests.quoteWithdrawal).not.toHaveBeenCalled();
});

/** The venue's answer to a trader who browses the pools before the party is verified. */
const partyRequired = new DexClientError('http', 'Verify your party before you continue', {
  status: 409,
  problem: { code: 'PARTY_REQUIRED' },
});

it.each([
  ['no verified party', partyRequired],
  [
    'an application to approve',
    new DexClientError('http', 'The venue must approve this application first', { status: 409 }),
  ],
])(
  'shows the position as unavailable, not as a fault or as zero, to a trader with %s and no pool access',
  async (_case, refusal) => {
    const client = createClientForTest();
    client.pools.listPools.mockResolvedValue([valuedGoldPool]);
    renderPools(client);
    client.positions.listPositions.mockRejectedValue(refusal);
    const card = within(await screen.findByRole('group', { name: 'deXAU/cUSDC' }));
    await waitFor(() => {
      expect(card.queryByText('Loading…')).toBeNull();
    });
    expect(listDefinitions(card)).toEqual(['4,000.00 cUSDC per deXAU', '2,000,000.00 cUSDC', 'Unavailable']);
    expect(screen.queryByText('Could not load your position')).toBeNull();

    fireEvent.click(card.getByRole('button', { name: 'View pool deXAU/cUSDC' }));
    const position = within(await screen.findByRole('group', { name: 'Your position' }));
    expect(await position.findByText('Unavailable')).toBeDefined();
    expect(position.queryByText('No LP tokens in this pool.')).toBeNull();
    expect(screen.getByText('Available LP unknown')).toBeDefined();
    expect(screen.queryByText('Could not load your position')).toBeNull();
    expect(screen.queryByText(refusal.message)).toBeNull();
    expect(client.positions.listPositions).toHaveBeenCalledTimes(2);
  },
);

it.each([
  ['the same refusal when a pool grants access', [valuedPool, valuedGoldPool], partyRequired],
  ['any other failure', [valuedGoldPool], new DexClientError('http', 'Internal Server Error', { status: 500 })],
])('reports a failed read of the positions on %s', async (_case, shownPools, failure) => {
  const client = createClientForTest();
  client.pools.listPools.mockResolvedValue(shownPools);
  renderPools(client);
  client.positions.listPositions.mockRejectedValue(failure);
  expect(await screen.findByText(failure.message)).toBeDefined();
  expect(screen.getByText('Could not load your position')).toBeDefined();
});

it('keeps a held position without its value after a failed read of the pools', async () => {
  const client = createClientForTest();
  client.pools.listPools.mockResolvedValueOnce([valuedPool]).mockRejectedValue(new Error('Catalogue unavailable'));
  renderPools(client);
  client.positions.listPositions.mockResolvedValue([valuedPosition]);
  fireEvent.click(await screen.findByRole('button', { name: 'View pool dCBTC/cUSDC' }));
  const card = within(await screen.findByRole('group', { name: 'Your position' }));
  await card.findByText('≈ 199.50');
  fireEvent(document, new Event('visibilitychange'));
  await screen.findByText('Catalogue unavailable');
  expect(card.getByText('Value unavailable')).toBeDefined();
  expect(card.queryByText('≈ 199.50')).toBeNull();
  expect(listDefinitions(card)).toEqual(['0.001 dCBTC', '99.5 cUSDC', '7.5055534994', '≈ 4.1533%']);
});

it('values locked LP and shows a failed read of the positions as unavailable, not as zero, until a retry', async () => {
  const client = createClientForTest();
  client.pools.listPools.mockResolvedValue([valuedPool]);
  renderPools(client);
  client.positions.listPositions
    .mockRejectedValueOnce(new Error('Positions unavailable'))
    .mockResolvedValue([{ ...valuedPosition, lpAvailable: '0', lpLocked: '7.5055534994' }]);
  const card = within(await screen.findByRole('group', { name: 'dCBTC/cUSDC' }));
  await screen.findByText('Positions unavailable');
  expect(listDefinitions(card).at(-1)).toBe('Unavailable');
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  expect(await card.findByText('≈ 199.50')).toBeDefined();
  expect(screen.queryByText('Positions unavailable')).toBeNull();
});

it('reads the positions afresh on opening a pool and on returning to the catalogue, without an earlier read', async () => {
  const client = createClientForTest();
  client.pools.listPools.mockResolvedValue([valuedPool]);
  renderPools(client);
  const reread = Promise.withResolvers<Position[]>();
  client.positions.listPositions
    .mockResolvedValueOnce([valuedPosition])
    .mockResolvedValueOnce([valuedPosition])
    .mockReturnValueOnce(reread.promise);
  const card = within(await screen.findByRole('group', { name: 'dCBTC/cUSDC' }));
  await card.findByText('≈ 199.50');
  fireEvent.click(card.getByRole('button', { name: 'View pool dCBTC/cUSDC' }));
  const position = within(await screen.findByRole('group', { name: 'Your position' }));
  expect(await position.findByText('≈ 199.50')).toBeDefined();
  expect(client.positions.listPositions).toHaveBeenCalledTimes(2);

  fireEvent.click(screen.getByRole('button', { name: 'All pools' }));
  expect(screen.getByRole('heading', { level: 1, name: 'Pools' })).toBe(document.activeElement);
  const returned = within(screen.getByRole('group', { name: 'dCBTC/cUSDC' }));
  expect(returned.getByText('Loading…')).toBeDefined();
  expect(returned.queryByText('≈ 199.50')).toBeNull();
  await act(async () => {
    reread.resolve([{ ...valuedPosition, redemption: { baseAmount: '0', quoteAmount: '50' } }]);
    await reread.promise;
  });
  expect(returned.getByText('≈ 50.00')).toBeDefined();
  expect(client.positions.listPositions).toHaveBeenCalledTimes(3);
});

it('shows the open pool’s spot price, value and reserves beside the position and its exact payouts', async () => {
  const client = createClientForTest();
  client.pools.listPools.mockResolvedValue([valuedPool]);
  renderPools(client);
  client.positions.listPositions.mockResolvedValue([lockedPositionAtReserves]);
  fireEvent.click(await screen.findByRole('button', { name: 'View pool dCBTC/cUSDC' }));
  expect(screen.getByRole('heading', { level: 1, name: 'dCBTC/cUSDC' })).toBe(document.activeElement);
  expect(screen.queryByRole('heading', { name: 'Set your position' })).toBeNull();
  const summary = within(screen.getByRole('group', { name: 'Pool summary' }));
  expect(summary.getAllByRole('term').map(({ textContent }) => textContent)).toEqual([
    'Spot price',
    'TVL',
    'dCBTC reserve',
    'cUSDC reserve',
  ]);
  expect(listDefinitions(summary)).toEqual([
    '100,000.12 cUSDC per dCBTC',
    '1,980,456.82 cUSDC',
    '10.101 dCBTC',
    '990,228.41 cUSDC',
  ]);
  const card = within(await screen.findByRole('group', { name: 'Your position' }));
  expect(await card.findByText('≈ 6,329.11')).toBeDefined();
  expect(card.getAllByRole('term').map(({ textContent }) => textContent)).toEqual([
    'dCBTC in pool',
    'cUSDC in pool',
    'LP tokens',
    'Pool share',
  ]);
  expect(listDefinitions(card)).toEqual([
    '0.0319599 dCBTC',
    '3133.116189 cUSDC',
    '7.5055534994 + 2.5 locked',
    '≈ 0.3164%',
  ]);
  // The tokens in the pool include the locked LP, which no withdrawal can redeem yet.
  expect(card.getByText('Max per withdrawal: 7.5055534994 LP ≈ 0.02397436 dCBTC + 2350.271894 cUSDC')).toBeDefined();
});

it('estimates one withdrawal of the LP that Max offers when the largest unlocked LP holding is smaller', async () => {
  const connection = createWalletConnectionForTest('trader');
  connection.setSnapshot({ snapSession: { wallet: createSnapWalletForTest(), isCurrent: () => true } });
  vi.mocked(createWalletConnection).mockReturnValue(connection);
  const client = createClientForTest();
  client.pools.listPools.mockResolvedValue([valuedPool]);
  renderPools(client);
  client.positions.listPositions.mockResolvedValue([positionAtReserves]);
  client.faucet.listBalances.mockResolvedValue([createBalanceForTest(valuedPool.lpSymbol, '7.5055534994', '5')]);
  fireEvent.click(await screen.findByRole('button', { name: 'View pool dCBTC/cUSDC' }));
  const card = within(await screen.findByRole('group', { name: 'Your position' }));
  expect(await card.findByText('Max per withdrawal: 5 LP ≈ 0.01597108 dCBTC + 1565.688589 cUSDC')).toBeDefined();
  expect(listDefinitions(card)).toEqual(['0.02397436 dCBTC', '2350.271894 cUSDC', '7.5055534994', '≈ 0.2373%']);
  await selectTab('Withdraw');
  fireEvent.click(screen.getByRole('button', { name: 'Max' }));
  expect(screen.getByRole<HTMLInputElement>('textbox', { name: 'Redeem LP tokens' }).value).toBe('5');
});

it.each([
  ['a paused pool', { ...valuedPool, paused: true }],
  ['a pool without reserves', grantedPool],
])('shows the tokens of a position with locked LP in %s without an estimate of one withdrawal', async (_case, pool) => {
  const client = createClientForTest();
  client.pools.listPools.mockResolvedValue([pool]);
  renderPools(client);
  client.positions.listPositions.mockResolvedValue([{ ...valuedPosition, lpLocked: '2.5' }]);
  fireEvent.click(await screen.findByRole('button', { name: 'View pool dCBTC/cUSDC' }));
  const card = within(await screen.findByRole('group', { name: 'Your position' }));
  expect(await card.findByText('7.5055534994 + 2.5 locked')).toBeDefined();
  expect(listDefinitions(card).slice(0, 2)).toEqual(['0.001 dCBTC', '99.5 cUSDC']);
  expect(card.queryByText(/^Max per withdrawal/)).toBeNull();
});

it('shows the swap, deposit and withdrawal tickets as tabs of one card that opens on Swap', async () => {
  const client = createClientForTest();
  client.pools.listPools.mockResolvedValue(pools);
  renderPools(client);
  fireEvent.click(await screen.findByRole('button', { name: 'View pool dCBTC/cUSDC' }));
  const tabs = within(screen.getByRole('tablist', { name: 'Pool operations' }));
  expect(tabs.getAllByRole('tab').map((tab) => [tab.textContent, tab.getAttribute('aria-selected')])).toEqual([
    ['Swap', 'true'],
    ['Deposit', 'false'],
    ['Withdraw', 'false'],
  ]);
  expect(screen.getAllByRole('tabpanel')).toEqual([screen.getByRole('tabpanel', { name: 'Swap' })]);
  expect(within(screen.getByRole('tabpanel', { name: 'Swap' })).getByRole('form', { name: 'Swap' })).toBeDefined();
  expect(screen.queryByRole('form', { name: 'Deposit' })).toBeNull();

  const swapTab = tabs.getByRole('tab', { name: 'Swap' });
  swapTab.focus();
  fireEvent.keyDown(swapTab, { key: 'ArrowRight' });
  const depositTab = tabs.getByRole('tab', { name: 'Deposit' });
  await waitFor(() => {
    expect(depositTab).toBe(document.activeElement);
  });
  const depositPanel = screen.getByRole('tabpanel', { name: 'Deposit' });
  expect(depositTab.getAttribute('aria-selected')).toBe('true');
  expect(depositTab.getAttribute('aria-controls')).toBe(depositPanel.id);
  expect(within(depositPanel).getByRole('form', { name: 'Deposit' })).toBeDefined();
  expect(screen.queryByRole('form', { name: 'Swap' })).toBeNull();
});

it('restores the pool and operation on reload for the same trader only, then forgets the selection', async () => {
  const client = createClientForTest();
  client.pools.listPools.mockResolvedValue(pools);
  const first = renderPools(client);
  await clickButton('View pool dCBTC/cUSDC');
  await selectTab('Withdraw');
  fireEvent(window, new Event('pagehide'));
  first.unmount();
  const other = renderPools(client, 'another-trader');
  expect(await screen.findByRole('button', { name: 'View pool dCBTC/cUSDC' })).toBeDefined();
  other.unmount();
  const restored = renderPools(client);
  expect(await screen.findByRole('tabpanel', { name: 'Withdraw' })).toBeDefined();
  expect(screen.getByRole('heading', { level: 1, name: 'dCBTC/cUSDC' })).toBeDefined();
  restored.unmount();
  renderPools(client);
  expect(await screen.findByRole('button', { name: 'View pool dCBTC/cUSDC' })).toBeDefined();
});

it.each([
  ['a granted pool', 'dCBTC', true],
  ['a pool without a grant', 'deXAU', false],
])('offers Review deposit only with access and a valid quote for %s', async (_case, baseSymbol, hasAccess) => {
  const client = createClientForTest();
  client.pools.listPools.mockResolvedValue(pools);
  vi.mocked(client.depositRequests.quoteDeposit, { partial: true }).mockResolvedValue({
    baseAmount: '0.25',
    quoteAmount: '100.5',
  });
  renderPools(client);
  const name = `${baseSymbol}/cUSDC`;
  fireEvent.click(await screen.findByRole('button', { name: `View pool ${name}` }));
  expect(screen.getByRole('heading', { level: 1, name })).toBe(document.activeElement);
  await selectTab('Deposit');
  const deposit = screen.getByRole('form', { name: 'Deposit' });
  const baseAmount = within(deposit).getByRole<HTMLInputElement>('textbox', { name: `Deposit ${baseSymbol}` });
  const quoteAmount = within(deposit).getByRole<HTMLInputElement>('textbox', { name: 'Deposit cUSDC' });
  const submit = within(deposit).getByRole<HTMLButtonElement>('button', { name: 'Review deposit' });
  fireEvent.change(baseAmount, { target: { value: '25e-2' } });
  expect(quoteAmount.value).toBe('');
  expect(submit.disabled).toBe(true);
  expect(fireEvent.submit(deposit)).toBe(false);
  expect(client.depositRequests.prepareDeposit).not.toHaveBeenCalled();

  fireEvent.change(baseAmount, { target: { value: '0.25' } });
  if (hasAccess) await within(deposit).findByDisplayValue('100.5');
  else expect(client.depositRequests.quoteDeposit).not.toHaveBeenCalled();
  expect(submit.disabled).toBe(!hasAccess);
});

it('keeps the deposit quote when the trader picks the tolerance already chosen', async () => {
  const client = createClientForTest();
  client.pools.listPools.mockResolvedValue(pools);
  vi.mocked(client.depositRequests.quoteDeposit, { partial: true }).mockResolvedValue({
    baseAmount: '0.25',
    quoteAmount: '100.5',
  });
  renderPools(client);
  fireEvent.click(await screen.findByRole('button', { name: 'View pool dCBTC/cUSDC' }));
  await selectTab('Deposit');
  const deposit = within(screen.getByRole('form', { name: 'Deposit' }));
  fireEvent.change(deposit.getByRole('textbox', { name: 'Deposit dCBTC' }), { target: { value: '0.25' } });
  await deposit.findByDisplayValue('100.5');

  const tolerance = within(deposit.getByRole('group', { name: 'Slippage tolerance' }));
  fireEvent.click(tolerance.getByRole('button', { name: '0.5%' }));
  expect(deposit.getByDisplayValue('100.5')).toBeDefined();
  expect(deposit.getByRole<HTMLButtonElement>('button', { name: 'Review deposit' }).disabled).toBe(false);
  expect(client.depositRequests.quoteDeposit).toHaveBeenCalledOnce();
});

it('holds the swap and deposit forms of a paused pool and tells the trader why', async () => {
  const client = createClientForTest();
  client.pools.listPools.mockResolvedValue([{ ...grantedPool, paused: true }]);
  renderPools(client);
  const card = within(await screen.findByRole('group', { name: 'dCBTC/cUSDC' }));
  expect(card.getByText(poolPausedLabel)).toBeDefined();
  fireEvent.click(card.getByRole('button', { name: 'View pool dCBTC/cUSDC' }));
  const reviewSwap = await screen.findByRole<HTMLButtonElement>('button', { name: 'Review swap' });
  expect(reviewSwap.disabled).toBe(true);
  expect(reviewSwap.getAttribute('aria-describedby')).toBe(screen.getByText(poolPausedLabel).id);
  expect(client.swaps.loadSwapSnapshot).not.toHaveBeenCalled();
  await selectTab('Deposit');
  const deposit = screen.getByRole('form', { name: 'Deposit' });
  fireEvent.change(within(deposit).getByRole('textbox', { name: 'Deposit dCBTC' }), { target: { value: '0.25' } });

  const submit = within(deposit).getByRole<HTMLButtonElement>('button', { name: 'Review deposit' });
  expect(submit.disabled).toBe(true);
  expect(submit.getAttribute('aria-describedby')).toBe(screen.getByText(poolPausedLabel).id);
  expect(client.depositRequests.quoteDeposit).not.toHaveBeenCalled();
});

it.each([
  ['queued', { outcome: 'queued' }],
  ['deferred', { outcome: 'deferred', cause: 'RatioOutOfBand', deferrals: 1, retryAt: '2026-12-11T10:00:10Z' }],
] as const)('tells the trader that a %s request of a paused pool waits for it to resume', (_label, result) => {
  render(<RequestResult kind="deposit" result={result} pool={{ ...grantedPool, paused: true }} />);
  expect(
    screen.getByText(`Deposit request submitted. ${poolPausedMessage} Your funds stay locked meanwhile.`),
  ).toBeDefined();
});

it('tells the trader that the funds of a request a paused pool did not settle return once it resumes', () => {
  const result = { outcome: 'not-settled', reason: 'Limit', cause: 'BelowMinLpOut', funds: 'returning' } as const;
  render(<RequestResult kind="deposit" result={result} pool={{ ...grantedPool, paused: true }} />);
  expect(screen.getByText(`${poolPausedMessage} Your funds return once it does.`)).toBeDefined();
});

it('refuses an amount with more decimal places than its token', async () => {
  const client = createClientForTest();
  client.pools.listPools.mockResolvedValue(pools);
  vi.mocked(client.depositRequests.quoteDeposit, { partial: true }).mockResolvedValue({
    baseAmount: '0.25',
    quoteAmount: '100.123456',
  });
  renderPools(client);
  fireEvent.click(await screen.findByRole('button', { name: 'View pool dCBTC/cUSDC' }));
  await selectTab('Deposit');
  const quoteAmount = screen.getByRole('textbox', { name: 'Deposit cUSDC' });
  const submit = screen.getByRole<HTMLButtonElement>('button', { name: 'Review deposit' });
  fireEvent.change(quoteAmount, { target: { value: '100.1234567' } });
  expect(screen.getByText('Enter a positive amount with at most 6 decimal places.')).toBeDefined();
  expect(submit.disabled).toBe(true);
  fireEvent.change(quoteAmount, { target: { value: '100.123456' } });
  await screen.findByDisplayValue('0.25');
  expect(client.depositRequests.quoteDeposit.mock.calls.map(([input]) => input)).toEqual([
    { poolId: grantedPool.poolId, side: 'quote', amount: '100.123456', slippageBps: 50 },
  ]);
  expect(submit.disabled).toBe(false);
});

it('does not prepare a deposit submitted for a pool without a grant', async () => {
  const client = createClientForTest();
  client.pools.listPools.mockResolvedValue(pools);
  renderPools(client);
  fireEvent.click(await screen.findByRole('button', { name: 'View pool deXAU/cUSDC' }));
  await selectTab('Deposit');
  fireEvent.change(screen.getByRole('textbox', { name: 'Deposit deXAU' }), { target: { value: '1.5' } });
  fireEvent.change(screen.getByRole('textbox', { name: 'Deposit cUSDC' }), { target: { value: '100.5' } });
  fireEvent.submit(screen.getByRole('form', { name: 'Deposit' }));
  expect(client.depositRequests.quoteDeposit).not.toHaveBeenCalled();
  expect(client.depositRequests.prepareDeposit).not.toHaveBeenCalled();
});

it('opens the next pool with an empty form after a return to the catalogue', async () => {
  const client = createClientForTest();
  client.pools.listPools.mockResolvedValue(pools);
  renderPools(client);
  fireEvent.click(await screen.findByRole('button', { name: 'View pool dCBTC/cUSDC' }));
  await selectTab('Deposit');
  fireEvent.change(screen.getByRole('textbox', { name: 'Deposit cUSDC' }), { target: { value: '100.5' } });
  fireEvent.click(screen.getByRole('button', { name: 'All pools' }));
  fireEvent.click(screen.getByRole('button', { name: 'View pool deXAU/cUSDC' }));
  await selectTab('Deposit');
  expect(screen.getByRole<HTMLInputElement>('textbox', { name: 'Deposit cUSDC' }).value).toBe('');
});

it.each(['initial load', 'refresh'])(
  'shows the empty catalogue only after a successful read when the %s fails',
  async (read) => {
    const client = createClientForTest();
    if (read === 'refresh') client.pools.listPools.mockResolvedValueOnce([]);
    client.pools.listPools.mockRejectedValueOnce(new Error('Catalogue unavailable')).mockResolvedValue([]);
    renderPools(client);
    if (read === 'refresh') {
      await screen.findByText('No pools available.');
      fireEvent(document, new Event('visibilitychange'));
    }
    await screen.findByText('Catalogue unavailable');
    expect(screen.queryByText('No pools available.')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await screen.findByText('No pools available.');
    expect(screen.queryByText('Catalogue unavailable')).toBeNull();
  },
);

it('reports a failed refresh on the open pool and replaces stale access on retry', async () => {
  const client = createClientForTest();
  client.pools.listPools
    .mockResolvedValueOnce([grantedPool])
    .mockRejectedValueOnce(new Error('Catalogue unavailable'))
    .mockResolvedValue([{ ...grantedPool, spotPrice: '200000.25', hasPoolAccess: false }]);
  renderPools(client);
  fireEvent.click(await screen.findByRole('button', { name: 'View pool dCBTC/cUSDC' }));
  await selectTab('Deposit');
  const baseAmount = screen.getByRole<HTMLInputElement>('textbox', { name: 'Deposit dCBTC' });
  fireEvent.change(baseAmount, { target: { value: '1.25' } });
  const summary = within(screen.getByRole('group', { name: 'Pool summary' }));
  expect(screen.getByText('Access approved')).toBeDefined();
  expect(screen.getByText('1 dCBTC = 100000.1234567891 cUSDC')).toBeDefined();
  expect(summary.getByText('100,000.12')).toBeDefined();

  fireEvent(document, new Event('visibilitychange'));
  await screen.findByText('Catalogue unavailable');
  expect(screen.queryByText('Access approved')).toBeNull();
  expect(screen.getByText('Access unavailable')).toBeDefined();
  expect(screen.queryByText('1 dCBTC = 100000.1234567891 cUSDC')).toBeNull();
  expect(listDefinitions(summary)[0]).toBe('Unavailable');

  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  await screen.findByText('Access required');
  expect(screen.getByText('1 dCBTC = 200000.25 cUSDC')).toBeDefined();
  expect(summary.getByText('200,000.25')).toBeDefined();
  expect(baseAmount.value).toBe('1.25');
});

it.each([
  ['below the shown precision', '0.0000009999'],
  ['rounded down to zero', '0'],
])('shows a share %s as <0.0001%%, not 0%%', async (_case, share) => {
  const client = createClientForTest();
  client.pools.listPools.mockResolvedValue(pools);
  renderPools(client);
  client.positions.listPositions.mockResolvedValue([{ ...position, lpAvailable: '0.0000000001', share }]);
  fireEvent.click(await screen.findByRole('button', { name: 'View pool dCBTC/cUSDC' }));
  const card = within(await screen.findByRole('group', { name: 'Your position' }));
  expect(await card.findByText('<0.0001%')).toBeDefined();
});

it('shows the open pool’s position with its locked LP and offers only the available LP to withdraw', async () => {
  const client = createClientForTest();
  client.pools.listPools.mockResolvedValue(pools);
  renderPools(client);
  client.positions.listPositions.mockResolvedValue([{ ...position, lpLocked: '2.5' }]);
  client.withdrawalRequests.quoteWithdrawal.mockImplementation((input) =>
    Promise.resolve(createWithdrawalQuote(input)),
  );
  fireEvent.click(await screen.findByRole('button', { name: 'View pool dCBTC/cUSDC' }));
  const card = within(await screen.findByRole('group', { name: 'Your position' }));
  expect(await card.findByText('7.5055534994 + 2.5 locked')).toBeDefined();
  expect(card.getByText('≈ 4.1533%')).toBeDefined();
  expect(card.getByText('4.333333 dCBTC')).toBeDefined();
  expect(card.getByText('12.999999 cUSDC')).toBeDefined();

  await selectTab('Withdraw');
  const withdraw = within(screen.getByRole('form', { name: 'Withdraw' }));
  const lpAmount = withdraw.getByRole<HTMLInputElement>('textbox', { name: 'Redeem LP tokens' });
  fireEvent.click(withdraw.getByRole('button', { name: 'Max' }));
  expect(lpAmount.value).toBe('7.5055534994');
  await vi.waitFor(() => {
    expect(withdraw.getByRole<HTMLButtonElement>('button', { name: 'Review withdrawal' }).disabled).toBe(false);
  });
});

it.each([
  ['more LP than available', '7.5055534995'],
  ['eleven decimal places', '0.00000000001'],
  ['a negative amount', '-1'],
])('refuses to redeem %s', async (_case, amount) => {
  const client = createClientForTest();
  client.pools.listPools.mockResolvedValue(pools);
  renderPools(client);
  client.positions.listPositions.mockResolvedValue([position]);
  fireEvent.click(await screen.findByRole('button', { name: 'View pool dCBTC/cUSDC' }));
  await screen.findByText('7.5055534994 LP available');
  await selectTab('Withdraw');
  const lpAmount = screen.getByRole<HTMLInputElement>('textbox', { name: 'Redeem LP tokens' });
  fireEvent.change(lpAmount, { target: { value: amount } });
  expect(lpAmount.getAttribute('aria-invalid')).toBe('true');
  fireEvent.change(lpAmount, { target: { value: '7.5055534994' } });
  expect(lpAmount.getAttribute('aria-invalid')).toBe('false');
});

it('shows an empty position without LP in the open pool and keeps Max disabled', async () => {
  const client = createClientForTest();
  client.pools.listPools.mockResolvedValue([grantedPool, valuedGoldPool]);
  renderPools(client);
  client.positions.listPositions.mockResolvedValue([position]);
  fireEvent.click(await screen.findByRole('button', { name: 'View pool deXAU/cUSDC' }));
  expect(await screen.findByText('No LP tokens in this pool.')).toBeDefined();
  expect(screen.getByText('0 LP available')).toBeDefined();
  await selectTab('Withdraw');
  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Max' }).disabled).toBe(true);
});

it('reports a failed position read and recovers on retry', async () => {
  const client = createClientForTest();
  client.pools.listPools.mockResolvedValue(pools);
  renderPools(client);
  client.positions.listPositions
    .mockResolvedValueOnce([])
    .mockRejectedValueOnce(new Error('Positions unavailable'))
    .mockResolvedValue([position]);
  await openPoolAfterCatalogue();
  await screen.findByText('Positions unavailable');
  expect(screen.queryByText('No LP tokens in this pool.')).toBeNull();
  const card = within(screen.getByRole('group', { name: 'Your position' }));
  fireEvent.click(card.getByRole('button', { name: 'Try again' }));
  expect(await card.findByText('7.5055534994')).toBeDefined();
  expect(card.queryByText('Positions unavailable')).toBeNull();
});

/** The venue's quote of 7.5055534994 LP: the payouts, and the minima the tolerance leaves. */
function createWithdrawalQuote(input: WithdrawalQuoteInput): WithdrawalQuote {
  const minima = input.toleranceBps === 100 ? ['4.289999', '12.869999'] : ['4.311666', '12.934999'];
  return {
    input,
    stateCid: 'state',
    baseAmount: '4.333333',
    quoteAmount: '12.999999',
    minBaseOut: minima[0] ?? '',
    minQuoteOut: minima[1] ?? '',
    baseDecimals: 6,
    quoteDecimals: 6,
    settlementDeadline: '2030-12-03T14:00:00Z',
  };
}

async function openWithdrawal(client: ReturnType<typeof createClientForTest>) {
  client.positions.listPositions.mockResolvedValue([position]);
  fireEvent.click(await screen.findByRole('button', { name: 'View pool dCBTC/cUSDC' }));
  await screen.findByText('7.5055534994 LP available');
  await selectTab('Withdraw');
  fireEvent.click(screen.getByRole('button', { name: 'Max' }));
  return within(screen.getByRole('form', { name: 'Withdraw' }));
}

it('quotes the payouts and their minimum at the chosen tolerance, then reviews them before signing', async () => {
  const client = createClientForTest();
  client.pools.listPools.mockResolvedValue(pools);
  renderPools(client);
  client.withdrawalRequests.quoteWithdrawal.mockImplementation((input) =>
    Promise.resolve(createWithdrawalQuote(input)),
  );
  const withdraw = await openWithdrawal(client);
  const estimate = within(await withdraw.findByLabelText('Estimate'));
  expect(estimate.getByText('4.333333 dCBTC + 12.999999 cUSDC')).toBeDefined();
  expect(estimate.getByText('4.311666 dCBTC + 12.934999 cUSDC')).toBeDefined();

  fireEvent.click(withdraw.getByRole('button', { name: '1%' }));
  expect(withdraw.getByRole('button', { name: '1%' }).getAttribute('aria-pressed')).toBe('true');
  expect(await screen.findByText('4.289999 dCBTC + 12.869999 cUSDC')).toBeDefined();
  expect(client.withdrawalRequests.quoteWithdrawal.mock.lastCall?.[0]).toEqual({
    poolId: 'btc-pool',
    lpAmount: '7.5055534994',
    toleranceBps: 100,
  });

  fireEvent.click(screen.getByRole('button', { name: 'Review withdrawal' }));
  const review = within(await screen.findByRole('form', { name: 'Review withdrawal' }));
  expect(review.getByText('7.5055534994 LP')).toBeDefined();
  expect(review.getByText('1%')).toBeDefined();
  expect(client.withdrawalRequests.prepareWithdrawal).not.toHaveBeenCalled();
});

it('keeps the withdrawal quote when the trader picks the tolerance already chosen', async () => {
  const client = createClientForTest();
  client.pools.listPools.mockResolvedValue(pools);
  renderPools(client);
  client.withdrawalRequests.quoteWithdrawal.mockImplementation((input) =>
    Promise.resolve(createWithdrawalQuote(input)),
  );
  const withdraw = await openWithdrawal(client);
  await withdraw.findByLabelText('Estimate');

  fireEvent.click(withdraw.getByRole('button', { name: '0.5%' }));
  expect(withdraw.getByText('4.311666 dCBTC + 12.934999 cUSDC')).toBeDefined();
  expect(withdraw.getByRole<HTMLButtonElement>('button', { name: 'Review withdrawal' }).disabled).toBe(false);
  expect(client.withdrawalRequests.quoteWithdrawal).toHaveBeenCalledOnce();
});

it('does not quote a withdrawal from a pool without a grant', async () => {
  const client = createClientForTest();
  client.pools.listPools.mockResolvedValue(pools);
  renderPools(client);
  client.positions.listPositions.mockResolvedValue([{ ...position, poolId: 'gold-pool' }]);
  fireEvent.click(await screen.findByRole('button', { name: 'View pool deXAU/cUSDC' }));
  await screen.findByText('7.5055534994 LP available');
  await selectTab('Withdraw');
  fireEvent.click(screen.getByRole('button', { name: 'Max' }));
  const submit = screen.getByRole<HTMLButtonElement>('button', { name: 'Review withdrawal' });
  expect(submit.disabled).toBe(true);
  fireEvent.submit(screen.getByRole('form', { name: 'Withdraw' }));
  expect(client.withdrawalRequests.quoteWithdrawal).not.toHaveBeenCalled();
});

it('keeps the amount and shows the error when the quote fails', async () => {
  const client = createClientForTest();
  client.pools.listPools.mockResolvedValue(pools);
  renderPools(client);
  client.withdrawalRequests.quoteWithdrawal.mockRejectedValue(new Error('Venue unavailable'));
  await openWithdrawal(client);
  expect(await screen.findByText('Venue unavailable')).toBeDefined();
  expect(screen.getByRole<HTMLInputElement>('textbox', { name: 'Redeem LP tokens' }).value).toBe('7.5055534994');
  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Review withdrawal' }).disabled).toBe(true);
});

it('hides the position and the available LP after a failed refresh until a read succeeds', async () => {
  const client = createClientForTest();
  client.pools.listPools.mockResolvedValue(pools);
  renderPools(client);
  client.positions.listPositions
    .mockResolvedValueOnce([])
    .mockResolvedValueOnce([position])
    .mockRejectedValueOnce(new Error('Positions unavailable'))
    .mockResolvedValue([position]);
  await openPoolAfterCatalogue();
  const card = within(await screen.findByRole('group', { name: 'Your position' }));
  await card.findByText('7.5055534994');
  await selectTab('Withdraw');
  const lpAmount = screen.getByRole<HTMLInputElement>('textbox', { name: 'Redeem LP tokens' });
  fireEvent.change(lpAmount, { target: { value: '8' } });
  expect(lpAmount.getAttribute('aria-invalid')).toBe('true');

  fireEvent(document, new Event('visibilitychange'));
  await card.findByText('Positions unavailable');
  expect(card.queryByText('7.5055534994')).toBeNull();
  expect(card.queryByText('4.333333 dCBTC')).toBeNull();
  expect(screen.getByText('Available LP unknown')).toBeDefined();
  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Max' }).disabled).toBe(true);
  // An unknown balance limits nothing, so only the amount's form is checked.
  expect(lpAmount.getAttribute('aria-invalid')).toBe('false');

  fireEvent.click(card.getByRole('button', { name: 'Try again' }));
  await card.findByText('7.5055534994');
  expect(lpAmount.getAttribute('aria-invalid')).toBe('true');
});

it('shows no earlier position while a reopened pool reads it again', async () => {
  const client = createClientForTest();
  client.pools.listPools.mockResolvedValue(pools);
  renderPools(client);
  const reread = Promise.withResolvers<Position[]>();
  // The catalogue reads the positions before and after the pool page.
  client.positions.listPositions
    .mockResolvedValueOnce([])
    .mockResolvedValueOnce([position])
    .mockResolvedValueOnce([])
    .mockReturnValueOnce(reread.promise);
  await openPoolAfterCatalogue();
  await screen.findByText('7.5055534994 LP available');
  await selectTab('Withdraw');
  fireEvent.click(screen.getByRole('button', { name: 'All pools' }));
  await openPoolAfterCatalogue();
  await selectTab('Withdraw');

  const card = within(screen.getByRole('group', { name: 'Your position' }));
  expect(card.getByText('Loading your position…')).toBeDefined();
  expect(card.queryByText('7.5055534994')).toBeNull();
  expect(screen.getByText('Available LP unknown')).toBeDefined();
  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Max' }).disabled).toBe(true);

  await act(async () => {
    reread.resolve([{ ...position, lpAvailable: '1' }]);
    await reread.promise;
  });
  expect(screen.getByText('1 LP available')).toBeDefined();
  expect(client.positions.listPositions).toHaveBeenCalledTimes(4);
});

const reviewTime = Date.parse('2026-12-09T10:00:00.000Z');

afterEach(() => {
  vi.useRealTimers();
});

const listSnapshotReads = (client: ReturnType<typeof createClientForTest>) =>
  client.swaps.loadSwapSnapshot.mock.calls.map(([poolId, options]) => [poolId, Object.keys(options ?? {})]);

/** Wait for the venue’s deadline range before entering swap terms. */
async function openSwap(poolName = 'dCBTC/cUSDC') {
  fireEvent.click(await screen.findByRole('button', { name: `View pool ${poolName}` }));
  const form = screen.getByRole('form', { name: 'Swap' });
  await within(form).findByText(/seconds after the review\.$/);
  return form;
}

it('estimates a swap in both directions in the browser and sends the venue only the pool ID', async () => {
  const client = createClientForTest();
  client.pools.listPools.mockResolvedValue(pools);
  renderPools(client);
  const swap = within(await openSwap());
  fireEvent.change(swap.getByRole('textbox', { name: 'You pay dCBTC' }), { target: { value: '10' } });
  expect(swap.getByRole<HTMLInputElement>('textbox', { name: 'You receive cUSDC' }).value).toBe('27.198326');
  expect(swap.getByText('27.062335 cUSDC')).toBeDefined();
  expect(swap.getByText('0.03 dCBTC (30 bps)')).toBeDefined();
  expect(swap.getByText('0.30%')).toBeDefined();
  expect(swap.getByRole('group', { name: 'Slippage tolerance' })).toBeDefined();
  expect(
    swap.getByText(/^Your browser calculated this estimate from the venue’s pool data, reported at/),
  ).toBeDefined();

  fireEvent.click(swap.getByRole('button', { name: '1%' }));
  expect(swap.getByText('26.926343 cUSDC')).toBeDefined();
  fireEvent.click(swap.getByRole('button', { name: 'Switch direction' }));
  const amountIn = swap.getByRole<HTMLInputElement>('textbox', { name: 'You pay cUSDC' });
  expect(amountIn.value).toBe('10');
  expect(swap.getByRole<HTMLInputElement>('textbox', { name: 'You receive dCBTC' }).value).toBe('3.2164403');
  expect(swap.getByText('3.1842759 dCBTC')).toBeDefined();
  expect(swap.getByText('0.03 cUSDC (30 bps)')).toBeDefined();
  fireEvent.change(amountIn, { target: { value: '10.1234567' } });
  expect(swap.getByText('Enter a positive amount with at most 6 decimal places.')).toBeDefined();
  fireEvent.change(amountIn, { target: { value: '12.5' } });
  fireEvent.change(swap.getByRole('textbox', { name: 'Settlement deadline (seconds)' }), { target: { value: '300' } });
  expect(swap.getByRole<HTMLButtonElement>('button', { name: 'Review swap' }).disabled).toBe(false);
  expect(listSnapshotReads(client)).toEqual([['btc-pool', ['signal']]]);
});

it('refuses a swap whose output rounds to zero', async () => {
  const client = createClientForTest();
  client.pools.listPools.mockResolvedValue([{ ...grantedPool, baseDecimals: 0 }]);
  renderPools(client);
  client.swaps.loadSwapSnapshot.mockResolvedValue(createSwapSnapshot('btc-pool', { baseDecimals: 0 }));
  const swap = within(await openSwap());
  fireEvent.click(swap.getByRole('button', { name: 'Switch direction' }));
  const amountIn = swap.getByRole('textbox', { name: 'You pay cUSDC' });
  fireEvent.change(amountIn, { target: { value: '1' } });
  const message = swap.getByText(
    'Try a different amount. The payout in dCBTC rounds to zero or the input is too large.',
  );
  expect(amountIn.getAttribute('aria-invalid')).toBe('true');
  expect(amountIn.getAttribute('aria-describedby')).toBe(message.id);
  expect(swap.getByRole<HTMLButtonElement>('button', { name: 'Review swap' }).disabled).toBe(true);
});

it('reviews the terms on one fresh venue snapshot and keeps them for an edit', async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: reviewTime });
  const client = createClientForTest();
  client.pools.listPools.mockResolvedValue(pools);
  renderPools(client);
  client.swaps.loadSwapSnapshot
    .mockResolvedValueOnce(createSwapSnapshot('btc-pool'))
    .mockResolvedValueOnce(
      createSwapSnapshot('btc-pool', { stateCid: 'state-reviewed-0123456789', quoteReserve: '330' }),
    );
  const swap = within(await openSwap());
  fireEvent.change(swap.getByRole('textbox', { name: 'You pay dCBTC' }), { target: { value: '10' } });
  fireEvent.change(swap.getByRole('textbox', { name: 'Settlement deadline (seconds)' }), {
    target: { value: '150.25' },
  });
  fireEvent.click(swap.getByRole('button', { name: 'Review swap' }));

  // Opening the review moves the focus to its heading after the render, so wait for that.
  await waitFor(() => {
    expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Review swap' }));
  });
  const review = within(screen.getByRole('group', { name: 'Review swap' }));
  const reviewedTerms = [
    '10 dCBTC',
    '29.918159 cUSDC',
    '29.768569 cUSDC',
    '0.03 dCBTC (30 bps)',
    '0.5%',
    '100 dCBTC + 330 cUSDC',
    'The pool state changed since your estimate.',
    'Connect the wallet for your verified party to authorize.',
  ];
  expect(reviewedTerms.map((text) => review.queryByText(text)?.textContent)).toEqual(reviewedTerms);
  expect(review.getByText('state-revi…456789').getAttribute('title')).toBe('state-reviewed-0123456789');
  const settlementDeadline = new Date(reviewTime + 150_250);
  expect(review.getByText(settlementDeadline.toLocaleString()).getAttribute('dateTime')).toBe(
    '2026-12-09T10:02:30.250Z',
  );

  fireEvent.click(review.getByRole('button', { name: 'Edit swap' }));
  expect(screen.getByRole('heading', { name: 'Swap' })).toBe(document.activeElement);
  expect(screen.getByRole<HTMLInputElement>('textbox', { name: 'You pay dCBTC' }).value).toBe('10');
  expect(screen.getByRole<HTMLInputElement>('textbox', { name: 'Settlement deadline (seconds)' }).value).toBe('150.25');
  expect(screen.getByRole<HTMLInputElement>('textbox', { name: 'You receive cUSDC' }).value).toBe('29.918159');
  expect(screen.getByText('29.768569 cUSDC')).toBeDefined();
  expect(listSnapshotReads(client)).toEqual([
    ['btc-pool', ['signal']],
    ['btc-pool', ['signal']],
  ]);
});

it('leaves time to review a fractional deadline and closes signing on the venue’s clock', async () => {
  const client = createClientForTest();
  client.pools.listPools.mockResolvedValue(pools);
  renderPools(client);
  client.swaps.loadSwapSnapshot.mockResolvedValue(
    createSwapSnapshot('btc-pool', { minDeadlineMs: 61_500, maxDeadlineMs: 89_250, reportedAtMs: reviewTime }),
  );
  const swap = within(await openSwap());
  const deadline = swap.getByRole<HTMLInputElement>('textbox', { name: 'Settlement deadline (seconds)' });
  const submit = swap.getByRole<HTMLButtonElement>('button', { name: 'Review swap' });
  expect(deadline.value).toBe('89.25');
  expect(swap.getByText('From 71.5 to 89.25 seconds after the review.')).toBeDefined();
  fireEvent.change(swap.getByRole('textbox', { name: 'You pay dCBTC' }), { target: { value: '10' } });
  const outsideRange = ['61.5', '71.499', '89.251', '71.5001', '1e2', ''];
  const outsideRangeStates = outsideRange.map((value) => {
    fireEvent.change(deadline, { target: { value } });
    return { invalid: deadline.getAttribute('aria-invalid'), disabled: submit.disabled };
  });
  expect(outsideRangeStates).toEqual(outsideRange.map(() => ({ invalid: 'true', disabled: true })));
  fireEvent.change(deadline, { target: { value: '71.5' } });
  expect(deadline.getAttribute('aria-invalid')).toBe('false');

  // The browser's clock runs five minutes ahead of the venue's.
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], now: reviewTime + 300_000 });
  fireEvent.click(submit);
  await act(() => vi.advanceTimersByTimeAsync(0));
  const review = within(screen.getByRole('group', { name: 'Review swap' }));
  expect(review.getByText(new Date(reviewTime + 71_500).toLocaleString()).getAttribute('dateTime')).toBe(
    '2026-12-09T10:01:11.500Z',
  );
  vi.setSystemTime(reviewTime + 900_000);
  act(() => {
    vi.advanceTimersByTime(9_999);
  });
  expect(review.queryByRole('alert')).toBeNull();
  act(() => {
    vi.advanceTimersByTime(1);
  });
  expect(review.getByRole('alert').textContent).toBe('The signing window closed. Edit the swap to review new terms.');
});

it('makes a swap unavailable when the venue leaves too little time to review it', async () => {
  const client = createClientForTest();
  client.pools.listPools.mockResolvedValue(pools);
  renderPools(client);
  client.swaps.loadSwapSnapshot.mockResolvedValue(
    createSwapSnapshot('btc-pool', { minDeadlineMs: 120_000, maxDeadlineMs: 129_999 }),
  );
  fireEvent.click(await screen.findByRole('button', { name: 'View pool dCBTC/cUSDC' }));
  await screen.findByText('No settlement deadline is available for this swap.');
  fireEvent.change(screen.getByRole('textbox', { name: 'You pay dCBTC' }), { target: { value: '10' } });
  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Review swap' }).disabled).toBe(true);
});

it('caps an extraordinarily high deadline limit at the latest Canton ledger timestamp', async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: reviewTime });
  const client = createClientForTest();
  client.pools.listPools.mockResolvedValue(pools);
  renderPools(client);
  client.swaps.loadSwapSnapshot.mockResolvedValue(
    createSwapSnapshot('btc-pool', { maxDeadlineMs: Number.MAX_SAFE_INTEGER }),
  );
  const swap = within(await openSwap());
  expect(swap.getByText('From 130 to 251605490399.999 seconds after the review.')).toBeDefined();
  const deadline = swap.getByRole<HTMLInputElement>('textbox', { name: 'Settlement deadline (seconds)' });
  fireEvent.change(swap.getByRole('textbox', { name: 'You pay dCBTC' }), { target: { value: '10' } });
  const pastLedgerTime = ['9007199254740.991', '251605490400'];
  const pastLedgerTimeStates = pastLedgerTime.map((value) => {
    fireEvent.change(deadline, { target: { value } });
    return deadline.getAttribute('aria-invalid');
  });
  expect(pastLedgerTimeStates).toEqual(['true', 'true']);
  fireEvent.change(deadline, { target: { value: '251605490399.999' } });
  fireEvent.click(swap.getByRole('button', { name: 'Review swap' }));

  const review = within(await screen.findByRole('group', { name: 'Review swap' }));
  const settlementDeadline = new Date('9999-12-31T23:59:59.999Z');
  expect(review.getByText(settlementDeadline.toLocaleString()).getAttribute('dateTime')).toBe(
    '9999-12-31T23:59:59.999Z',
  );
});

it('marks an open review changed when a refresh reports another pool state, not when it reports the same one', async () => {
  const client = createClientForTest();
  client.pools.listPools.mockResolvedValue(pools);
  renderPools(client);
  const swap = within(await openSwap());
  fireEvent.change(swap.getByRole('textbox', { name: 'You pay dCBTC' }), { target: { value: '10' } });
  fireEvent.click(swap.getByRole('button', { name: 'Review swap' }));
  const review = within(await screen.findByRole('group', { name: 'Review swap' }));

  fireEvent(document, new Event('visibilitychange'));
  await waitFor(() => {
    expect(client.swaps.loadSwapSnapshot).toHaveBeenCalledTimes(3);
  });
  expect(review.queryByRole('alert')).toBeNull();

  client.swaps.loadSwapSnapshot.mockResolvedValueOnce(
    createSwapSnapshot('btc-pool', { stateCid: 'state-after-review', quoteReserve: '330' }),
  );
  fireEvent(document, new Event('visibilitychange'));
  expect((await review.findByRole('alert')).textContent).toBe(
    'The pool state or the fee changed after your review. Edit the swap to review new terms.',
  );
  expect(review.getByText('27.198326 cUSDC')).toBeDefined();
  expect(review.getByRole<HTMLButtonElement>('button', { name: 'Authorize swap' }).disabled).toBe(true);

  fireEvent.click(review.getByRole('button', { name: 'Edit swap' }));
  expect(screen.getByRole<HTMLInputElement>('textbox', { name: 'You receive cUSDC' }).value).toBe('29.918159');
});

it('clears a failed review’s error once a later read succeeds', async () => {
  const client = createClientForTest();
  client.pools.listPools.mockResolvedValue(pools);
  renderPools(client);
  const swap = within(await openSwap());
  fireEvent.change(swap.getByRole('textbox', { name: 'You pay dCBTC' }), { target: { value: '10' } });
  fireEvent.change(swap.getByRole('textbox', { name: 'Settlement deadline (seconds)' }), { target: { value: '300' } });
  client.swaps.loadSwapSnapshot.mockResolvedValueOnce(createSwapSnapshot('btc-pool', { maxDeadlineMs: 200_000 }));
  fireEvent.click(swap.getByRole('button', { name: 'Review swap' }));
  expect(await screen.findByText('Could not review the swap')).toBeDefined();

  fireEvent(document, new Event('visibilitychange'));
  await waitFor(() => {
    expect(screen.queryByText('Could not review the swap')).toBeNull();
  });
  expect(swap.getByRole<HTMLInputElement>('textbox', { name: 'You pay dCBTC' }).value).toBe('10');
});

it('clears a failed review’s error when the trader loses the grant', async () => {
  const client = createClientForTest();
  client.pools.listPools
    .mockResolvedValueOnce([grantedPool])
    .mockResolvedValue([{ ...grantedPool, hasPoolAccess: false }]);
  renderPools(client);
  const swap = within(await openSwap());
  fireEvent.change(swap.getByRole('textbox', { name: 'You pay dCBTC' }), { target: { value: '10' } });
  fireEvent.change(swap.getByRole('textbox', { name: 'Settlement deadline (seconds)' }), { target: { value: '300' } });
  client.swaps.loadSwapSnapshot
    .mockResolvedValueOnce(createSwapSnapshot('btc-pool', { maxDeadlineMs: 200_000 }))
    .mockReturnValueOnce(new Promise(() => undefined));
  fireEvent.click(swap.getByRole('button', { name: 'Review swap' }));
  expect(await screen.findByText('Could not review the swap')).toBeDefined();

  fireEvent(document, new Event('visibilitychange'));
  await screen.findByText('Access required');
  expect(screen.queryByText('Could not review the swap')).toBeNull();
});

it('reviews a new fee and reserves in another notation for the same pool state', async () => {
  const client = createClientForTest();
  client.pools.listPools.mockResolvedValue(pools);
  renderPools(client);
  client.swaps.loadSwapSnapshot
    .mockResolvedValueOnce(createSwapSnapshot('btc-pool'))
    .mockResolvedValueOnce(
      createSwapSnapshot('btc-pool', { baseReserve: '100.0000000000', quoteReserve: '300.000', feeBps: 50 }),
    );
  const swap = within(await openSwap());
  fireEvent.change(swap.getByRole('textbox', { name: 'You pay dCBTC' }), { target: { value: '10' } });
  fireEvent.click(swap.getByRole('button', { name: 'Review swap' }));

  const review = within(await screen.findByRole('group', { name: 'Review swap' }));
  expect(review.getByText('27.148703 cUSDC')).toBeDefined();
  expect(review.getByText('0.05 dCBTC (50 bps)')).toBeDefined();
  expect(review.getByText('100 dCBTC + 300 cUSDC')).toBeDefined();
  expect(review.getByText('The fee changed since your estimate.')).toBeDefined();
});

it('refuses a review when the venue reports other reserves for the same pool state', async () => {
  const client = createClientForTest();
  client.pools.listPools.mockResolvedValue(pools);
  renderPools(client);
  client.swaps.loadSwapSnapshot
    .mockResolvedValueOnce(createSwapSnapshot('btc-pool'))
    .mockResolvedValueOnce(createSwapSnapshot('btc-pool', { quoteReserve: '330' }));
  const swap = within(await openSwap());
  const amountIn = swap.getByRole<HTMLInputElement>('textbox', { name: 'You pay dCBTC' });
  fireEvent.change(amountIn, { target: { value: '10' } });
  fireEvent.click(swap.getByRole('button', { name: 'Review swap' }));

  expect(await screen.findByText(swapReservesConflictMessage)).toBeDefined();
  expect(screen.queryByRole('group', { name: 'Review swap' })).toBeNull();
  expect(amountIn.value).toBe('10');
  expect(listSnapshotReads(client)).toEqual([
    ['btc-pool', ['signal']],
    ['btc-pool', ['signal']],
  ]);
});

it('discards the review when a refresh fails and shows none after a retry', async () => {
  const client = createClientForTest();
  client.pools.listPools.mockResolvedValue(pools);
  renderPools(client);
  const swap = within(await openSwap());
  fireEvent.change(swap.getByRole('textbox', { name: 'You pay dCBTC' }), { target: { value: '10' } });
  fireEvent.click(swap.getByRole('button', { name: 'Review swap' }));
  await screen.findByRole('group', { name: 'Review swap' });

  client.swaps.loadSwapSnapshot.mockRejectedValueOnce(
    new DexClientError('http', 'The trader has no grant for this pool.', { status: 403 }),
  );
  fireEvent(document, new Event('visibilitychange'));
  await screen.findByText('The trader has no grant for this pool.');
  expect(screen.queryByRole('group', { name: 'Review swap' })).toBeNull();
  const form = within(screen.getByRole('form', { name: 'Swap' }));
  expect(form.getByRole<HTMLInputElement>('textbox', { name: 'You receive cUSDC' }).value).toBe('');
  expect(form.getByRole<HTMLButtonElement>('button', { name: 'Review swap' }).disabled).toBe(true);

  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  await form.findByText('27.062335 cUSDC');
  expect(screen.queryByRole('group', { name: 'Review swap' })).toBeNull();
  expect(form.getByRole<HTMLInputElement>('textbox', { name: 'You pay dCBTC' }).value).toBe('10');
});

it('hides the estimate when the review read is denied and reviews only after a new read succeeds', async () => {
  const client = createClientForTest();
  client.pools.listPools.mockResolvedValue(pools);
  renderPools(client);
  const swap = within(await openSwap());
  fireEvent.change(swap.getByRole('textbox', { name: 'You pay dCBTC' }), { target: { value: '10' } });
  const amountOut = swap.getByRole<HTMLInputElement>('textbox', { name: 'You receive cUSDC' });
  const submit = swap.getByRole<HTMLButtonElement>('button', { name: 'Review swap' });
  expect(amountOut.value).toBe('27.198326');

  client.swaps.loadSwapSnapshot.mockRejectedValueOnce(
    new DexClientError('http', 'The venue denied the refreshed swap snapshot.', { status: 403 }),
  );
  fireEvent.click(submit);
  await screen.findByText('The venue denied the refreshed swap snapshot.');
  expect(screen.getByText(swapSnapshotLoadErrorMessage)).toBeDefined();
  expect(screen.queryByText('Could not review the swap')).toBeNull();
  expect(screen.queryByRole('group', { name: 'Review swap' })).toBeNull();
  expect(amountOut.value).toBe('');
  expect(swap.queryByText('27.062335 cUSDC')).toBeNull();
  expect(swap.queryByText(/^Your browser calculated this estimate/)).toBeNull();
  expect(submit.disabled).toBe(true);
  fireEvent.submit(screen.getByRole('form', { name: 'Swap' }));
  expect(client.swaps.loadSwapSnapshot).toHaveBeenCalledTimes(2);

  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  await swap.findByText('27.062335 cUSDC');
  expect(amountOut.value).toBe('27.198326');
  expect(screen.queryByText('The venue denied the refreshed swap snapshot.')).toBeNull();
  fireEvent.click(submit);
  expect(await screen.findByRole('group', { name: 'Review swap' })).toBeDefined();
  expect(listSnapshotReads(client)).toEqual([
    ['btc-pool', ['signal']],
    ['btc-pool', ['signal']],
    ['btc-pool', ['signal']],
    ['btc-pool', ['signal']],
  ]);
});

it('hides the state shown at a denied review read, also when a refresh arrived during the read', async () => {
  const client = createClientForTest();
  client.pools.listPools.mockResolvedValue(pools);
  renderPools(client);
  const swap = within(await openSwap());
  fireEvent.change(swap.getByRole('textbox', { name: 'You pay dCBTC' }), { target: { value: '10' } });
  const amountOut = swap.getByRole<HTMLInputElement>('textbox', { name: 'You receive cUSDC' });
  const reviewRead = Promise.withResolvers<SwapSnapshot>();
  client.swaps.loadSwapSnapshot
    .mockReturnValueOnce(reviewRead.promise)
    .mockResolvedValueOnce(createSwapSnapshot('btc-pool', { stateCid: 'state-refreshed', quoteReserve: '330' }));
  fireEvent.click(swap.getByRole('button', { name: 'Review swap' }));
  fireEvent(document, new Event('visibilitychange'));
  await waitFor(() => {
    expect(amountOut.value).toBe('29.918159');
  });

  await act(async () => {
    reviewRead.reject(new DexClientError('http', 'Forbidden', { status: 403 }));
    await reviewRead.promise.catch(() => undefined);
  });
  expect(screen.getByText('Forbidden')).toBeDefined();
  expect(amountOut.value).toBe('');
  expect(swap.queryByText('29.768569 cUSDC')).toBeNull();
  expect(swap.getByRole<HTMLButtonElement>('button', { name: 'Review swap' }).disabled).toBe(true);
  expect(screen.queryByRole('group', { name: 'Review swap' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  await waitFor(() => {
    expect(amountOut.value).toBe('27.198326');
  });
});

it('keeps the focus in another ticket when a failed refresh discards the review', async () => {
  const client = createClientForTest();
  client.pools.listPools.mockResolvedValue(pools);
  renderPools(client);
  const swap = within(await openSwap());
  fireEvent.change(swap.getByRole('textbox', { name: 'You pay dCBTC' }), { target: { value: '10' } });
  fireEvent.click(swap.getByRole('button', { name: 'Review swap' }));
  // Opening the review moves the focus to its heading after the render, so wait for that before moving it.
  await waitFor(() => {
    expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'Review swap' }));
  });
  await selectTab('Deposit');
  const depositAmount = screen.getByRole('textbox', { name: 'Deposit cUSDC' });
  depositAmount.focus();

  client.swaps.loadSwapSnapshot.mockRejectedValueOnce(new Error('Pool state unavailable'));
  fireEvent(document, new Event('visibilitychange'));
  await screen.findByText('Pool state unavailable');
  expect(screen.queryByRole('group', { name: 'Review swap' })).toBeNull();
  expect(document.activeElement).toBe(depositAmount);
});

it('hides the old pool state and review after a lost grant until a new read arrives', async () => {
  const client = createClientForTest();
  client.pools.listPools
    .mockResolvedValueOnce([grantedPool])
    .mockResolvedValueOnce([{ ...grantedPool, hasPoolAccess: false }])
    .mockResolvedValue([grantedPool]);
  renderPools(client);
  const swap = within(await openSwap());
  fireEvent.change(swap.getByRole('textbox', { name: 'You pay dCBTC' }), { target: { value: '10' } });
  fireEvent.click(swap.getByRole('button', { name: 'Review swap' }));
  await screen.findByRole('group', { name: 'Review swap' });

  fireEvent(document, new Event('visibilitychange'));
  await screen.findByText('Access required');
  expect(screen.queryByRole('group', { name: 'Review swap' })).toBeNull();
  const form = within(screen.getByRole('form', { name: 'Swap' }));
  const amountOut = form.getByRole<HTMLInputElement>('textbox', { name: 'You receive cUSDC' });
  expect(amountOut.value).toBe('');
  expect(form.getByText(deadlineRangeUnavailableMessage)).toBeDefined();

  const reread = Promise.withResolvers<SwapSnapshot>();
  client.swaps.loadSwapSnapshot.mockReturnValueOnce(reread.promise);
  fireEvent(document, new Event('visibilitychange'));
  await screen.findByText('Access approved');
  expect(form.getByText('Loading pool data from the venue…')).toBeDefined();
  expect(amountOut.value).toBe('');
  expect(form.getByRole<HTMLButtonElement>('button', { name: 'Review swap' }).disabled).toBe(true);

  await act(async () => {
    reread.resolve(createSwapSnapshot('btc-pool', { stateCid: 'state-restored-grant', quoteReserve: '330' }));
    await reread.promise;
  });
  expect(amountOut.value).toBe('29.918159');
  expect(screen.queryByRole('group', { name: 'Review swap' })).toBeNull();
});

it('ignores a pending refresh after the venue denies the review read', async () => {
  const client = createClientForTest();
  client.pools.listPools.mockResolvedValue(pools);
  renderPools(client);
  const swap = within(await openSwap());
  fireEvent.change(swap.getByRole('textbox', { name: 'You pay dCBTC' }), { target: { value: '10' } });
  const reviewRead = Promise.withResolvers<SwapSnapshot>();
  const refresh = Promise.withResolvers<SwapSnapshot>();
  client.swaps.loadSwapSnapshot.mockReturnValueOnce(reviewRead.promise).mockReturnValueOnce(refresh.promise);
  fireEvent.click(swap.getByRole('button', { name: 'Review swap' }));
  fireEvent(document, new Event('visibilitychange'));

  await act(async () => {
    reviewRead.reject(new DexClientError('http', 'Forbidden', { status: 403 }));
    await reviewRead.promise.catch(() => undefined);
  });
  await act(async () => {
    refresh.resolve(createSwapSnapshot('btc-pool', { stateCid: 'state-before-denial', quoteReserve: '330' }));
    await refresh.promise;
  });

  expect(screen.getByText('Forbidden')).toBeDefined();
  expect(swap.getByRole<HTMLInputElement>('textbox', { name: 'You receive cUSDC' }).value).toBe('');
  expect(swap.getByRole<HTMLButtonElement>('button', { name: 'Review swap' }).disabled).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  await swap.findByText('27.062335 cUSDC');
});

it('discards a review read started before a lost grant when access returns', async () => {
  const client = createClientForTest();
  client.pools.listPools
    .mockResolvedValueOnce([grantedPool])
    .mockResolvedValueOnce([{ ...grantedPool, hasPoolAccess: false }])
    .mockResolvedValue([grantedPool]);
  renderPools(client);
  const swap = within(await openSwap());
  fireEvent.change(swap.getByRole('textbox', { name: 'You pay dCBTC' }), { target: { value: '10' } });
  const reviewRead = Promise.withResolvers<SwapSnapshot>();
  client.swaps.loadSwapSnapshot.mockReturnValueOnce(reviewRead.promise);
  fireEvent.click(swap.getByRole('button', { name: 'Review swap' }));
  fireEvent(document, new Event('visibilitychange'));
  await screen.findByText('Access required');

  const freshRead = Promise.withResolvers<SwapSnapshot>();
  client.swaps.loadSwapSnapshot.mockReturnValueOnce(freshRead.promise);
  fireEvent(document, new Event('visibilitychange'));
  await screen.findByText('Access approved');
  await act(async () => {
    reviewRead.resolve(createSwapSnapshot('btc-pool'));
    await reviewRead.promise;
  });

  expect(screen.queryByRole('group', { name: 'Review swap' })).toBeNull();
  expect(swap.getByRole<HTMLInputElement>('textbox', { name: 'You receive cUSDC' }).value).toBe('');
  expect(swap.getByRole<HTMLButtonElement>('button', { name: 'Review swap' }).disabled).toBe(true);

  await act(async () => {
    freshRead.resolve(
      createSwapSnapshot('btc-pool', { stateCid: 'state-after-restoring-access', quoteReserve: '330' }),
    );
    await freshRead.promise;
  });
  await swap.findByText('29.768569 cUSDC');
  expect(screen.queryByRole('group', { name: 'Review swap' })).toBeNull();
});

it.each([
  ['the estimate', false, false],
  ['an open review', true, false],
  ['the estimate after a different pool state appeared', false, true],
] as const)(
  'clears %s when a refresh reports different reserves for a known pool state',
  async (_label, inReview, stateChanged) => {
    const client = createClientForTest();
    client.pools.listPools.mockResolvedValue(pools);
    renderPools(client);
    const swap = within(await openSwap());
    fireEvent.change(swap.getByRole('textbox', { name: 'You pay dCBTC' }), { target: { value: '10' } });

    client.swaps.loadSwapSnapshot.mockResolvedValueOnce(createSwapSnapshot('btc-pool', { feeBps: 50 }));
    fireEvent(document, new Event('visibilitychange'));
    await swap.findByText('0.05 dCBTC (50 bps)');

    if (inReview) {
      client.swaps.loadSwapSnapshot.mockResolvedValueOnce(createSwapSnapshot('btc-pool', { feeBps: 50 }));
      fireEvent.click(swap.getByRole('button', { name: 'Review swap' }));
      await screen.findByRole('group', { name: 'Review swap' });
    }
    if (stateChanged) {
      client.swaps.loadSwapSnapshot.mockResolvedValueOnce(
        createSwapSnapshot('btc-pool', { stateCid: 'state-new', quoteReserve: '330' }),
      );
      fireEvent(document, new Event('visibilitychange'));
      await swap.findByText('29.768569 cUSDC');
    }
    client.swaps.loadSwapSnapshot.mockResolvedValueOnce(createSwapSnapshot('btc-pool', { quoteReserve: '330' }));
    fireEvent(document, new Event('visibilitychange'));

    await screen.findByText(swapReservesConflictMessage);
    expect(screen.queryByRole('group', { name: 'Review swap' })).toBeNull();
    const form = within(screen.getByRole('form', { name: 'Swap' }));
    expect(form.getByRole<HTMLInputElement>('textbox', { name: 'You receive cUSDC' }).value).toBe('');
    expect(form.getByRole<HTMLButtonElement>('button', { name: 'Review swap' }).disabled).toBe(true);
  },
);

it('reads no pool state without a grant and starts the next pool with an empty swap', async () => {
  const client = createClientForTest();
  client.pools.listPools.mockResolvedValue(pools);
  renderPools(client);
  const swap = within(await openSwap());
  fireEvent.change(swap.getByRole('textbox', { name: 'You pay dCBTC' }), { target: { value: '10' } });
  fireEvent.click(screen.getByRole('button', { name: 'All pools' }));
  fireEvent.click(screen.getByRole('button', { name: 'View pool deXAU/cUSDC' }));

  const form = within(screen.getByRole('form', { name: 'Swap' }));
  expect(form.getByRole<HTMLInputElement>('textbox', { name: 'You pay deXAU' }).value).toBe('');
  expect(form.getByText(deadlineRangeUnavailableMessage)).toBeDefined();
  expect(form.getByRole<HTMLButtonElement>('button', { name: 'Review swap' }).disabled).toBe(true);
  expect(listSnapshotReads(client)).toEqual([['btc-pool', ['signal']]]);
});

const swapOnboarding = createOnboardingIn('COMPLETED');
const swapPartyId = swapOnboarding.verifiedPartyId ?? '';
const reviewedDeadline = '2026-12-09T10:10:00.000Z';

/**
 * Opens the bitcoin pool for a verified party that signs with the `registered` wallet. `wallet` sets the connected
 * wallets, by default a CIP-0103 wallet. Enters 10 dCBTC. The venue clock stands at `reviewTime`, so the default review
 * ends at `reviewedDeadline`. The venue prepares a Snap swap and reports it pending after submission.
 */
async function openAuthorizableSwap({
  wallet,
  registered = 'cip103',
  clockSkewMs = 0,
  balances = [createBalanceForTest('dCBTC', '10')],
}: {
  wallet?: Parameters<ReturnType<typeof createWalletConnectionForTest>['setSnapshot']>[0] | undefined;
  registered?: SwapAuthorization['wallet'];
  clockSkewMs?: number;
  balances?: Balance[];
} = {}) {
  vi.useFakeTimers({ toFake: ['Date'], now: reviewTime + clockSkewMs });
  const client = createClientForTest();
  client.pools.listPools.mockResolvedValue(pools);
  const cip103Wallet = createCip103WalletForTest({ reserve: vi.fn(), release: vi.fn() });
  const connection = createWalletConnectionForTest('trader');
  connection.setSnapshot(wallet ?? { cip103Wallet });
  vi.mocked(createWalletConnection).mockReturnValue(connection);
  renderPools(client);
  client.swaps.loadSwapSnapshot.mockImplementation((poolId) =>
    Promise.resolve(createSwapSnapshot(poolId, { reportedAtMs: Date.now() - clockSkewMs })),
  );
  client.onboarding.loadOwnOnboarding.mockResolvedValue(swapOnboarding);
  mockPoolBalances(client, balances);
  client.swaps.loadSwapAuthorization.mockImplementation((poolId) =>
    Promise.resolve(createSwapAuthorizationForTest(poolId, swapPartyId, registered)),
  );
  client.swaps.prepareSnapSwap.mockImplementation((_requestId, { poolId, terms }) =>
    Promise.resolve(
      createSnapSwapPreparationForTest(createSwapAuthorizationForTest(poolId, swapPartyId, 'snap'), terms),
    ),
  );
  client.swaps.submitSnapSwap.mockImplementation(reportSwapStatus('pending'));
  client.swaps.reconcileSwapRequest.mockImplementation(reportSwapStatus('pending'));
  const approve = vi.spyOn(await import('@canton-dex/client/wallets'), 'approveCip103Swap');
  const swap = within(await openSwap());
  fireEvent.change(swap.getByRole('textbox', { name: 'You pay dCBTC' }), { target: { value: '10' } });
  return { client, approve, cip103Wallet, connection, swap };
}

it.each([
  ['insufficient', '9', '9', 'Insufficient dCBTC balance. Available: 9.'],
  ['split across holdings', '12', '6', 'Use at most 6 dCBTC from one unlocked holding.'],
])('blocks swap review when the wallet balance is %s', async (_case, available, largest, message) => {
  const { client, swap } = await openAuthorizableSwap({
    balances: [
      { ...createBalanceForTest('dCBTC', '50'), admin: 'other' },
      createBalanceForTest('dCBTC', available, largest),
    ],
  });
  await swap.findByText(message);
  expect(swap.getByRole<HTMLButtonElement>('button', { name: 'Review swap' }).disabled).toBe(true);
  expect(client.faucet.listBalances).not.toHaveBeenCalled();
  expect(client.swaps.loadSwapAuthorization).not.toHaveBeenCalled();
});

async function reviewAuthorizableSwap(options?: Parameters<typeof openAuthorizableSwap>[0]) {
  const opened = await openAuthorizableSwap(options);
  fireEvent.click(opened.swap.getByRole('button', { name: 'Review swap' }));
  return { ...opened, review: within(await screen.findByRole('group', { name: 'Review swap' })) };
}

/** After `gate`, marks the swap pending as the wallet adapter does, then lets `finish` answer for the wallet. */
function markThenApprove(
  finish: (onLateFailure?: (reason: Error) => void) => Promise<void> = () => Promise.resolve(),
  gate: Promise<unknown> = Promise.resolve(),
): typeof approveCip103Swap {
  return async (_wallet, _authorization, _reviewed, _partyId, onBeforeApproval, onLateFailure) => {
    await gate;
    onBeforeApproval?.();
    return finish(onLateFailure);
  };
}

const listRequestIds = (approve: Awaited<ReturnType<typeof openAuthorizableSwap>>['approve']) =>
  approve.mock.calls.map(([, , reviewed]) => reviewed.requestId);

const snapDisclosure =
  'When you authorize, the venue receives these swap terms to prepare the transaction for your Snap.';
const cip103Disclosure =
  'When you authorize, your wallet’s participant receives these swap terms to prepare the transaction.';

it.each([
  ['no wallet', {}, false, 'Connect the wallet for your verified party to authorize.'],
  ['a CIP-0103 wallet', undefined, true, cip103Disclosure],
  ['a Snap', { snapSession: { wallet: createSnapWalletForTest(), isCurrent: () => true } }, true, snapDisclosure],
] as const)(
  'reviews a swap with %s and sends the venue only the pool ID',
  async (_case, wallet, canAuthorize, note) => {
    const { client, review } = await reviewAuthorizableSwap({ wallet });
    expect({
      authorize: !review.getByRole<HTMLButtonElement>('button', { name: 'Authorize swap' }).disabled,
      note: review.getByText(note).textContent,
      keyIndex: review.queryByRole('spinbutton', { name: 'Wallet key index' }) !== null,
    }).toEqual({ authorize: canAuthorize, note, keyIndex: note === snapDisclosure });
    expect(listSnapshotReads(client).map(([poolId]) => poolId)).toEqual(['btc-pool', 'btc-pool']);
    expect(client.swaps.loadSwapAuthorization).not.toHaveBeenCalled();
    expect(client.swaps.prepareSnapSwap).not.toHaveBeenCalled();
  },
);

it('authorizes at the venue deadline even when the browser clock is ahead and sends the venue no amounts', async () => {
  const { client, approve, cip103Wallet, review } = await reviewAuthorizableSwap({ clockSkewMs: 3_600_000 });
  approve.mockImplementation(markThenApprove());
  client.swaps.reconcileSwapRequest.mockImplementation(reportSwapStatus('confirmed'));
  expect(review.getByText(new Date(reviewedDeadline).toLocaleString()).getAttribute('dateTime')).toBe(reviewedDeadline);
  expect(
    review.getByText(
      'Authorizing locks 10 dCBTC until the venue settles the swap or returns the funds. After the settlement deadline, you can also withdraw them in Swap activity.',
    ),
  ).toBeDefined();
  fireEvent.click(review.getByRole('button', { name: 'Authorize swap' }));

  await screen.findByText(
    'Canton recorded your swap. View swap activity for its settlement and the amount you receive.',
  );
  expect(screen.getByRole('heading', { name: 'Swap request' })).toBe(document.activeElement);
  const [requestId = ''] = listRequestIds(approve);
  expect(requestId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  expect(approve.mock.calls.map((call) => call.slice(0, 4))).toEqual([
    [
      cip103Wallet,
      createSwapAuthorizationForTest('btc-pool', swapPartyId),
      {
        poolId: 'btc-pool',
        requestId,
        direction: 'BaseToQuote',
        amountIn: '10',
        minOut: '27.062335',
        settlementDeadline: reviewedDeadline,
      },
      swapPartyId,
    ],
  ]);
  expect(approve.mock.calls.map((call) => call[6]?.())).toEqual([reviewTime]);
  expect(client.swaps.loadSwapAuthorization.mock.calls).toEqual([['btc-pool']]);
  expect(client.swaps.reconcileSwapRequest.mock.calls).toEqual([
    [requestId, { grantCid: 'grant', settlementDeadline: reviewedDeadline }],
  ]);
  expect(cip103Wallet.release).toHaveBeenCalledAfter(approve);
  expect(screen.getByRole('link', { name: 'View swap activity' }).getAttribute('href')).toBe('#account-activity');
  expect(sessionStorage.length).toBe(0);
});

it.each([
  ['different reserves for the same pool state', { quoteReserve: '330' }, 'discarded'],
  ['a new pool state', { stateCid: 'state-new', quoteReserve: '330' }, 'changed'],
  ['a different fee', { feeBps: 50 }, 'changed'],
  ['the same pool state and fee', {}, 'current'],
] as const)(
  'checks whether the review is still current before opening the wallet after the venue reports %s',
  async (_case, change, outcome) => {
    const { client, approve, cip103Wallet, review } = await reviewAuthorizableSwap();
    const gate = Promise.withResolvers<undefined>();
    const approveInWallet = vi.fn(() => Promise.resolve());
    approve.mockImplementation(markThenApprove(approveInWallet, gate.promise));
    fireEvent.click(review.getByRole('button', { name: 'Authorize swap' }));
    await waitFor(() => {
      expect(approve).toHaveBeenCalledOnce();
    });

    const refresh = Promise.withResolvers<SwapSnapshot>();
    client.swaps.loadSwapSnapshot.mockReturnValueOnce(refresh.promise);
    fireEvent(document, new Event('visibilitychange'));
    await waitFor(() => {
      expect(client.swaps.loadSwapSnapshot).toHaveBeenCalledTimes(3);
    });
    await act(async () => {
      refresh.resolve(createSwapSnapshot('btc-pool', change));
      await refresh.promise;
    });
    await act(async () => {
      gate.resolve(undefined);
      await gate.promise;
    });

    const approvalAllowed = outcome === 'current';
    await screen.findByText(
      approvalAllowed
        ? 'Waiting for Canton to record your swap.'
        : 'The review of this swap is no longer valid. Review the swap again.',
    );
    expect({
      approvals: approveInWallet.mock.calls.length,
      pending: sessionStorage.length,
      changedReviewShown: screen.queryByText(/The pool state or the fee changed after your review/) !== null,
      reservesConflictShown: screen.queryByText(swapReservesConflictMessage) !== null,
    }).toEqual({
      approvals: Number(approvalAllowed),
      pending: Number(approvalAllowed),
      changedReviewShown: outcome === 'changed',
      reservesConflictShown: outcome === 'discarded',
    });
    expect(cip103Wallet.release).toHaveBeenCalledOnce();
  },
);

it.each([
  ['a rejection in the wallet', 'during', createUserRejection(), false],
  ['a lost wallet answer', 'during', new Error('Wallet Gateway unavailable'), true],
  ['a late rejection', 'late', createUserRejection(), false],
  ['a late failure', 'late', new Error('The transaction failed after the wallet approved it.'), true],
] as const)(
  'after %s, keeps the swap pending only while the wallet may have submitted it',
  async (_case, timing, failure, mayHaveSubmitted) => {
    const { client, approve, review } = await reviewAuthorizableSwap();
    const check = Promise.withResolvers<undefined>();
    let reportLateFailure: ((reason: Error) => void) | undefined;
    if (timing === 'late')
      client.swaps.reconcileSwapRequest.mockImplementationOnce(async (requestId) => {
        await check.promise;
        return { requestId, outcome: 'pending' };
      });
    approve.mockImplementation(
      markThenApprove((onLateFailure) => {
        reportLateFailure = onLateFailure;
        return timing === 'during' ? Promise.reject(failure) : Promise.resolve();
      }),
    );
    fireEvent.click(review.getByRole('button', { name: 'Authorize swap' }));
    if (timing === 'late') {
      await waitFor(() => {
        expect(client.swaps.reconcileSwapRequest).toHaveBeenCalledOnce();
      });
      await act(async () => {
        reportLateFailure?.(failure);
        check.resolve(undefined);
        await check.promise;
      });
    }

    await screen.findByText(failure.message);
    expect({
      pending: screen.queryByText('Waiting for Canton to record your swap.') !== null,
      checkStatus: screen.queryByRole('button', { name: 'Check status' }) !== null,
      saved: sessionStorage.getItem(pendingSwapKey('btc-pool')) !== null,
      authorizeAgain: screen.queryByRole('button', { name: 'Authorize swap' }) !== null,
    }).toEqual({
      pending: mayHaveSubmitted,
      checkStatus: mayHaveSubmitted,
      saved: mayHaveSubmitted,
      authorizeAgain: !mayHaveSubmitted,
    });
    expect(approve).toHaveBeenCalledOnce();
  },
);

it('finishes a swap authorization in its hidden tab after a keyboard change of tab, with one prompt', async () => {
  const { client, approve, review } = await reviewAuthorizableSwap();
  const gate = Promise.withResolvers<undefined>();
  approve.mockImplementation(markThenApprove(undefined, gate.promise));
  client.swaps.reconcileSwapRequest.mockImplementation(reportSwapStatus('confirmed'));
  fireEvent.click(review.getByRole('button', { name: 'Authorize swap' }));
  await waitFor(() => {
    expect(approve).toHaveBeenCalledOnce();
  });
  const swapTab = screen.getByRole('tab', { name: 'Swap' });
  swapTab.focus();
  fireEvent.keyDown(swapTab, { key: 'ArrowRight' });
  const depositTab = screen.getByRole('tab', { name: 'Deposit' });
  await waitFor(() => {
    expect(depositTab).toBe(document.activeElement);
  });

  await act(async () => {
    gate.resolve(undefined);
    await gate.promise;
  });
  await screen.findByText(
    'Canton recorded your swap. View swap activity for its settlement and the amount you receive.',
  );
  expect(document.activeElement).toBe(depositTab);
  expect(approve).toHaveBeenCalledOnce();
  await selectTab('Swap');
  expect(screen.getByRole('heading', { name: 'Swap request' })).toBeDefined();
});

it.each([
  ['the venue refuses pool access', 'authorization', 'Access denied'],
  ['the wallet has no covering holding', 'wallet', 'Your wallet needs one unlocked holding of at least 10 dCBTC.'],
] as const)('lets the trader try again under a new request ID when %s', async (_case, step, message) => {
  const { client, approve, review } = await reviewAuthorizableSwap();
  approve.mockImplementation(markThenApprove(() => new Promise(() => {})));
  if (step === 'authorization')
    client.swaps.loadSwapAuthorization.mockRejectedValueOnce(new DexClientError('http', message, { status: 403 }));
  else approve.mockRejectedValueOnce(new Error(message));
  fireEvent.click(review.getByRole('button', { name: 'Authorize swap' }));

  await screen.findByText(message);
  expect(sessionStorage.length).toBe(0);
  fireEvent.click(review.getByRole('button', { name: 'Authorize swap' }));
  await screen.findByText('Waiting for Canton to record your swap.');
  const requestIds = listRequestIds(approve);
  expect(requestIds).toHaveLength(step === 'wallet' ? 2 : 1);
  expect(new Set(requestIds).size).toBe(requestIds.length);
});

it.each([
  [
    'a Snap',
    'cip103',
    { snapSession: { wallet: createSnapWalletForTest(), isCurrent: () => true } },
    'Your party signs with a CIP-0103 wallet. Connect it to authorize the swap.',
  ],
  ['a CIP-0103 wallet', 'snap', undefined, 'Your party signs with the Snap wallet. Connect it to authorize the swap.'],
] as const)(
  'opens no wallet when %s is connected but the party signs with the other wallet',
  async (_case, registered, wallet, message) => {
    const { client, approve, review } = await reviewAuthorizableSwap({ registered, wallet });
    fireEvent.click(review.getByRole('button', { name: 'Authorize swap' }));

    await screen.findByText(message);
    expect(approve).not.toHaveBeenCalled();
    expect(client.swaps.prepareSnapSwap).not.toHaveBeenCalled();
    expect(sessionStorage.length).toBe(0);
  },
);

it('stops offering authorization once the signing window closes and gives a new review its own deadline', async () => {
  const { swap } = await openAuthorizableSwap();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], now: reviewTime });
  fireEvent.click(swap.getByRole('button', { name: 'Review swap' }));
  await act(() => vi.advanceTimersByTimeAsync(0));
  const review = within(screen.getByRole('group', { name: 'Review swap' }));
  const authorize = review.getByRole<HTMLButtonElement>('button', { name: 'Authorize swap' });
  expect(authorize.disabled).toBe(false);
  act(() => {
    vi.advanceTimersByTime(479_999);
  });
  expect(authorize.disabled).toBe(false);
  act(() => {
    vi.advanceTimersByTime(1);
  });
  expect(review.getByRole('alert').textContent).toBe('The signing window closed. Edit the swap to review new terms.');
  expect(authorize.disabled).toBe(true);

  fireEvent.click(review.getByRole('button', { name: 'Edit swap' }));
  fireEvent.click(screen.getByRole('button', { name: 'Review swap' }));
  await act(() => vi.advanceTimersByTimeAsync(0));
  const next = within(screen.getByRole('group', { name: 'Review swap' }));
  expect(next.getByText(new Date(reviewTime + 1_080_000).toLocaleString())).toBeDefined();
  expect(next.queryByRole('alert')).toBeNull();
  expect(next.getByRole<HTMLButtonElement>('button', { name: 'Authorize swap' }).disabled).toBe(false);
});

const confirmedSwapText =
  'Canton recorded your swap. View swap activity for its settlement and the amount you receive.';

/** Reviews 10 dCBTC for a party that signs with a Snap. The Snap signs with the registered key of the party. */
async function reviewSnapSwap(clockSkewMs = 0) {
  const snapWallet = createSnapWalletForTest();
  snapWallet.signSwap.mockResolvedValue({ signature: 'signature', fingerprint: signer.fingerprint });
  const reviewed = await reviewAuthorizableSwap({
    registered: 'snap',
    wallet: { snapSession: { wallet: snapWallet, isCurrent: () => true } },
    clockSkewMs,
  });
  return { ...reviewed, snapWallet };
}

const listPreparedRequestIds = (client: ReturnType<typeof createClientForTest>) =>
  client.swaps.prepareSnapSwap.mock.calls.map(([requestId]) => requestId);

it('signs the venue deadline with the chosen Snap key and sends the terms only when the trader authorizes', async () => {
  const { client, approve, snapWallet, review } = await reviewSnapSwap(3_600_000);
  const markedAtSubmit: (string | null)[] = [];
  client.swaps.submitSnapSwap.mockImplementation((requestId) => {
    markedAtSubmit.push(sessionStorage.getItem(pendingSwapKey('btc-pool')));
    return reportSwapStatus('confirmed')(requestId);
  });
  const keyIndex = review.getByRole('spinbutton', { name: 'Wallet key index' });
  const authorize = review.getByRole<HTMLButtonElement>('button', { name: 'Authorize swap' });
  fireEvent.change(keyIndex, { target: { value: '' } });
  expect(authorize.disabled).toBe(true);
  fireEvent.change(keyIndex, { target: { value: '3' } });
  expect(client.swaps.prepareSnapSwap).not.toHaveBeenCalled();
  fireEvent.click(authorize);

  await screen.findByText(confirmedSwapText);
  const [requestId = ''] = listPreparedRequestIds(client);
  const terms = {
    requestId,
    direction: 'BaseToQuote',
    amountIn: '10',
    minOut: '27.062335',
    settlementDeadline: reviewedDeadline,
  } as const;
  const input = { poolId: 'btc-pool', grantCid: 'grant', terms };
  const authorization = createSwapAuthorizationForTest('btc-pool', swapPartyId, 'snap');
  expect(client.swaps.prepareSnapSwap.mock.calls).toEqual([[requestId, input]]);
  expect(snapWallet.signSwap.mock.calls.map((call) => call.slice(0, 4))).toEqual([
    [createSnapSwapPreparationForTest(authorization, terms), input, swapPartyId, 3],
  ]);
  expect(snapWallet.signSwap.mock.calls.map((call) => call[5]?.())).toEqual([reviewTime]);
  expect(client.swaps.submitSnapSwap.mock.calls).toEqual([[requestId, 'grant', { signature: 'signature' }]]);
  expect(markedAtSubmit).toEqual([
    JSON.stringify({ requestId, grantCid: 'grant', settlementDeadline: reviewedDeadline }),
  ]);
  expect(sessionStorage.length).toBe(0);
  expect(approve).not.toHaveBeenCalled();
});

it.each([
  ['the trader rejects the signature in the Snap', 'rejection', 'You rejected the request in MetaMask.', 0],
  ['the Snap key belongs to another party', 'key', 'The Snap key at index 0 does not match your registered party.', 0],
  [
    'the venue rejects the Snap signature before Canton',
    'signature',
    'The signature does not match your party key.',
    1,
  ],
] as const)(
  'keeps no pending swap and lets the trader try again when %s',
  async (_case, failure, message, submissions) => {
    const { client, snapWallet, review } = await reviewSnapSwap();
    if (failure === 'rejection') snapWallet.signSwap.mockRejectedValueOnce(new WalletError('rejected', message));
    if (failure === 'key') snapWallet.signSwap.mockResolvedValueOnce({ signature: 'signature', fingerprint: 'other' });
    if (failure === 'signature')
      client.swaps.submitSnapSwap.mockRejectedValueOnce(
        new DexClientError('http', message, { status: 400, problem: { code: 'INVALID_PREPARATION_SIGNATURE' } }),
      );
    fireEvent.click(review.getByRole('button', { name: 'Authorize swap' }));

    await screen.findByText(message);
    expect(client.swaps.submitSnapSwap).toHaveBeenCalledTimes(submissions);
    expect(sessionStorage.length).toBe(0);
    fireEvent.click(review.getByRole('button', { name: 'Authorize swap' }));
    await screen.findByText('Waiting for Canton to record your swap.');
    expect(new Set(listPreparedRequestIds(client)).size).toBe(2);
  },
);

it('lets the trader authorize the same review again once a holding covers the amount', async () => {
  const { client, snapWallet, review } = await reviewSnapSwap();
  const message = 'This swap needs one available holding of at least 10 dCBTC';
  let holding = 5;
  client.swaps.prepareSnapSwap.mockImplementation((_requestId, { poolId, terms }) =>
    Number(terms.amountIn) > holding
      ? Promise.reject(new DexClientError('http', message, { status: 409 }))
      : Promise.resolve(
          createSnapSwapPreparationForTest(createSwapAuthorizationForTest(poolId, swapPartyId, 'snap'), terms),
        ),
  );
  const authorize = review.getByRole<HTMLButtonElement>('button', { name: 'Authorize swap' });
  fireEvent.click(authorize);

  await screen.findByText(message);
  expect({
    authorize: !authorize.disabled,
    activityLink: review.queryByRole('link', { name: 'View swap activity' }),
    activityHint: screen.queryByText(/Check swap activity/),
  }).toEqual({ authorize: true, activityLink: null, activityHint: null });
  expect(snapWallet.signSwap).not.toHaveBeenCalled();
  expect(client.swaps.submitSnapSwap).not.toHaveBeenCalled();
  expect(sessionStorage.length).toBe(0);
  holding = 10;
  fireEvent.click(authorize);

  await screen.findByText('Waiting for Canton to record your swap.');
  const prepared = client.swaps.prepareSnapSwap.mock.calls.map(([requestId, { terms }]) => ({
    requestId,
    terms: { ...terms, requestId: undefined },
  }));
  expect(new Set(prepared.map(({ requestId }) => requestId)).size).toBe(2);
  expect(new Set(prepared.map(({ terms }) => JSON.stringify(terms))).size).toBe(1);
  expect(snapWallet.signSwap).toHaveBeenCalledOnce();
  expect(client.swaps.submitSnapSwap).toHaveBeenCalledOnce();
});

it.each([
  ['a lost answer', new DexClientError('network', 'The venue is unreachable.')],
  ['an invalid response', new DexClientError('response', 'The venue returned an invalid swap status.')],
  ['a request timeout', new DexClientError('http', 'Request Timeout', { status: 408 })],
  [
    'a refusal that can follow the ledger submission',
    new DexClientError('http', 'Canton rejected the signed swap. Review a new quote.', { status: 409 }),
  ],
])('keeps a signed Snap swap pending after %s and checks it without a new signature', async (_case, failure) => {
  const { client, snapWallet, review } = await reviewSnapSwap();
  client.swaps.submitSnapSwap.mockRejectedValueOnce(failure);
  client.swaps.reconcileSwapRequest.mockImplementation(reportSwapStatus('confirmed'));
  fireEvent.click(review.getByRole('button', { name: 'Authorize swap' }));

  await screen.findByText('Waiting for Canton to record your swap.');
  expect(screen.getByText(failure.message)).toBeDefined();
  expect(
    screen.getByText(
      'Check status asks Canton about this swap. When Canton confirms that the request expired without a swap, you can review a new one.',
    ),
  ).toBeDefined();
  const [requestId = ''] = listPreparedRequestIds(client);
  expect(sessionStorage.getItem(pendingSwapKey('btc-pool'))).toBe(
    JSON.stringify({ requestId, grantCid: 'grant', settlementDeadline: reviewedDeadline }),
  );
  await clickButton('Check status');
  await screen.findByText(confirmedSwapText);
  expect(client.swaps.reconcileSwapRequest.mock.calls).toEqual([
    [requestId, { grantCid: 'grant', settlementDeadline: reviewedDeadline }],
  ]);
  expect(snapWallet.signSwap).toHaveBeenCalledOnce();
  expect(client.swaps.submitSnapSwap).toHaveBeenCalledOnce();
  expect(sessionStorage.length).toBe(0);
});

it('clears the error of a lost Snap submit once the automatic check finds the swap recorded', async () => {
  const { client, review } = await reviewSnapSwap();
  const failure = new DexClientError('network', 'The venue is unreachable.');
  client.swaps.submitSnapSwap.mockRejectedValueOnce(failure);
  client.swaps.reconcileSwapRequest.mockImplementation(reportSwapStatus('confirmed'));
  vi.useFakeTimers({
    toFake: ['Date', 'setTimeout', 'clearTimeout'],
    now: Date.now(),
    shouldAdvanceTime: true,
  });
  fireEvent.click(review.getByRole('button', { name: 'Authorize swap' }));
  await screen.findByText(failure.message);
  expect(client.swaps.reconcileSwapRequest).not.toHaveBeenCalled();

  await act(() => vi.advanceTimersByTimeAsync(2_100));
  await screen.findByText(confirmedSwapText);
  expect(client.swaps.reconcileSwapRequest).toHaveBeenCalledOnce();
  expect(screen.queryByText(failure.message)).toBeNull();
  expect(screen.queryByText('Swap request failed')).toBeNull();
});

it.each([
  ['confirmed', confirmedSwapText, 0],
  ['pending', 'Waiting for Canton to record your swap.', 1],
  ['expired', 'Canton recorded no swap for this request before its deadline. You can review a new swap.', 0],
] as const)(
  'shows the %s status that the venue reports at preparation without opening the Snap',
  async (outcome, text, stored) => {
    const { client, snapWallet, review } = await reviewSnapSwap();
    client.swaps.prepareSnapSwap.mockImplementation(reportSwapStatus(outcome));
    fireEvent.click(review.getByRole('button', { name: 'Authorize swap' }));

    await screen.findByText(text);
    expect(snapWallet.signSwap).not.toHaveBeenCalled();
    expect(client.swaps.submitSnapSwap).not.toHaveBeenCalled();
    expect(sessionStorage.length).toBe(stored);
  },
);

it.each([
  ['the review is withdrawn before the Snap dialog opens', 'before', 'review'],
  ['the review is withdrawn while the Snap dialog is open', 'during', 'review'],
  ['the wallet connection changes while the Snap dialog is open', 'during', 'wallet'],
  ['the review reaches its settlement deadline while the Snap dialog is open', 'during', 'deadline'],
] as const)('submits no Snap signature when %s', async (_case, timing, change) => {
  const { client, connection, snapWallet, review } = await reviewSnapSwap();
  // The adapter checks the transaction before its dialog, and the trader answers the dialog later.
  const wait = Promise.withResolvers<undefined>();
  let openedDialogs = 0;
  snapWallet.signSwap.mockImplementation(async (_preparation, _reviewed, _partyId, _keyIndex, onBeforeSignature) => {
    if (timing === 'before') await wait.promise;
    onBeforeSignature?.();
    openedDialogs += 1;
    if (timing === 'during') await wait.promise;
    return { signature: 'signature', fingerprint: signer.fingerprint };
  });
  fireEvent.click(review.getByRole('button', { name: 'Authorize swap' }));
  await waitFor(() => {
    expect(snapWallet.signSwap).toHaveBeenCalledOnce();
  });
  if (change === 'review') {
    client.swaps.loadSwapSnapshot.mockResolvedValueOnce(createSwapSnapshot('btc-pool', { quoteReserve: '330' }));
    fireEvent(document, new Event('visibilitychange'));
    await screen.findByText(/different reserves for the same pool state/i);
  } else if (change === 'wallet')
    act(() => {
      connection.setSnapshot({ snapSession: { wallet: createSnapWalletForTest(), isCurrent: () => true } });
    });
  else vi.advanceTimersByTime(Date.parse(reviewedDeadline) - reviewTime);
  await act(async () => {
    wait.resolve(undefined);
    await wait.promise;
  });

  await screen.findByText(
    change === 'wallet'
      ? 'The wallet connection changed. Review the swap again.'
      : 'The review of this swap is no longer valid. Review the swap again.',
  );
  expect(openedDialogs).toBe(timing === 'before' ? 0 : 1);
  expect(client.swaps.submitSnapSwap).not.toHaveBeenCalled();
  expect(sessionStorage.length).toBe(0);
});

it('resumes a pending swap after the deadline and checks it, waiting longer each time, until Canton records it', async () => {
  vi.useFakeTimers({
    toFake: ['Date', 'setTimeout', 'clearTimeout'],
    now: Date.parse('2026-12-09T12:00:00.000Z'),
    shouldAdvanceTime: true,
  });
  const markerKey = pendingSwapKey('gold-pool');
  sessionStorage.setItem(markerKey, JSON.stringify(pendingSwapIntent));
  const client = createClientForTest();
  client.pools.listPools.mockResolvedValue(pools);
  const cip103Wallet = createCip103WalletForTest({ reserve: vi.fn(), release: vi.fn() });
  const connection = createWalletConnectionForTest('trader');
  connection.setSnapshot({ cip103Wallet });
  vi.mocked(createWalletConnection).mockReturnValue(connection);
  const approve = vi.spyOn(await import('@canton-dex/client/wallets'), 'approveCip103Swap');
  renderPools(client);
  client.swaps.reconcileSwapRequest
    .mockRejectedValueOnce(new DexClientError('network', 'The venue is unreachable.'))
    .mockImplementationOnce(reportSwapStatus('pending'))
    .mockImplementationOnce(reportSwapStatus('confirmed'));
  fireEvent.click(await screen.findByRole('button', { name: 'View pool deXAU/cUSDC' }));
  expect(screen.getByText('Waiting for Canton to record your swap.')).toBeDefined();
  await waitFor(() => {
    expect(client.swaps.reconcileSwapRequest).toHaveBeenCalledOnce();
  });

  // The fake clock also follows real time, so each step leaves a margin before and after the next check.
  await act(() => vi.advanceTimersByTimeAsync(1_500));
  expect(client.swaps.reconcileSwapRequest).toHaveBeenCalledOnce();
  expect(screen.getByText('Waiting for Canton to record your swap.')).toBeDefined();
  expect(sessionStorage.getItem(markerKey)).toBe(JSON.stringify(pendingSwapIntent));
  await act(() => vi.advanceTimersByTimeAsync(600));
  expect(client.swaps.reconcileSwapRequest).toHaveBeenCalledTimes(2);
  expect(screen.queryByRole('button', { name: /^(Review|Authorize) swap$/ })).toBeNull();
  await act(() => vi.advanceTimersByTimeAsync(3_500));
  expect(client.swaps.reconcileSwapRequest).toHaveBeenCalledTimes(2);
  await act(() => vi.advanceTimersByTimeAsync(600));

  await screen.findByText(confirmedSwapText);
  expect(client.swaps.reconcileSwapRequest.mock.calls).toEqual(
    Array.from({ length: 3 }, () => [
      swapTerms.requestId,
      { grantCid: 'grant', settlementDeadline: swapTerms.settlementDeadline },
    ]),
  );
  expect(screen.queryByText('The venue is unreachable.')).toBeNull();
  expect(cip103Wallet.reserve).not.toHaveBeenCalled();
  expect(approve).not.toHaveBeenCalled();
  expect(client.swaps.loadSwapAuthorization).not.toHaveBeenCalled();
  expect(client.swaps.submitSnapSwap).not.toHaveBeenCalled();
  expect(sessionStorage.length).toBe(0);
});

it('shows the swap recorded when a check from an earlier visit to the pool answers first', async () => {
  sessionStorage.setItem(pendingSwapKey('btc-pool'), JSON.stringify(pendingSwapIntent));
  const client = createClientForTest();
  client.pools.listPools.mockResolvedValue(pools);
  type Status = Awaited<ReturnType<typeof client.swaps.reconcileSwapRequest>>;
  const earlier = Promise.withResolvers<Status>();
  const later = Promise.withResolvers<Status>();
  client.swaps.reconcileSwapRequest.mockReturnValueOnce(earlier.promise).mockReturnValueOnce(later.promise);
  renderPools(client);
  fireEvent.click(await screen.findByRole('button', { name: 'View pool dCBTC/cUSDC' }));
  await waitFor(() => {
    expect(client.swaps.reconcileSwapRequest).toHaveBeenCalledOnce();
  });
  fireEvent.click(screen.getByRole('button', { name: 'All pools' }));
  fireEvent.click(await screen.findByRole('button', { name: 'View pool dCBTC/cUSDC' }));
  await waitFor(() => {
    expect(client.swaps.reconcileSwapRequest).toHaveBeenCalledTimes(2);
  });

  const confirmed = { outcome: 'confirmed', requestId: pendingSwapIntent.requestId } as const;
  await act(async () => {
    earlier.resolve(confirmed);
    await earlier.promise;
  });
  await act(async () => {
    later.resolve(confirmed);
    await later.promise;
  });
  expect(await screen.findByText(confirmedSwapText)).toBeDefined();
  expect(screen.queryByRole('button', { name: 'Review swap' })).toBeNull();
  expect(sessionStorage.length).toBe(0);
});

it('starts checking a pending swap only once the wallet answered the approval', async () => {
  const { client, approve, review } = await reviewAuthorizableSwap();
  const approval = Promise.withResolvers<undefined>();
  approve.mockImplementation(markThenApprove(() => approval.promise));
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'], now: Date.now() });
  fireEvent.click(review.getByRole('button', { name: 'Authorize swap' }));
  await act(() => vi.advanceTimersByTimeAsync(0));
  expect(screen.getByText('Waiting for Canton to record your swap.')).toBeDefined();
  await act(() => vi.advanceTimersByTimeAsync(60_000));
  expect(client.swaps.reconcileSwapRequest).not.toHaveBeenCalled();

  await act(async () => {
    approval.resolve(undefined);
    await vi.advanceTimersByTimeAsync(0);
  });
  expect(client.swaps.reconcileSwapRequest).toHaveBeenCalledOnce();
  await act(() => vi.advanceTimersByTimeAsync(1_999));
  expect(client.swaps.reconcileSwapRequest).toHaveBeenCalledOnce();
  await act(() => vi.advanceTimersByTimeAsync(1));
  expect(client.swaps.reconcileSwapRequest).toHaveBeenCalledTimes(2);
});

it('pauses the checks of a pending swap while the tab is hidden and checks at once when it shows', async () => {
  sessionStorage.setItem(pendingSwapKey('btc-pool'), JSON.stringify(pendingSwapIntent));
  const client = createClientForTest();
  client.pools.listPools.mockResolvedValue(pools);
  client.swaps.reconcileSwapRequest.mockImplementation(reportSwapStatus('pending'));
  renderPools(client);
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
  fireEvent.click(await screen.findByRole('button', { name: 'View pool dCBTC/cUSDC' }));
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'], now: Date.parse('2026-12-09T12:00:00.000Z') });
  await act(() => vi.advanceTimersByTimeAsync(60_000));
  expect(client.swaps.reconcileSwapRequest).not.toHaveBeenCalled();

  hidden.mockReturnValue(false);
  client.swaps.reconcileSwapRequest.mockImplementationOnce(reportSwapStatus('confirmed'));
  await act(async () => {
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(0);
  });
  expect(client.swaps.reconcileSwapRequest).toHaveBeenCalledOnce();
  expect(screen.getByText(confirmedSwapText)).toBeDefined();
  hidden.mockRestore();
});

it('releases a restored swap when the reconnected Gateway reports its rejection', async () => {
  const key = pendingSwapKey('btc-pool');
  sessionStorage.setItem(key, JSON.stringify(pendingSwapIntent));
  const client = createClientForTest();
  client.pools.listPools.mockResolvedValue(pools);
  client.swaps.reconcileSwapRequest.mockImplementation(reportSwapStatus('pending'));
  const connection = createWalletConnectionForTest('trader');
  vi.mocked(createWalletConnection).mockReturnValue(connection);
  renderPools(client);
  await clickButton('View pool dCBTC/cUSDC');
  await screen.findByText('Waiting for Canton to record your swap.');
  const cip103Wallet = createCip103WalletForTest();
  act(() => {
    connection.setSnapshot({ cip103Wallet });
  });
  expect(cip103Wallet.watchRejection).toHaveBeenCalledWith(pendingSwapIntent.requestId, expect.any(Function));
  act(() => cip103Wallet.watchRejection.mock.lastCall?.[1]());
  await screen.findByRole('form', { name: 'Swap' });
  expect(sessionStorage.getItem(key)).toBeNull();
  expect(client.swaps.loadSwapAuthorization).not.toHaveBeenCalled();
});

it('checks a restored swap at once and offers a new review once the venue reports it expired without a record', async () => {
  sessionStorage.setItem(pendingSwapKey('btc-pool'), JSON.stringify(pendingSwapIntent));
  const client = createClientForTest();
  client.pools.listPools.mockResolvedValue(pools);
  renderPools(client);
  client.swaps.reconcileSwapRequest.mockImplementation(reportSwapStatus('expired'));
  fireEvent.click(await screen.findByRole('button', { name: 'View pool dCBTC/cUSDC' }));

  await screen.findByText('Canton recorded no swap for this request before its deadline. You can review a new swap.');
  expect(screen.queryByText(/Swap request recorded/)).toBeNull();
  expect(sessionStorage.length).toBe(0);
  await clickButton('New swap');
  expect(screen.getByRole('heading', { name: 'Swap' })).toBe(document.activeElement);
  expect(screen.getByRole('form', { name: 'Swap' })).toBeDefined();
});

describe('seed suggestions', () => {
  const dvv = 'dvv';
  const createReservePool = (baseSymbol: string, quoteSymbol: string, baseReserve: string, quoteReserve: string) => ({
    ...createPoolForTest(`${baseSymbol}-${quoteSymbol}`, baseSymbol),
    quoteSymbol,
    reserves: { baseReserve, quoteReserve, lpTokenSupply: '1', lockedSupply: '1' },
  });
  const pools = [
    createReservePool('dCBTC', 'cUSDC', '10', '1000000'),
    createReservePool('cUSDC', 'deXAU', '1000000', '250'),
    createReservePool('TINY', 'cUSDC', '5', '1'),
    { ...createReservePool('ETH', 'cUSDC', '5', '10000'), reserves: null },
  ];
  const instrument = (id: string, admin = dvv) => ({ admin, id });

  it.each([
    ['a tenth of the largest reserve', 'cUSDC', 6, '100000'],
    ['nothing below one step of the token', 'TINY', 0, undefined],
    ['nothing for a pool without state', 'ETH', 6, undefined],
  ])('suggests %s', (_label, token, decimals, amount) => {
    expect(findSuggestedSeedAmount(pools, instrument(token), decimals)).toBe(amount);
  });

  it('prices a new pair through a token both pools share, in either order', () => {
    const price = findImpliedPrice(pools, instrument('dCBTC'), instrument('deXAU'));
    expect(price?.through).toEqual(instrument('cUSDC'));
    if (!price) throw new Error('Expected a price');
    expect(toImpliedQuoteAmount('0.1', price, 6)).toBe('2.5');
    expect(toImpliedQuoteAmount('0.0000001', price, 0)).toBeUndefined();
    expect(findImpliedPrice(pools, instrument('dCBTC'), instrument('ETH'))).toBeUndefined();
  });

  it('tells apart tokens with the same ID from another registry', () => {
    const foreign = [
      createReservePool('dCBTC', 'cUSDC', '10', '1000000'),
      { ...createReservePool('cUSDC', 'deXAU', '1000000', '250'), quoteAdmin: 'other' },
      { ...createReservePool('dCBTC', 'cUSDC', '1', '1'), quoteAdmin: 'other' },
    ];
    expect(findImpliedPrice(foreign, instrument('dCBTC'), instrument('deXAU'))).toBeUndefined();
    expect(findSuggestedSeedAmount(foreign, instrument('deXAU', 'other'), 6)).toBe('25');
    expect(findSuggestedSeedAmount(foreign, instrument('deXAU'), 6)).toBeUndefined();
  });
});

describe('trader summary figures', () => {
  it.each([
    ['4000', '4,000.00'],
    ['1980456.82', '1,980,456.82'],
    ['98032.7149', '98,032.71'],
    ['0.0012345', '0.001235'],
    ['0', '0.00'],
  ])('shows %s as %s', (amount, shown) => {
    expect(formatSummaryAmount(amount, { padWhole: true })).toBe(shown);
  });

  it.each([
    [30, '0.30%'],
    [5, '0.05%'],
    [100, '1.00%'],
  ])('shows a fee of %i bps as %s', (bps, shown) => {
    expect(formatBasisPoints(bps, { padFraction: true })).toBe(shown);
  });

  it.each([
    ['0.25', '25%'],
    ['0.0415335463', '≈ 4.1533%'],
    ['0.0000009999', '<0.0001%'],
  ])('shows a pool share of %s as %s', (share, shown) => {
    expect(formatPoolShare(share)).toBe(shown);
  });

  it('values a redemption exactly in the quote token, also at a spot price beyond ten decimal places', () => {
    expect([
      toQuoteValue({ baseAmount: '0.001', quoteAmount: '99.5' }, '100000.1234567891'),
      toQuoteValue({ baseAmount: '3', quoteAmount: '0' }, '0.012345678901'),
    ]).toEqual(['199.5001234567891', '0.037037036703']);
  });
});

describe('time left before a deadline', () => {
  it.each([
    ['a day', 86_340_000, '23 h 59 min'],
    ['minutes', 330_000, '5 min'],
    ['seconds', 44_100, '45 s'],
    ['a passed deadline', -1_000, '0 s'],
  ])('shows %s in its largest units', (_label, timeLeftMs, text) => {
    expect(formatTimeLeft(timeLeftMs)).toBe(text);
  });
});

describe('pool proposals', () => {
  const venue = {
    operator: 'operator::venue',
    dvv: 'dvv::venue',
    factoryCid: 'factory',
    registryCid: 'registry',
    settlementDeadline: new Date(Date.now() + 900_000).toISOString(),
  };
  const base = { admin: venue.dvv, id: 'dCBTC', decimals: 6 };
  const quote = { admin: venue.dvv, id: 'deXAU', decimals: 6 };
  const options: PoolProposalOptions = {
    ...venue,
    reviewUntilMs: Date.now() + 795_000,
    tokens: [base, quote],
  };
  const terms: PoolProposalTerms = {
    ...venue,
    base: { ...base, amount: '0.1' },
    quote: { ...quote, amount: '2.5' },
    feeBps: 30,
  };

  /** Chooses through the form's native select, which the token picker keeps for autofill and form data. */
  function chooseToken(side: 'Base' | 'Quote', id: string) {
    const select = document.querySelector<HTMLSelectElement>(`select[name="${side}"]`);
    if (!select) throw new Error(`Expected the ${side} token select`);
    fireEvent.change(select, { target: { value: id } });
  }

  /** Renders the DVV's pools with its tabs in the page, where the header bar shows them. */
  const renderDvvPools = (client: ReturnType<typeof createClientForTest>) =>
    render(<VenuePools client={client} role="DVV" navSlot={document.body} />);

  /** Finds the row of the listed pool proposal of `pair`. */
  async function findProposalRow(pair = 'dCBTC/deXAU') {
    const row = (await screen.findByRole('button', { name: `Details for pool proposal ${pair}` })).closest('tr');
    if (!row) throw new Error(`Expected the row of ${pair}`);
    return within(row);
  }

  /** Opens the details of the listed pool proposal of `pair` and returns them. */
  async function openProposal(pair = 'dCBTC/deXAU') {
    fireEvent.click(await screen.findByRole('button', { name: `Details for pool proposal ${pair}` }));
    return within(screen.getByRole('dialog', { name: `Pool proposal ${pair}` }));
  }

  async function reviewPair() {
    const client = createClientForTest();
    client.pools.listPools.mockResolvedValue([]);
    client.admin.loadPoolProposalOptions.mockResolvedValue(options);
    client.admin.reviewPoolProposal.mockResolvedValue({ requestId: 'review' });
    const view = render(<VenuePools client={client} role="OPERATOR" />);
    await clickButton('New pool');
    await enterPair();
    return { client, view };
  }

  /** Enters the seed of the pair in the open new pool form and reviews its terms. */
  async function enterPair() {
    await screen.findByRole('combobox', { name: 'Base token' });
    chooseToken('Base', base.id);
    chooseToken('Quote', quote.id);
    fireEvent.change(screen.getByLabelText('Base amount for seed'), { target: { value: terms.base.amount } });
    fireEvent.change(screen.getByLabelText('Quote amount for seed'), { target: { value: terms.quote.amount } });
    await clickButton('Review terms');
  }

  it('reviews the seed without saving a proposal', async () => {
    const { client } = await reviewPair();
    expect(client.admin.reviewPoolProposal).toHaveBeenCalledExactlyOnceWith(expect.any(String), terms);
    await screen.findByText('25 deXAU per dCBTC');
    expect(screen.getByText(/locked permanently.*no LP tokens/)).toBeDefined();
    expect(screen.getByText(venue.operator)).toBeDefined();
    expect(screen.getByText('30 bps (0.3% of each swap)')).toBeDefined();
    expect(document.querySelector('time')?.dateTime).toBe(venue.settlementDeadline);
    await clickButton('Cancel');
    expect(screen.queryByText('25 deXAU per dCBTC')).toBeNull();
    expect(client.admin.authorizePoolProposal).not.toHaveBeenCalled();
  });

  it('ignores a double click and retries the same authorization after a lost response', async () => {
    const { client } = await reviewPair();
    const { authorizePoolProposal, listPoolProposals } = client.admin;
    authorizePoolProposal.mockRejectedValueOnce(new Error('Response lost')).mockResolvedValue({ requestId: 'review' });
    const confirm = await screen.findByRole('button', { name: 'Fund and propose' });
    fireEvent.click(confirm);
    fireEvent.click(confirm);
    await screen.findByText(/Response lost/);
    expect(authorizePoolProposal).toHaveBeenCalledExactlyOnceWith('review', terms);

    listPoolProposals.mockResolvedValue([{ ...terms, requestId: 'review', status: 'PENDING', seed: null }]);
    await clickButton('Fund and propose');
    await (await findProposalRow()).findByText('Awaiting the DVV');
    expect(authorizePoolProposal).toHaveBeenLastCalledWith('review', terms);
    expect(screen.queryByRole('button', { name: 'Fund and propose' })).toBeNull();
  });

  it('lists an unpublished proposal after a lost response, without another authorization', async () => {
    const { client } = await reviewPair();
    const { authorizePoolProposal, listPoolProposals } = client.admin;
    authorizePoolProposal.mockRejectedValueOnce(new Error('Awaiting ledger verification'));
    listPoolProposals.mockResolvedValue([{ ...terms, requestId: 'review', status: 'UNPUBLISHED', seed: null }]);
    await clickButton('Fund and propose');
    await (await findProposalRow()).findByText('Not published yet');
    await waitFor(() => {
      expect(screen.queryByRole('button', { name: 'Fund and propose' })).toBeNull();
    });
    const details = await openProposal();
    expect(details.getByText(/Canton has not confirmed.*recover the seed after the deadline/)).toBeDefined();
    expect(details.getByText('review')).toBeDefined();
    expect(authorizePoolProposal).toHaveBeenCalledOnce();
  });

  it('requires another review after editing and rejects amounts beyond the token precision', async () => {
    const { client } = await reviewPair();
    await clickButton('Edit terms');
    expect(screen.queryByRole('button', { name: 'Fund and propose' })).toBeNull();
    client.admin.loadPoolProposalOptions.mockClear();
    fireEvent.change(screen.getByLabelText('Base amount for seed'), { target: { value: '0.0000001' } });
    await clickButton('Review terms');
    expect(screen.getByRole('alert').textContent).toContain('6 decimal places');
    expect(client.admin.reviewPoolProposal).toHaveBeenCalledOnce();
    expect(client.admin.loadPoolProposalOptions).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText('Base amount for seed'), { target: { value: '100000000000' } });
    await clickButton('Review terms');
    await screen.findByText('<0.0000000001 deXAU per dCBTC');
  });

  it('shows a published proposal after a lost reply without another authorization', async () => {
    const { client } = await reviewPair();
    client.admin.authorizePoolProposal.mockRejectedValueOnce(new Error('Response lost'));
    client.admin.listPoolProposals.mockResolvedValue([
      { ...terms, requestId: 'review', status: 'PENDING', seed: null },
    ]);
    await clickButton('Fund and propose');
    await (await findProposalRow()).findByText('Awaiting the DVV');
    await waitFor(() => {
      expect(screen.queryByRole('button', { name: 'Fund and propose' })).toBeNull();
    });
    expect(client.admin.authorizePoolProposal).toHaveBeenCalledOnce();
  });

  const seedState = { base: 'locked', quote: 'locked', recoverAfterMs: 60_000, canRecover: true } as const;
  const expired = {
    ...terms,
    requestId: 'expired',
    settlementDeadline: new Date(0).toISOString(),
    status: 'EXPIRED',
    seed: seedState,
  } as const;

  it.each([
    ['the proposal refresh fails', true],
    ['the proposals refresh', false],
  ] as const)('preserves the pending seed recovery and its error when %s', async (_, fails) => {
    const client = createClientForTest();
    const { listPoolProposals, recoverPoolSeed } = client.admin;
    const recovery = Promise.withResolvers<{ requestId: string }>();
    client.pools.listPools.mockResolvedValue([]);
    if (fails) listPoolProposals.mockResolvedValueOnce([expired]).mockRejectedValue(new Error('Refresh failed'));
    else listPoolProposals.mockResolvedValue([expired]);
    recoverPoolSeed.mockReturnValueOnce(recovery.promise);
    render(<VenuePools client={client} role="OPERATOR" />);
    await selectTab('Pool proposals');
    fireEvent.click((await openProposal()).getByRole('button', { name: 'Recover deXAU' }));
    fireEvent(document, new Event('visibilitychange'));
    if (fails) await screen.findByText(/Refresh failed/);
    else
      await waitFor(() => {
        expect(listPoolProposals).toHaveBeenCalledTimes(2);
      });
    closeRequestDetails();
    const recover = (await openProposal()).getByRole<HTMLButtonElement>('button', { name: 'Recover deXAU' });
    expect(recover.disabled).toBe(true);
    fireEvent.click(recover);
    expect(recoverPoolSeed).toHaveBeenCalledOnce();
    await act(async () => {
      recovery.reject(new Error('Recovery failed'));
      await recovery.promise.catch(() => undefined);
    });
    await screen.findByText(/Recovery failed/);
  });

  it('recovers each seed separately from closing the expired proposal', async () => {
    const client = createClientForTest();
    const { listPoolProposals, recoverPoolSeed, withdrawPoolProposal } = client.admin;
    const { requestId } = expired;
    client.pools.listPools.mockResolvedValue([]);
    const withdrawn = { ...expired, status: 'WITHDRAWN' } as const;
    listPoolProposals
      .mockResolvedValueOnce([{ ...withdrawn, seed: { ...seedState, canRecover: false } }])
      .mockResolvedValueOnce([expired])
      .mockResolvedValueOnce([withdrawn])
      .mockResolvedValue([{ ...withdrawn, seed: { ...seedState, quote: 'recovered' } }]);
    withdrawPoolProposal.mockResolvedValue({ requestId });
    recoverPoolSeed.mockRejectedValueOnce(new Error('Response lost'));
    render(<VenuePools client={client} role="OPERATOR" />);
    await selectTab('Pool proposals');
    await (await openProposal()).findByText(/Recovery opens after/);
    expect(screen.queryByRole('button', { name: /Recover |Withdraw proposal/ })).toBeNull();
    fireEvent(document, new Event('visibilitychange'));
    await clickButton('Withdraw proposal');
    expect(withdrawPoolProposal).toHaveBeenCalledExactlyOnceWith(requestId);
    expect(recoverPoolSeed).not.toHaveBeenCalled();
    await waitFor(() => {
      expect(screen.queryByRole('button', { name: 'Withdraw proposal' })).toBeNull();
    });
    const recover = await screen.findByRole('button', { name: 'Recover deXAU' });
    fireEvent.click(recover);
    fireEvent.click(recover);
    await screen.findByText('2.5 deXAU · Recovered');
    expect(screen.queryByRole('button', { name: 'Recover deXAU' })).toBeNull();
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Recover dCBTC' }).disabled).toBe(false);
    expect(screen.queryByText(/Response lost/)).toBeNull();
    expect(recoverPoolSeed).toHaveBeenCalledExactlyOnceWith(requestId, { side: 'quote' });
  });

  it('suggests seed amounts from the pools that trade both tokens', async () => {
    const client = createClientForTest();
    const createReservePool = (baseSymbol: string, baseReserve: string) => ({
      ...createPoolForTest(baseSymbol, baseSymbol),
      baseAdmin: venue.dvv,
      quoteAdmin: venue.dvv,
      reserves: { baseReserve, quoteReserve: '1000000', lpTokenSupply: '1', lockedSupply: '1' },
    });
    client.pools.listPools.mockResolvedValue([createReservePool(base.id, '10'), createReservePool(quote.id, '250')]);
    client.admin.loadPoolProposalOptions.mockResolvedValue(options);
    render(<VenuePools client={client} role="OPERATOR" />);
    await clickButton('New pool');
    await screen.findByRole('combobox', { name: 'Base token' });
    chooseToken('Base', base.id);
    chooseToken('Quote', quote.id);
    await clickButton(`Use 1 ${base.id}`);
    expect(screen.getByLabelText<HTMLInputElement>('Base amount for seed').value).toBe('1');
    expect(screen.getByText(/prices dCBTC at 25 deXAU through its cUSDC pools/)).toBeDefined();
    fireEvent.change(screen.getByLabelText('Quote amount for seed'), { target: { value: '2,5' } });
    await clickButton(`Use 25 ${quote.id}`);
    expect(screen.getByLabelText<HTMLInputElement>('Quote amount for seed').value).toBe('25');
    expect(screen.queryByRole('button', { name: /^Use / })).toBeNull();
  });

  /** Searches the listed pool proposals for `text`. */
  function searchProposals(text: string) {
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search proposals' }), { target: { value: text } });
    fireEvent.submit(screen.getByRole('search', { name: 'Pool proposals' }));
  }

  /** The text of each cell of each listed proposal, up to its status. */
  const listProposalCells = (table: BoundFunctions<typeof queries>) =>
    table
      .getAllByRole('row')
      .slice(1)
      .map((row) =>
        within(row)
          .getAllByRole('cell')
          .slice(0, 5)
          .map(({ textContent }) => textContent),
      );

  it('lists each proposal with its seed, opening price, fee, status and deadline, and searches the loaded ones', async () => {
    const client = createClientForTest();
    const { listPoolProposals } = client.admin;
    const gold = { ...terms, base: { ...quote, amount: '1' }, quote: { ...base, amount: '12500.25' }, feeBps: 5 };
    client.pools.listPools.mockResolvedValue([]);
    listPoolProposals.mockResolvedValue([
      { ...terms, requestId: 'proposal-a', status: 'PENDING', seed: null },
      { ...gold, requestId: 'proposal-b', status: 'CREATED', seed: null },
    ]);
    render(<VenuePools client={client} role="OPERATOR" />);
    await screen.findByText('No delegated pools.');
    expect(listPoolProposals).not.toHaveBeenCalled();
    await selectTab('Pool proposals');
    const table = within(await screen.findByRole('table', { name: 'Pool proposals' }));
    expect(table.getAllByRole('columnheader').map(({ textContent }) => textContent)).toEqual([
      'Pool',
      'Initial liquidity',
      'Opening price',
      'Swap fee',
      'Status',
      'Seed deadline',
      'Details',
    ]);
    expect(listProposalCells(table)).toEqual([
      ['dCBTC/deXAU', '0.1 dCBTC2.5 deXAU', '25 deXAUper dCBTC', '0.30%', 'Awaiting the DVV'],
      ['deXAU/dCBTC', '1 deXAU12,500.25 dCBTC', '12,500.25 dCBTCper deXAU', '0.05%', 'Pool created'],
    ]);
    expect([...document.querySelectorAll<HTMLTimeElement>('td time')].map(({ dateTime }) => dateTime)).toEqual([
      venue.settlementDeadline,
      venue.settlementDeadline,
    ]);
    expect(screen.getByText('2 proposals loaded')).toBeDefined();

    searchProposals(' CREATED ');
    expect(listProposalCells(table).map(([pair]) => pair)).toEqual(['deXAU/dCBTC']);
    expect(screen.getByText('1 of 2 proposals')).toBeDefined();
    searchProposals('proposal-a');
    expect(listProposalCells(table).map(([pair]) => pair)).toEqual(['dCBTC/deXAU']);
    searchProposals('unknown');
    expect(table.getByText('No matching proposals.')).toBeDefined();
    searchProposals('');
    expect(screen.getByText('2 proposals loaded')).toBeDefined();
    expect(listPoolProposals).toHaveBeenCalledOnce();

    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => {
      expect(listPoolProposals).toHaveBeenCalledTimes(2);
    });
    fireEvent.click(table.getByRole('cell', { name: '0.05%' }));
    const details = within(screen.getByRole('dialog', { name: 'Pool proposal deXAU/dCBTC' }));
    expect(details.getByText('Pool created')).toBeDefined();
    expect(details.getByText('proposal-b')).toBeDefined();
    expect(details.getByText('1 deXAU')).toBeDefined();
    expect(details.getByText('12500.25 dCBTC per deXAU')).toBeDefined();
    expect(details.getByText('5 bps (0.05% of each swap)')).toBeDefined();
  });

  it.each([
    ['Canton funds it', false],
    ['the list shows it after a lost response', true],
  ] as const)('clears an applied search once a new proposal ends because %s, but not on Cancel', async (_, lost) => {
    const client = createClientForTest();
    const { listPoolProposals, authorizePoolProposal } = client.admin;
    client.pools.listPools.mockResolvedValue([]);
    client.admin.loadPoolProposalOptions.mockResolvedValue(options);
    client.admin.reviewPoolProposal.mockResolvedValue({ requestId: 'review' });
    listPoolProposals.mockResolvedValue([]);
    if (lost) authorizePoolProposal.mockRejectedValue(new Error('Response lost'));
    else authorizePoolProposal.mockResolvedValue({ requestId: 'review' });
    render(<VenuePools client={client} role="OPERATOR" />);
    await selectTab('Pool proposals');
    await screen.findByText('No pool proposals yet.');
    searchProposals('unknown');
    const searchField = screen.getByRole<HTMLInputElement>('searchbox', { name: 'Search proposals' });

    await clickButton('New pool');
    await clickButton('Cancel');
    expect(searchField.value).toBe('unknown');
    expect(screen.getByText('No matching proposals.')).toBeDefined();

    await clickButton('New pool');
    await enterPair();
    listPoolProposals.mockResolvedValue([{ ...terms, requestId: 'review', status: 'PENDING', seed: null }]);
    await clickButton('Fund and propose');
    await (await findProposalRow()).findByText('Awaiting the DVV');
    expect(screen.getByRole<HTMLInputElement>('searchbox', { name: 'Search proposals' }).value).toBe('');
    expect(screen.getByText('1 proposal loaded')).toBeDefined();
    expect(authorizePoolProposal).toHaveBeenCalledOnce();
  });

  it('hides the operator’s proposals and their details after a refused read until a read succeeds', async () => {
    const client = createClientForTest();
    client.pools.listPools.mockResolvedValue([]);
    client.admin.listPoolProposals
      .mockResolvedValueOnce([{ ...terms, requestId: 'proposal', status: 'PENDING', seed: null }])
      .mockRejectedValueOnce(new DexClientError('http', 'Forbidden', { status: 403 }))
      .mockRejectedValueOnce(new DexClientError('http', 'The venue is down', { status: 503 }))
      .mockResolvedValue([{ ...terms, requestId: 'proposal', status: 'PENDING', seed: null }]);
    render(<VenuePools client={client} role="OPERATOR" />);
    await selectTab('Pool proposals');
    expect((await openProposal()).getByText('proposal')).toBeDefined();
    fireEvent(document, new Event('visibilitychange'));
    await screen.findByText(/Forbidden/);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByRole('table', { name: 'Pool proposals' })).toBeNull();
    expect(screen.queryByText(/proposals? loaded/)).toBeNull();
    fireEvent(document, new Event('visibilitychange'));
    await screen.findByText(/The venue is down/);
    expect(screen.queryByRole('table', { name: 'Pool proposals' })).toBeNull();
    fireEvent(document, new Event('visibilitychange'));
    await findProposalRow();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('keeps the form editable when the pair is taken', async () => {
    const { client } = await reviewPair();
    await clickButton('Edit terms');
    client.admin.reviewPoolProposal.mockRejectedValue(new Error('Pair unavailable'));
    await clickButton('Review terms');
    await screen.findByText(/Pair unavailable/);
    expect(screen.getByLabelText<HTMLInputElement>('Base amount for seed').value).toBe('0.1');
  });

  it('closes the review window before settlement', async () => {
    const { client, view } = await reviewPair();
    vi.useFakeTimers({ toFake: ['Date'], now: options.reviewUntilMs });
    view.rerender(<VenuePools client={client} role="OPERATOR" />);
    expect(screen.getByText(/review window has closed/)).toBeDefined();
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Fund and propose' }).disabled).toBe(true);
  });

  it('shows the recorded status even after the settlement deadline', async () => {
    const client = createClientForTest();
    client.pools.listPools.mockResolvedValue([]);
    client.admin.listPoolProposals.mockResolvedValue([
      {
        ...terms,
        requestId: 'proposal',
        status: 'EXPIRED',
        settlementDeadline: '2000-01-01T00:00:00.000Z',
        seed: null,
      },
    ]);
    render(<VenuePools client={client} role="OPERATOR" />);
    await selectTab('Pool proposals');
    await (await findProposalRow()).findByText('Expired');
  });

  const proposal = {
    ...terms,
    proposalCid: 'proposal-cid',
    requestId: 'proposal',
    reviewId: 'review-id',
    reviewUntilMs: options.reviewUntilMs,
    provider: 'provider::venue',
  };
  const decision = { proposalCid: proposal.proposalCid, reviewId: proposal.reviewId };

  it('opens the DVV on its read-only pools and reads the proposals only while their tab shows', async () => {
    const client = createClientForTest();
    const { listPoolProposalReviews } = client.governance;
    client.pools.listPools.mockResolvedValue([valuedGoldPool]);
    listPoolProposalReviews.mockResolvedValue([
      proposal,
      { ...proposal, proposalCid: 'other-cid', requestId: 'other', provider: 'other::venue' },
    ]);
    renderDvvPools(client);
    const card = within(await screen.findByRole('group', { name: valuedGoldPool.name }));
    expect(card.getByText('1 deXAU = 4,000.00 cUSDC')).toBeDefined();
    expect(card.getByText('Running')).toBeDefined();
    expect(card.getAllByRole('definition').map(({ textContent }) => textContent)).toEqual([
      '2,000,000.00 cUSDC',
      '250 deXAU',
      '1,000,000 cUSDC',
    ]);
    expect(screen.getByRole('button', { name: 'Pools' }).getAttribute('aria-current')).toBe('page');
    expect(screen.queryByRole('button', { name: /View pool|Pause pool|New pool/ })).toBeNull();
    expect(listPoolProposalReviews).not.toHaveBeenCalled();

    await clickButton('Pool proposals');
    await screen.findByText('2 proposals loaded');
    expect(screen.queryByRole('group', { name: valuedGoldPool.name })).toBeNull();
    searchProposals('OTHER-CID');
    const table = within(screen.getByRole('table', { name: 'Pool proposals' }));
    expect(listProposalCells(table)).toEqual([
      ['dCBTC/deXAU', '0.1 dCBTC2.5 deXAU', '25 deXAUper dCBTC', '0.30%', 'Pending'],
    ]);
    expect(screen.getByText('1 of 2 proposals')).toBeDefined();

    await clickButton('Pools');
    fireEvent(document, new Event('visibilitychange'));
    expect(listPoolProposalReviews).toHaveBeenCalledOnce();
    await clickButton('Pool proposals');
    await waitFor(() => {
      expect(listPoolProposalReviews).toHaveBeenCalledTimes(2);
    });
  });

  it('shows each proposal as pending, read only or review closed, and closes a review on the local clock', async () => {
    vi.useFakeTimers();
    const nowMs = Date.now();
    const client = createClientForTest();
    const { listPoolProposalReviews, acceptPoolProposal } = client.governance;
    client.pools.listPools.mockResolvedValue([]);
    listPoolProposalReviews.mockResolvedValue([
      { ...proposal, reviewUntilMs: nowMs + 30_000 },
      { ...proposal, proposalCid: 'read-only-cid', reviewId: null, reviewUntilMs: nowMs + 45_000 },
      { ...proposal, proposalCid: 'closed-cid', reviewUntilMs: nowMs - 1 },
    ]);
    renderDvvPools(client);
    fireEvent.click(screen.getByRole('button', { name: 'Pool proposals' }));
    await act(async () => {});
    const table = within(screen.getByRole('table', { name: 'Pool proposals' }));
    const listStatuses = () => listProposalCells(table).map((cells) => cells[4]);
    expect(listStatuses()).toEqual(['Pending', 'Read only', 'Review closed']);
    searchProposals('read only');
    expect(listStatuses()).toEqual(['Read only']);
    searchProposals('');

    const [pending, readOnly] = screen.getAllByRole('button', { name: 'Details for pool proposal dCBTC/deXAU' });
    fireEvent.click(readOnly as HTMLElement);
    expect(within(screen.getByRole('dialog')).getByText(/^Read only\. A decision is unavailable/)).toBeDefined();
    closeRequestDetails();
    fireEvent.click(pending as HTMLElement);
    const details = within(screen.getByRole('dialog'));
    fireEvent.click(details.getByRole('button', { name: 'Review proposal' }));
    expect(details.getByText('30 s left to decide.')).toBeDefined();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });
    expect(details.getByText('Review closed')).toBeDefined();
    expect(details.getByText(/review window has closed/)).toBeDefined();
    expect(details.queryByRole('button', { name: 'Accept and create pool' })).toBeNull();
    closeRequestDetails();
    expect(listStatuses()).toEqual(['Review closed', 'Read only', 'Review closed']);
    expect(document.querySelector<HTMLTimeElement>('td time')?.dateTime).toBe(venue.settlementDeadline);
    expect(listPoolProposalReviews).toHaveBeenCalledOnce();
    expect(acceptPoolProposal).not.toHaveBeenCalled();
  });

  it('hides the DVV’s proposals, details and review after a refused read until a read succeeds', async () => {
    const client = createClientForTest();
    client.pools.listPools.mockResolvedValue([]);
    client.governance.listPoolProposalReviews
      .mockResolvedValueOnce([proposal])
      .mockRejectedValueOnce(new DexClientError('http', 'Session expired', { status: 401 }))
      .mockRejectedValueOnce(new DexClientError('http', 'The venue is down', { status: 503 }))
      .mockResolvedValue([proposal]);
    renderDvvPools(client);
    await clickButton('Pool proposals');
    fireEvent.click((await openProposal()).getByRole('button', { name: 'Review proposal' }));
    fireEvent(document, new Event('visibilitychange'));
    await screen.findByText(/Session expired/);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByRole('table', { name: 'Pool proposals' })).toBeNull();
    fireEvent(document, new Event('visibilitychange'));
    await screen.findByText(/The venue is down/);
    expect(screen.queryByRole('table', { name: 'Pool proposals' })).toBeNull();
    fireEvent(document, new Event('visibilitychange'));
    await findProposalRow();
    const details = await openProposal();
    expect(details.getByRole('button', { name: 'Review proposal' })).toBeDefined();
    expect(details.queryByRole('button', { name: 'Accept and create pool' })).toBeNull();
  });

  it('hides the DVV’s pools after a refused read until a read succeeds, and keeps them through a transient failure', async () => {
    const client = createClientForTest();
    const { name } = valuedGoldPool;
    client.pools.listPools
      .mockResolvedValueOnce([valuedGoldPool])
      .mockRejectedValueOnce(new DexClientError('http', 'The venue is down', { status: 503 }))
      .mockRejectedValueOnce(new DexClientError('http', 'Forbidden', { status: 403 }))
      .mockRejectedValueOnce(new DexClientError('http', 'The venue is down', { status: 503 }))
      .mockResolvedValue([valuedGoldPool]);
    renderDvvPools(client);
    await screen.findByRole('group', { name });
    fireEvent(document, new Event('visibilitychange'));
    await screen.findByText(/The venue is down/);
    expect(within(screen.getByRole('group', { name })).getByText('Status unavailable')).toBeDefined();
    fireEvent(document, new Event('visibilitychange'));
    await screen.findByText(/Forbidden/);
    expect(screen.queryByRole('group', { name })).toBeNull();
    fireEvent(document, new Event('visibilitychange'));
    await screen.findByText(/The venue is down/);
    expect(screen.queryByRole('group', { name })).toBeNull();
    fireEvent(document, new Event('visibilitychange'));
    await screen.findByRole('group', { name });
  });

  it('accepts only the reviewed proposal once and links to the pool returned by the catalogue', async () => {
    const client = createClientForTest();
    const { listPoolProposalReviews, acceptPoolProposal } = client.governance;
    const pool = { ...createPoolForTest('pool-cid', base.id), quoteSymbol: quote.id, name: 'dCBTC/deXAU' };
    const catalogue = Promise.withResolvers<typeof pools>();
    client.pools.listPools.mockResolvedValueOnce([]).mockReturnValue(catalogue.promise);
    listPoolProposalReviews.mockResolvedValueOnce([proposal]).mockResolvedValue([]);
    acceptPoolProposal.mockResolvedValue({ proposalCid: proposal.proposalCid, poolId: pool.poolId });
    renderDvvPools(client);
    await clickButton('Pool proposals');
    const details = await openProposal();
    expect(details.getByText(proposal.provider)).toBeDefined();
    expect(details.getByText(proposal.proposalCid)).toBeDefined();
    expect(details.getByText(proposal.requestId)).toBeDefined();
    fireEvent.click(details.getByRole('button', { name: 'Review proposal' }));
    expect(details.getByText(/locked permanently.*no LP tokens/)).toBeDefined();
    fireEvent.click(details.getByRole('button', { name: 'Cancel' }));
    expect(acceptPoolProposal).not.toHaveBeenCalled();
    expect(client.governance.rejectPoolProposal).not.toHaveBeenCalled();
    fireEvent.click(details.getByRole('button', { name: 'Review proposal' }));
    const accept = details.getByRole('button', { name: 'Accept and create pool' });
    fireEvent.click(accept);
    fireEvent.click(accept);
    await screen.findByText('No pending proposals.');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(acceptPoolProposal).toHaveBeenCalledExactlyOnceWith(decision);
    expect(screen.queryByText(/Pool created/)).toBeNull();
    catalogue.resolve([pool]);
    const scrollIntoView = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoView;
    await clickButton('View dCBTC/deXAU');
    expect(screen.getByRole('button', { name: 'Pools' }).getAttribute('aria-current')).toBe('page');
    const card = screen.getByRole('group', { name: pool.name });
    expect(scrollIntoView).toHaveBeenCalledOnce();
    expect(document.activeElement).toBe(card);
    expect(card.className).toContain('pool-card-highlighted');
    fireEvent.blur(card);
    expect(card.className).not.toContain('pool-card-highlighted');
  });

  it('keeps the review open while a refresh fails', async () => {
    const client = createClientForTest();
    client.pools.listPools.mockResolvedValue([]);
    client.governance.listPoolProposalReviews
      .mockResolvedValueOnce([proposal])
      .mockRejectedValue(new Error('Refresh failed'));
    renderDvvPools(client);
    await clickButton('Pool proposals');
    const details = await openProposal();
    fireEvent.click(details.getByRole('button', { name: 'Review proposal' }));
    fireEvent(document, new Event('visibilitychange'));
    await screen.findByText(/Refresh failed/);
    expect(details.getByRole('button', { name: 'Accept and create pool' })).toBeDefined();
  });

  it('rejects the reviewed proposal once and prevents acceptance while the decision is pending', async () => {
    const client = createClientForTest();
    const { listPoolProposalReviews, rejectPoolProposal, acceptPoolProposal } = client.governance;
    const reply = Promise.withResolvers<{ proposalCid: string }>();
    client.pools.listPools.mockResolvedValue([]);
    listPoolProposalReviews.mockResolvedValueOnce([proposal]).mockResolvedValue([]);
    rejectPoolProposal.mockReturnValue(reply.promise);
    renderDvvPools(client);
    await clickButton('Pool proposals');
    let details = await openProposal();
    fireEvent.click(details.getByRole('button', { name: 'Review proposal' }));
    expect(details.getByText(/recover both amounts after the deadline/)).toBeDefined();
    const reject = details.getByRole('button', { name: 'Reject proposal' });
    fireEvent.click(reject);
    fireEvent.click(reject);
    fireEvent.click(details.getByRole('button', { name: 'Accept and create pool' }));
    closeRequestDetails();
    details = await openProposal();
    expect(details.getByRole('status').textContent).toBe('Recording decision…');
    expect(details.getByRole<HTMLButtonElement>('button', { name: 'Reject proposal' }).disabled).toBe(true);
    fireEvent.click(details.getByRole('button', { name: 'Reject proposal' }));
    fireEvent.click(details.getByRole('button', { name: 'Accept and create pool' }));
    expect(rejectPoolProposal).toHaveBeenCalledExactlyOnceWith(decision);
    expect(acceptPoolProposal).not.toHaveBeenCalled();
    reply.resolve({ proposalCid: proposal.proposalCid });
    await screen.findByText('No pending proposals.');
    expect(screen.queryByText(/Pool created/)).toBeNull();
  });

  it.each([
    ['a lost response', new Error('Response lost')],
    ['a stale review', new DexClientError('http', 'Review changed', { status: 409 })],
  ] as const)('refreshes after %s and requires a new review before expiry', async (_, error) => {
    const client = createClientForTest();
    client.pools.listPools.mockResolvedValue([]);
    client.governance.listPoolProposalReviews
      .mockResolvedValueOnce([proposal])
      .mockResolvedValueOnce([{ ...proposal, reviewId: null }])
      .mockResolvedValue([proposal, { ...proposal, proposalCid: 'other', reviewId: null }]);
    const view = renderDvvPools(client);
    await clickButton('Pool proposals');
    const details = await openProposal();
    fireEvent.click(details.getByRole('button', { name: 'Review proposal' }));
    client.governance.acceptPoolProposal.mockRejectedValue(error);
    fireEvent.click(details.getByRole('button', { name: 'Accept and create pool' }));
    await details.findByText(error.message);
    expect(screen.queryByText(/Pool created/)).toBeNull();
    await details.findByText(/^Read only\. A decision is unavailable/);
    expect(details.getByText('Read only')).toBeDefined();
    expect(screen.queryByRole('button', { name: 'Reject proposal' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Accept and create pool' })).toBeNull();
    fireEvent(document, new Event('visibilitychange'));
    fireEvent.click(await details.findByRole('button', { name: 'Review proposal' }));
    vi.useFakeTimers({ toFake: ['Date'], now: options.reviewUntilMs });
    view.rerender(<VenuePools client={client} role="DVV" navSlot={document.body} />);
    expect(details.getByText(/review window has closed/)).toBeDefined();
    expect(screen.queryByRole('button', { name: 'Reject proposal' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Accept and create pool' })).toBeNull();
    expect(client.governance.acceptPoolProposal).toHaveBeenCalledExactlyOnceWith(decision);
  });
});
