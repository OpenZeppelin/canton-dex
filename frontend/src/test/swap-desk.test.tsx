import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { DexProvider, useDexClient, useWallet, type Session } from '../app/runtime';
import { NotificationEvents } from '../app/NotificationEvents';
import { PENDING_OPERATION_POLL_MS } from '../app/polling';
import { useAsync } from '../app/useAsync';
import { SwapDesk } from '../features/swap/SwapDesk';
import { SwapHistory } from '../features/swap/SwapActivity';
import { amountProblem } from '../features/swap/terms';
import { accessiblePoolIds, usePoolAccess } from '../features/pools/usePoolAccess';
import { Balances } from '../features/tokens/Balances';
import { useWalletSigner } from '../features/wallet/signing';
import type { DexClient } from '../lib/api/port';
import {
  DomainError,
  type FaucetResult,
  type PoolDetail,
  type SubmitSignatureInput,
  type Swap,
} from '../lib/api/types';
import { formatZonedDateTime } from '../lib/labels';
import { WalletError, type CantonWallet } from '../wallet/types';
import { keycloakSession, testClient } from './clients';
import { testWallet } from './wallets';
import {
  ACCESS_REFUSED,
  BALANCES,
  BTC,
  deposit,
  FAUCET_AVAILABLE,
  onboarded,
  PAUSE_REFUSED,
  PAUSED_AT,
  POOL,
  POOL_ID,
  POOL_SUMMARY,
  PREPARATION,
  PREPARED_HASH,
  QUOTE,
  swap,
  TRADER,
  USDC,
  withoutAccess,
} from './venue-fixtures';
// Lifecycle scenarios use a short passive cadence. polling.test.ts and
// settlement-polling.test.tsx verify production timing with fake clocks.
vi.mock('../app/polling', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../app/polling')>();
  return {
    ...actual,
    BACKGROUND_POLL_MS: actual.PENDING_OPERATION_POLL_MS,
    pollingInterval: () => actual.PENDING_OPERATION_POLL_MS,
  };
});

const SIGNATURE = 'MEQCIBEiM0RVZneImaq7zN3u/wACIDNEVWZ3iJmqu8zd7v8AESIz';
const CLAIMED: FaucetResult = {
  ...FAUCET_AVAILABLE,
  status: 'COMPLETED',
  updateId: '1220update99',
  errorCode: null,
  error: null,
};

type Parts = Parameters<typeof testClient>[0];

function swapClient(parts: Parts = {}) {
  return testClient({
    me: () => Promise.resolve(TRADER),
    ...parts,
    activity:
      parts.activity ??
      (async (query, options) => {
        const page = await parts.swaps?.activity?.(
          { status: 'PREPARED', limit: query?.limit, ...(query?.cursor ? { cursor: query.cursor } : {}) },
          options,
        );
        return {
          items: page?.items.map((request) => ({ type: 'swap' as const, request })) ?? [],
          nextCursor: page?.nextCursor ?? null,
        };
      }),
    onboarding: {
      mine: () => Promise.resolve(onboarded()),
      ...parts.onboarding,
    },
    pools: {
      access: () => Promise.resolve([{ poolId: POOL_ID, hasAccess: true, request: null }]),
      list: () => Promise.resolve([POOL_SUMMARY]),
      get: () => Promise.resolve(POOL),
      ...parts.pools,
    },
    tokens: {
      balances: () => Promise.resolve(BALANCES),
      faucetStatus: () => Promise.resolve(CLAIMED),
      ...parts.tokens,
    },
    swaps: {
      activity: () => Promise.resolve({ items: [], nextCursor: null }),
      get: (swapId) => Promise.resolve(swap({ swapId, status: 'SUBMITTING' })),
      ...parts.swaps,
    },
  });
}

function desk(
  parts: Parts = {},
  wallet: CantonWallet = signingWallet(),
  onViewActivity?: (requestId?: string) => void,
) {
  return renderDesk(swapClient(parts), wallet, onViewActivity);
}

function renderDesk(client: DexClient, wallet: CantonWallet, onViewActivity?: (requestId?: string) => void) {
  const session: Session = {
    mode: 'keycloak',
    current: TRADER,
    loading: false,
  };
  let generation = 0;
  const content = () => (
    <DexProvider client={client} session={session} wallet={wallet}>
      <SwapDesk key={generation} onGoToOnboarding={() => {}} onViewActivity={onViewActivity} />
    </DexProvider>
  );
  const view = render(content());
  return Object.assign(userEvent.setup(), {
    remountDesk() {
      generation++;
      view.rerender(content());
    },
  });
}

function portfolioHistory(parts: Parts = {}, wallet: CantonWallet = signingWallet()) {
  render(
    <DexProvider client={swapClient(parts)} session={keycloakSession(TRADER)} wallet={wallet}>
      <HistoryContext />
    </DexProvider>,
  );
  return userEvent.setup();
}

function HistoryContext() {
  const client = useDexClient();
  const onboarding = useAsync((signal) => client.onboarding.mine({ signal }), [client]);
  const balances = useAsync((signal) => client.tokens.balances({ signal }), [client]);
  const access = usePoolAccess();
  const signer = useWalletSigner(useWallet(), onboarding.data?.party);
  return (
    <>
      <SwapHistory
        balances={balances.data?.balances ?? []}
        signer={signer}
        openPoolIds={accessiblePoolIds(access)}
        onHoldingsChange={balances.reload}
      />
      <Balances balances={balances} />
    </>
  );
}

function signingWallet(overrides: Partial<CantonWallet> = {}): CantonWallet {
  return testWallet({
    connect: () => Promise.resolve(),
    signTransaction: () =>
      Promise.resolve({
        signature: SIGNATURE,
        fingerprint: PREPARATION.publicKeyFingerprint,
      }),
    ...overrides,
  });
}

async function quoteFor(user: ReturnType<typeof userEvent.setup>, amount: string) {
  await user.type(await screen.findByLabelText('Amount in (BTC)'), amount);
  await user.click(screen.getByRole('button', { name: 'Get a quote' }));
}

async function requestReceipt(): Promise<HTMLElement> {
  const heading = await screen.findByRole('heading', {
    name: 'Your swap request',
  });
  return heading.closest<HTMLElement>('[data-slot="card"]')!;
}

describe('requesting a swap', () => {
  it('leaves background observations alone while quoting and refreshes them after submission', async () => {
    const mine = vi.fn<DexClient['onboarding']['mine']>().mockResolvedValue(onboarded());
    const activity = vi.fn<DexClient['activity']>().mockResolvedValue({ items: [], nextCursor: null });
    const faucetStatus = vi.fn<DexClient['tokens']['faucetStatus']>().mockResolvedValue(CLAIMED);
    const client = testClient({
      onboarding: { mine },
      activity,
      pools: {
        access: () => Promise.resolve([{ poolId: POOL_ID, hasAccess: true, request: null }]),
        list: () => Promise.resolve([POOL_SUMMARY]),
        get: () => Promise.resolve(POOL),
      },
      tokens: { balances: () => Promise.resolve(BALANCES), faucetStatus },
      swaps: {
        activity: () => Promise.resolve({ items: [], nextCursor: null }),
        quote: () => Promise.resolve(QUOTE),
        prepare: () => Promise.resolve(PREPARATION),
        submit: () => Promise.resolve(swap({ status: 'SUBMITTING' })),
      },
    });
    render(
      <DexProvider client={client} session={keycloakSession(TRADER)} wallet={signingWallet()}>
        <NotificationEvents
          sections={['trader-dashboard', 'trader-onboarding', 'trader-swap', 'trader-liquidity', 'trader-faucet']}
          governance={{
            loading: false,
            data: undefined,
            error: undefined,
            reload: () => {},
          }}
        />
        <SwapDesk onGoToOnboarding={() => {}} />
      </DexProvider>,
    );
    const user = userEvent.setup();
    const recentReads = () => activity.mock.calls.filter(([query]) => !query?.unfinished).length;
    const unfinishedReads = () => activity.mock.calls.filter(([query]) => query?.unfinished && !query.status).length;
    await waitFor(() => expect(faucetStatus).toHaveBeenCalledOnce());
    await waitFor(() => expect(recentReads()).toBe(1));
    await waitFor(() => expect(unfinishedReads()).toBe(1));
    const onboardingReads = mine.mock.calls.length;

    await quoteFor(user, '0.05');
    expect(await screen.findByRole('button', { name: 'Request swap' })).toBeInTheDocument();
    expect(mine).toHaveBeenCalledTimes(onboardingReads);
    expect(recentReads()).toBe(1);
    expect(unfinishedReads()).toBe(1);
    expect(faucetStatus).toHaveBeenCalledOnce();

    await user.click(screen.getByRole('button', { name: 'Request swap' }));
    await waitFor(() => expect(recentReads()).toBe(2));
    expect(unfinishedReads()).toBe(1);
    expect(mine).toHaveBeenCalledTimes(onboardingReads + 1);
    expect(faucetStatus).toHaveBeenCalledTimes(2);
  });

  it('prices, signs and submits exactly what the venue prepared', async () => {
    const quote = vi.fn(() => Promise.resolve(QUOTE));
    const prepare = vi.fn(() => Promise.resolve(PREPARATION));
    const submit = vi.fn(() => Promise.resolve(swap({ status: 'SUBMITTING' })));
    const signTransaction = vi.fn<CantonWallet['signTransaction']>(() =>
      Promise.resolve({
        signature: SIGNATURE,
        fingerprint: PREPARATION.publicKeyFingerprint,
      }),
    );

    const user = desk({ swaps: { quote, prepare, submit } }, signingWallet({ signTransaction }));
    await quoteFor(user, '0.05');

    expect(quote).toHaveBeenCalledWith({
      poolId: POOL_ID,
      direction: 'BaseToQuote',
      amountIn: '0.05',
      slippageBps: 50,
    });
    expect(await screen.findByText('2,941.17647 USDC')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Request swap' }));

    // The trader approves the quoted minimum and deadline, not terms of the
    // browser's own making.
    await waitFor(() =>
      expect(prepare).toHaveBeenCalledWith({
        quoteId: QUOTE.quoteId,
        minOut: QUOTE.minOut,
        settlementDeadline: QUOTE.settlementDeadline,
      }),
    );
    // The venue's own hash goes to the wallet unchanged.
    expect(signTransaction.mock.calls[0]?.[0]).toBe(PREPARED_HASH);
    expect(submit).toHaveBeenCalledWith({
      preparationId: PREPARATION.preparationId,
      signature: SIGNATURE,
    });
  });

  it('acknowledges submission for operator settlement and keeps it once the pool pauses', async () => {
    let catalogue = [POOL_SUMMARY];
    let request = swap({ status: 'SUBMITTING' });
    const submit = vi.fn(() => Promise.resolve(request));
    const signTransaction = vi.fn<CantonWallet['signTransaction']>(() =>
      Promise.resolve({ signature: SIGNATURE, fingerprint: PREPARATION.publicKeyFingerprint }),
    );
    const user = desk(
      {
        pools: { list: () => Promise.resolve(catalogue) },
        swaps: {
          quote: () => Promise.resolve(QUOTE),
          prepare: () => Promise.resolve(PREPARATION),
          get: () => Promise.resolve(request),
          submit,
        },
      },
      signingWallet({ signTransaction }),
    );

    const status = (await screen.findByText('Pool status')).closest<HTMLElement>('[role="status"]')!;
    expect(status).toHaveTextContent('Active');
    await quoteFor(user, '0.05');
    await user.click(await screen.findByRole('button', { name: 'Request swap' }));

    const notice = await requestReceipt();
    expect(within(notice).getAllByText('Submitting').length).toBeGreaterThan(0);
    expect(within(notice).queryByText(swap().swapId)).not.toBeInTheDocument();
    await user.click(within(notice).getByRole('button', { name: 'Request ID' }));
    expect(within(notice).getByText(swap().swapId)).toBeVisible();
    expect(notice.textContent).not.toMatch(/settled|exchanged|credited|received/i);
    const stages = within(screen.getByRole('list', { name: 'Swap progress' })).getAllByRole('listitem');
    expect(stages[2]).toHaveAttribute('aria-current', 'step');
    expect(stages[2]).toHaveTextContent('Lock assets');
    expect(stages[2]).not.toHaveAttribute('data-complete');
    expect(stages[3]).not.toHaveAttribute('aria-current');

    // An operator pauses the pool: the request already sent stays, and no new one can start.
    catalogue = [{ ...POOL_SUMMARY, paused: true, pausedAt: PAUSED_AT }];
    await waitFor(() => expect(status).toHaveTextContent(`Paused since ${formatZonedDateTime(PAUSED_AT)}`), {
      timeout: 5_000,
    });
    expect(status).toHaveTextContent('New swaps are on hold.');
    expect(screen.getByRole('button', { name: 'New swap' })).toBeDisabled();
    expect(screen.getByRole('heading', { name: 'Your swap request' })).toBeInTheDocument();

    request = swap({ status: 'READY' });
    await act(async () => document.dispatchEvent(new Event('visibilitychange')));

    await waitFor(() => expect(stages[3]).toHaveAttribute('aria-current', 'step'));
    expect(stages[3]).toHaveTextContent('Venue settlement');
    expect(stages[2]).toHaveAttribute('data-complete', 'true');
    expect(await screen.findByText(/Assets locked.*Waiting for the venue operator/)).toBeInTheDocument();
    expect(within(notice).queryByText('Paid out')).not.toBeInTheDocument();
    expect(signTransaction).toHaveBeenCalledOnce();
    expect(submit).toHaveBeenCalledOnce();
  });

  it('retires a quote as soon as the terms behind it change', async () => {
    const quote = vi
      .fn<DexClient['swaps']['quote']>()
      .mockResolvedValueOnce(QUOTE)
      .mockResolvedValue({
        ...QUOTE,
        quoteId: 'quote-edited',
        amountIn: '0.0555',
        expectedOut: '3262.55',
        feeAmount: '0.0001665',
        minOut: '3246.23725',
      });
    const user = desk({ swaps: { quote } });

    await quoteFor(user, '0.05');
    expect(await screen.findByRole('button', { name: 'Request swap' })).toBeInTheDocument();

    const amount = screen.getByLabelText('Amount in (BTC)');
    await user.type(amount, '55');

    expect(amount).toHaveValue('0.0555');
    expect(amount).toHaveFocus();
    expect(screen.queryByRole('button', { name: 'Request swap' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Get a quote' })).toBeInTheDocument();
    expect(quote).toHaveBeenCalledTimes(1);

    await user.click(screen.getByRole('button', { name: 'Get a quote' }));
    expect(quote).toHaveBeenLastCalledWith({
      poolId: POOL_ID,
      direction: 'BaseToQuote',
      amountIn: '0.0555',
      slippageBps: 50,
    });
    expect(await screen.findByText('3,262.55 USDC')).toBeInTheDocument();
  });

  it('submits nothing when the wallet prompt is dismissed, and lets it be tried again', async () => {
    const submit = vi.fn(() => Promise.resolve(swap({ status: 'SUBMITTING' })));
    const prepare = vi.fn(() => Promise.resolve(PREPARATION));
    const signTransaction = vi
      .fn()
      .mockRejectedValueOnce(new WalletError('rejected', 'You dismissed the MetaMask prompt.'))
      .mockResolvedValue({
        signature: SIGNATURE,
        fingerprint: PREPARATION.publicKeyFingerprint,
      });

    const user = desk(
      { swaps: { quote: () => Promise.resolve(QUOTE), prepare, submit } },
      signingWallet({ signTransaction }),
    );

    await quoteFor(user, '0.05');
    await user.click(await screen.findByRole('button', { name: 'Request swap' }));

    expect(
      await screen.findByText(/You dismissed the MetaMask prompt\. Nothing was sent to the venue\./),
    ).toBeInTheDocument();
    expect(submit).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: 'Request swap' }));

    await waitFor(() => expect(submit).toHaveBeenCalledTimes(1));
    // The second attempt re-prepares the same quote, which the venue answers
    // with the preparation that already exists rather than a second request.
    expect(prepare.mock.calls).toHaveLength(2);
    expect(prepare.mock.calls[0]).toEqual(prepare.mock.calls[1]);
  });

  it('refuses a signature from a key the party is not registered to', async () => {
    const submit = vi.fn(() => Promise.resolve(swap()));
    const user = desk(
      {
        swaps: {
          quote: () => Promise.resolve(QUOTE),
          prepare: () => Promise.resolve(PREPARATION),
          submit,
        },
      },
      signingWallet({
        signTransaction: () =>
          Promise.resolve({
            signature: SIGNATURE,
            fingerprint: '1220someotherkey',
          }),
      }),
    );

    await quoteFor(user, '0.05');
    await user.click(await screen.findByRole('button', { name: 'Request swap' }));

    expect(await screen.findByText(/registered to another one/)).toBeInTheDocument();
    expect(submit).not.toHaveBeenCalled();
  });

  it('refuses a preparation under a hashing scheme this build does not approve', async () => {
    const signTransaction = vi.fn();
    const user = desk(
      {
        swaps: {
          quote: () => Promise.resolve(QUOTE),
          prepare: () => Promise.resolve({ ...PREPARATION, hashingSchemeVersion: 2 }),
          submit: () => Promise.resolve(swap()),
        },
      },
      signingWallet({ signTransaction }),
    );

    await quoteFor(user, '0.05');
    await user.click(await screen.findByRole('button', { name: 'Request swap' }));

    expect(await screen.findByText(/hashing scheme 2/)).toBeInTheDocument();
    expect(signTransaction).not.toHaveBeenCalled();
  });

  it.each([
    ['preparing', { prepare: () => Promise.reject(ACCESS_REFUSED) }, 0],
    [
      'submitting',
      {
        prepare: () => Promise.resolve(PREPARATION),
        submit: () => Promise.reject(ACCESS_REFUSED),
      },
      1,
    ],
  ] as const)('signs nothing more once the venue refuses pool access while %s', async (_, swaps, signed) => {
    const signTransaction = vi.fn<CantonWallet['signTransaction']>(() =>
      Promise.resolve({
        signature: SIGNATURE,
        fingerprint: PREPARATION.publicKeyFingerprint,
      }),
    );
    const user = desk({ swaps: { quote: () => Promise.resolve(QUOTE), ...swaps } }, signingWallet({ signTransaction }));

    await quoteFor(user, '0.05');
    await user.click(await screen.findByRole('button', { name: 'Request swap' }));

    expect(await screen.findByText(ACCESS_REFUSED.message)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Request swap' })).toBeDisabled();
    expect(screen.queryByText('Sent, outcome unknown')).not.toBeInTheDocument();
    expect(signTransaction).toHaveBeenCalledTimes(signed);

    // Only a new quote, which the venue gives only with access, opens signing again.
    await user.click(screen.getByRole('button', { name: 'Refresh quote' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Request swap' })).toBeEnabled());
  });
});

describe('clearing the settled draft', () => {
  function setup(parts: Parts = {}) {
    let history: Swap[] = [];
    const user = desk({
      ...parts,
      swaps: {
        quote: () => Promise.resolve(QUOTE),
        prepare: () => Promise.resolve(PREPARATION),
        submit: () => Promise.resolve(swap({ status: 'SUBMITTING' })),
        activity: () => Promise.resolve({ items: history, nextCursor: null }),
        ...parts.swaps,
      },
    });
    return {
      user,
      async show(items: Swap[]) {
        history = items;
        await act(async () => document.dispatchEvent(new Event('visibilitychange')));
      },
    };
  }

  it('clears the confirmed amount and validation state while preserving pool, direction and slippage', async () => {
    const { user, show } = setup({
      swaps: {
        quote: () =>
          Promise.resolve({
            ...QUOTE,
            direction: 'QuoteToBase',
            inputInstrument: USDC,
            outputInstrument: BTC,
            amountIn: '100',
          }),
        submit: () =>
          Promise.resolve(
            swap({
              status: 'SUBMITTING',
              direction: 'QuoteToBase',
              inputInstrument: USDC,
              outputInstrument: BTC,
              amountIn: '100',
            }),
          ),
        get: () =>
          Promise.resolve(
            swap({
              status: 'SUBMITTING',
              direction: 'QuoteToBase',
              inputInstrument: USDC,
              outputInstrument: BTC,
              amountIn: '100',
            }),
          ),
      },
    });
    await screen.findByLabelText('Amount in (BTC)');
    await user.click(screen.getByRole('button', { name: 'Swap direction to USDC for BTC' }));
    const amount = screen.getByLabelText('Amount in (USDC)');
    await user.click(screen.getByRole('button', { name: /^Request settings/ }));
    const slippage = screen.getByLabelText('Maximum slippage (bps)');
    await user.clear(slippage);
    await user.type(slippage, '125');
    await user.keyboard('{Escape}');
    await user.type(amount, '100');
    await user.click(screen.getByRole('button', { name: 'Get a quote' }));
    await user.click(await screen.findByRole('button', { name: 'Request swap' }));
    expect(await requestReceipt()).toHaveTextContent('100.00 USDC');

    await show([swap({ status: 'SETTLED', amountOut: '0.001' })]);

    expect(screen.getByLabelText('Amount in (USDC)')).toHaveValue('');
    await user.click(screen.getByRole('button', { name: /^Request settings/ }));
    expect(screen.getByLabelText('Maximum slippage (bps)')).toHaveValue('125');
    await user.keyboard('{Escape}');
    expect(screen.getByLabelText('Pool')).toHaveTextContent(POOL.name);
    expect(screen.queryByText('Enter an amount above zero')).not.toBeInTheDocument();
    expect(screen.queryByText('Request sent for operator settlement')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Request swap' })).not.toBeInTheDocument();
  });

  it.each(['SUBMITTING', 'READY', 'SETTLING', 'UNRESOLVED', 'FAILED', 'CANCELLED'] as const)(
    'keeps the draft when the request is %s',
    async (status) => {
      const { user, show } = setup();
      await quoteFor(user, '0.05');
      await user.click(await screen.findByRole('button', { name: 'Request swap' }));

      await show([swap({ status })]);

      expect(await requestReceipt()).toHaveTextContent('0.05 BTC');
    },
  );

  it('preserves edits even when the amount returns to the submitted value', async () => {
    const { user, show } = setup();
    await quoteFor(user, '0.05');
    await user.click(await screen.findByRole('button', { name: 'Request swap' }));
    await show([swap({ status: 'READY' })]);
    await user.click(await screen.findByRole('button', { name: 'New swap' }));
    const amount = screen.getByLabelText('Amount in (BTC)');
    await user.clear(amount);
    await user.type(amount, '0.05');
    await user.click(screen.getByRole('button', { name: 'Get a quote' }));
    await screen.findByRole('button', { name: 'Request swap' });

    await show([swap({ status: 'SETTLED', amountOut: '2950' })]);

    expect(amount).toHaveValue('0.05');
    expect(screen.getByRole('button', { name: 'Request swap' })).toBeEnabled();
  });

  it('ignores historical, unrelated and other-pool settlements', async () => {
    const { user, show } = setup();
    await quoteFor(user, '0.05');
    await show([swap({ status: 'SETTLED', amountOut: '2950' })]);
    expect(screen.getByLabelText('Amount in (BTC)')).toHaveValue('0.05');
    await show([]);
    await user.click(await screen.findByRole('button', { name: 'Request swap' }));

    await show([
      swap({ swapId: 'another-swap', status: 'SETTLED', amountOut: '2950' }),
      swap({ poolId: 'another-pool', status: 'SETTLED', amountOut: '2950' }),
    ]);

    expect(await requestReceipt()).toHaveTextContent('0.05 BTC');
  });

  it('clears an unchanged draft after a lost submission response is confirmed settled', async () => {
    let current = swap({ status: 'PREPARED', submittedAt: null });
    const { user, show } = setup({
      swaps: {
        submit: () => Promise.reject(new Error('Connection lost')),
        get: () => Promise.resolve(current),
      },
    });
    await quoteFor(user, '0.05');
    await user.click(await screen.findByRole('button', { name: 'Request swap' }));
    await screen.findByText('Sent, outcome unknown');
    expect(await requestReceipt()).toHaveTextContent('0.05 BTC');
    expect(screen.getByRole('button', { name: 'New swap' })).toBeDisabled();

    current = swap({ status: 'SETTLED', amountOut: '2950' });
    await show([current]);

    expect(screen.getByLabelText('Amount in (BTC)')).toHaveValue('');
    expect(screen.queryByText('Sent, outcome unknown')).not.toBeInTheDocument();
    expect(screen.queryByText('Connection lost')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Request swap' })).not.toBeInTheDocument();
  });

  it('clears a settled draft without offering another quote during confirmation', async () => {
    const quote = vi.fn().mockResolvedValue(QUOTE);
    const { user, show } = setup({ swaps: { quote } });
    await quoteFor(user, '0.05');
    await user.click(await screen.findByRole('button', { name: 'Request swap' }));
    expect(await screen.findByRole('button', { name: 'New swap' })).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Get a quote' })).not.toBeInTheDocument();

    await show([swap({ status: 'SETTLED', amountOut: '2950' })]);

    expect(screen.getByLabelText('Amount in (BTC)')).toHaveValue('');
    expect(quote).toHaveBeenCalledOnce();
    expect(screen.queryByRole('button', { name: 'Request swap' })).not.toBeInTheDocument();
  });

  it('observes settlement when the dispatched request is outside the recent activity page', async () => {
    let sent: Swap | undefined;
    let history = [swap({ swapId: 'old-swap', status: 'SETTLED' })];
    const get = vi.fn(() => Promise.resolve(sent!));
    const balances = vi.fn(() => Promise.resolve(BALANCES));
    const onViewActivity = vi.fn();
    const user = desk(
      {
        tokens: { balances },
        swaps: {
          quote: () => Promise.resolve(QUOTE),
          prepare: () => Promise.resolve(PREPARATION),
          submit: () => {
            sent = swap();
            return Promise.resolve(swap({ status: 'SUBMITTING' }));
          },
          get,
          activity: (query) =>
            Promise.resolve({
              items: query?.status === 'PREPARED' ? [] : history,
              nextCursor: null,
            }),
        },
      },
      signingWallet(),
      onViewActivity,
    );
    await quoteFor(user, '0.05');
    await user.click(await screen.findByRole('button', { name: 'Request swap' }));
    expect(await requestReceipt()).toHaveTextContent('0.05 BTC');
    const admitted = 'Assets locked. Waiting for the venue operator to settle your swap.';
    expect(await screen.findByText(admitted)).toBeVisible();
    history = [swap({ status: 'PREPARED', submittedAt: null })];
    await act(async () => document.dispatchEvent(new Event('visibilitychange')));
    expect(screen.getByText(admitted)).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'View activity' }));
    expect(onViewActivity).toHaveBeenCalledExactlyOnceWith(swap().swapId);
    const reads = balances.mock.calls.length;
    sent = swap({ status: 'SETTLED', amountOut: '2950' });

    await act(async () => document.dispatchEvent(new Event('visibilitychange')));

    expect(get).toHaveBeenCalledWith(swap().swapId, {
      signal: expect.any(AbortSignal),
    });
    expect(screen.getByLabelText('Amount in (BTC)')).toHaveValue('');
    expect(balances.mock.calls.length).toBeGreaterThan(reads);
    expect(screen.queryByRole('table', { name: 'Your swaps' })).not.toBeInTheDocument();
  });
});

describe('what the form refuses before asking the venue', () => {
  it('will not spend more than the ledger says is available', async () => {
    const quote = vi.fn(() => Promise.resolve(QUOTE));
    let held = BALANCES;
    const user = desk({ tokens: { balances: () => Promise.resolve(held) }, swaps: { quote } });

    await quoteFor(user, '1');

    expect(await screen.findByText('You have 0.10 BTC available.')).toBeInTheDocument();
    expect(quote).not.toHaveBeenCalled();
    const balance = BALANCES.balances.find((holding) => holding.instrument.id === BTC.id)!;
    expect(amountProblem('0.00000002', { ...balance, available: '0.00000001' }, 'BTC')).toBe(
      'You have 0.00000001 BTC available.',
    );
    expect(amountProblem('10', { ...balance, available: '9.99999999' }, 'BTC')).toBe(
      'You have 9.99999999 BTC available.',
    );
    vi.useFakeTimers();
    try {
      await act(async () => document.dispatchEvent(new Event('visibilitychange')));
      held = {
        ...BALANCES,
        balances: BALANCES.balances.map((item) =>
          item.instrument.id === BTC.id ? { ...item, available: '2', total: '2' } : item,
        ),
      };
      await act(async () => vi.advanceTimersByTimeAsync(10_000));
      expect(screen.getByText('2.00 BTC available')).toBeVisible();
      expect(screen.getByLabelText('Amount in (BTC)')).toHaveValue('1');
    } finally {
      vi.useRealTimers();
    }
    await user.click(screen.getByRole('button', { name: 'Get a quote' }));
    expect(quote).toHaveBeenCalledOnce();
  });

  it('will not offer more decimal places than the token carries', async () => {
    const quote = vi.fn(() => Promise.resolve(QUOTE));
    const user = desk({ swaps: { quote } });

    await quoteFor(user, '0.000000001');

    expect(await screen.findByText('BTC has 8 decimal places.')).toBeInTheDocument();
    expect(quote).not.toHaveBeenCalled();
  });

  it.each(['.05', '1,000.5', '+0.05', '-0.05', '1e3'])(
    'rejects the nondecimal amount %s without requesting a quote',
    async (amount) => {
      const quote = vi.fn(() => Promise.resolve(QUOTE));
      const user = desk({ swaps: { quote } });

      const input = await screen.findByLabelText('Amount in (BTC)');
      expect(input).toHaveAccessibleDescription(
        'Use 0.05 or 1000.5. No commas, signs or exponents. Up to 8 decimal places.',
      );
      await quoteFor(user, amount);

      expect(await screen.findByText(/Use a dot for decimals, include the leading zero/)).toBeInTheDocument();
      expect(quote).not.toHaveBeenCalled();
    },
  );

  // How much a pool will price is the venue's answer. The form holds no size
  // of its own, so an amount the trader holds goes out whatever its magnitude.
  it('prices an amount the trader holds, however large', async () => {
    const quote = vi.fn(() =>
      Promise.resolve({
        ...QUOTE,
        amountIn: '1500000.5',
        expectedOut: '88235294.117647',
        minOut: '87794117.647058',
      }),
    );
    const user = desk({
      tokens: {
        balances: () =>
          Promise.resolve({
            ...BALANCES,
            balances: [
              {
                instrument: BTC,
                symbol: 'BTC',
                decimals: 8,
                available: '2500000',
                locked: '0',
                total: '2500000',
              },
            ],
          }),
      },
      swaps: { quote },
    });

    await quoteFor(user, '1500000.5');

    expect(quote).toHaveBeenCalledWith({
      poolId: POOL_ID,
      direction: 'BaseToQuote',
      amountIn: '1500000.5',
      slippageBps: 50,
    });
    expect(await screen.findByText('88,235,294.117647 USDC')).toBeInTheDocument();
    expect(screen.getByText(/87,794,117\.647058 USDC/)).toBeInTheDocument();
  });
});

describe('the trader’s own requests', () => {
  it('come from the venue, so a reload shows what this browser never held', async () => {
    const user = portfolioHistory({
      swaps: {
        activity: () =>
          Promise.resolve({
            items: [swap({ status: 'SETTLED', amountOut: '2950.123456' })],
            nextCursor: null,
          }),
      },
    });

    const history = await screen.findByRole('table', { name: 'Your swaps' });
    const request = within(history).getByRole('button', {
      name: 'Details for swap swap-0001',
    });
    const row = request.closest('tr')!;
    expect(within(row).getByRole('cell', { name: 'Settled' })).toBeInTheDocument();
    expect(within(row).getByRole('cell', { name: '2,950.123456 USDC' })).toBeInTheDocument();

    // The detail opens at full width, with every identifier whole.
    await user.click(request);
    const detail = await screen.findByRole('dialog');
    expect(within(detail).getByText('Paid out').nextElementSibling).toHaveTextContent('2,950.123456 USDC');
    expect(within(detail).getByText('00alloc0002')).toBeInTheDocument();
  });

  it('shows a minimum, not an output, until the pool has actually paid one', async () => {
    portfolioHistory({
      swaps: {
        activity: () => Promise.resolve({ items: [swap()], nextCursor: null }),
      },
    });

    expect(await screen.findByText('Queued for settlement')).toBeInTheDocument();
    expect(screen.getByText(/minimum 2,926.470588 USDC/)).toBeInTheDocument();
  });

  it('offers a reclaim only where the venue says one is possible', async () => {
    const reclaimable = swap({
      status: 'EXPIRED',
      canWithdraw: true,
      swapId: 'swap-0002',
    });
    portfolioHistory({
      swaps: {
        activity: () => Promise.resolve({ items: [swap(), reclaimable], nextCursor: null }),
      },
    });

    await screen.findByText('Deadline elapsed');
    expect(screen.getAllByRole('button', { name: 'Reclaim' })).toHaveLength(1);
  });

  it('signs a reclaim and reports it as under way, not as released funds', async () => {
    const prepareCancellation = vi.fn(() => Promise.resolve({ ...PREPARATION, action: 'WITHDRAW' as const }));
    const submitCancellation = vi.fn((_swapId: string, _input: SubmitSignatureInput) =>
      Promise.resolve(swap({ status: 'WITHDRAWING' })),
    );
    const expired = swap({ status: 'EXPIRED', canWithdraw: true });
    let answered: Swap = expired;

    const user = portfolioHistory({
      swaps: {
        activity: () => Promise.resolve({ items: [answered], nextCursor: null }),
        prepareCancellation,
        submitCancellation: async (swapId, input) => {
          const result = await submitCancellation(swapId, input);
          answered = result;
          return result;
        },
      },
    });

    await user.click(await screen.findByRole('button', { name: 'Reclaim' }));

    await waitFor(() => expect(prepareCancellation).toHaveBeenCalledWith(expired.swapId));
    expect(submitCancellation).toHaveBeenCalledWith(expired.swapId, {
      preparationId: PREPARATION.preparationId,
      signature: SIGNATURE,
    });
    expect(await screen.findByText('Reclaiming')).toBeInTheDocument();
    expect(screen.queryByText('Reclaimed')).not.toBeInTheDocument();
  });

  it('continues a pending request above the ticket, with the preparation the venue already holds', async () => {
    const waiting = swap({
      status: 'PREPARED',
      arrivalSequence: null,
      submittedAt: null,
      allocationCids: [],
      updateId: null,
    });
    let answered: Swap = waiting;
    const activity = vi.fn<DexClient['swaps']['activity']>(() =>
      Promise.resolve({ items: [answered], nextCursor: null }),
    );
    const prepare = vi.fn<DexClient['swaps']['prepare']>(() => Promise.resolve(PREPARATION));
    let rejectSubmission!: (error: unknown) => void;
    const firstSubmission = new Promise<Swap>((_resolve, reject) => {
      rejectSubmission = reject;
    });
    const submit = vi
      .fn<DexClient['swaps']['submit']>()
      .mockReturnValueOnce(firstSubmission)
      .mockImplementation(async () => {
        answered = swap({ status: 'SUBMITTING' });
        return answered;
      });
    const user = desk({
      swaps: {
        activity,
        get: () => Promise.resolve(answered),
        prepare,
        submit,
      },
    });

    const pending = await screen.findByRole('list', {
      name: 'Awaiting your signature',
    });
    // The pending list is read apart from the history, so paging never hides it.
    expect(activity).toHaveBeenCalledWith({ status: 'PREPARED', limit: 20 }, expect.anything());
    expect(screen.queryByRole('table', { name: 'Your swaps' })).not.toBeInTheDocument();
    const ticket = screen.getByRole('heading', { name: 'Swap', level: 2 });
    expect(pending.compareDocumentPosition(ticket) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    await user.click(within(pending).getByRole('button', { name: 'Continue' }));

    // The same quote on the same terms answers with the existing preparation,
    // so no second request is created.
    await waitFor(() =>
      expect(submit).toHaveBeenCalledWith({
        preparationId: PREPARATION.preparationId,
        signature: SIGNATURE,
      }),
    );
    expect(prepare).toHaveBeenCalledExactlyOnceWith({
      quoteId: waiting.quoteId,
      minOut: waiting.minOut,
      settlementDeadline: waiting.settlementDeadline,
    });
    user.remountDesk();
    await requestReceipt();
    await act(async () => rejectSubmission(PAUSE_REFUSED));
    expect(await screen.findByText('Pool paused')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Get a quote' })).toBeEnabled();
    expect(screen.queryByRole('heading', { name: 'Your swap request' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Retry submission' })).not.toBeInTheDocument();
    await user.click(
      within(await screen.findByRole('list', { name: 'Awaiting your signature' })).getByRole('button', {
        name: 'Continue',
      }),
    );
    await waitFor(() => expect(submit).toHaveBeenCalledTimes(2));
    expect(submit.mock.calls[1]).toEqual(submit.mock.calls[0]);
    expect(prepare).toHaveBeenCalledTimes(2);
    expect(prepare.mock.calls[1]).toEqual(prepare.mock.calls[0]);
    await waitFor(() =>
      expect(screen.queryByRole('list', { name: 'Awaiting your signature' })).not.toBeInTheDocument(),
    );
  });

  it('takes a request whose signing window closed to a new quote on the same terms, and lists it no more', async () => {
    const waiting = swap({
      status: 'PREPARED',
      amountIn: '0.0500000000',
      arrivalSequence: null,
      submittedAt: null,
    });
    const quote = vi.fn<DexClient['swaps']['quote']>(() => Promise.resolve(QUOTE));
    const prepare = vi
      .fn<DexClient['swaps']['prepare']>()
      .mockRejectedValueOnce(new DomainError('The signing window has elapsed', 'CONFLICT', 'PREPARATION_EXPIRED'));
    const submit = vi.fn<DexClient['swaps']['submit']>();
    const signTransaction = vi.fn<CantonWallet['signTransaction']>();
    const user = desk(
      {
        swaps: {
          activity: () =>
            Promise.resolve({
              items: [waiting],
              nextCursor: null,
            }),
          prepare,
          submit,
          get: () => Promise.resolve(waiting),
          quote,
        },
      },
      signingWallet({ signTransaction }),
    );

    const pending = await screen.findByRole('list', {
      name: 'Awaiting your signature',
    });
    await user.click(within(pending).getByRole('button', { name: 'Continue' }));

    expect(await screen.findByText('Signing window closed')).toBeInTheDocument();
    expect(screen.getByLabelText('Amount in (BTC)')).toHaveValue('0.05');
    expect(screen.queryByRole('list', { name: 'Awaiting your signature' })).not.toBeInTheDocument();
    expect(screen.queryByRole('table', { name: 'Your swaps' })).not.toBeInTheDocument();
    expect(signTransaction).not.toHaveBeenCalled();
    expect(quote).not.toHaveBeenCalled();

    const signingDeadline = Date.now() + 60_000;
    quote.mockResolvedValueOnce({ ...QUOTE, quoteExpiresAt: new Date(signingDeadline - 30_000).toISOString() });
    prepare.mockResolvedValueOnce({ ...PREPARATION, expiresAt: new Date(signingDeadline).toISOString() });
    await user.click(screen.getByRole('button', { name: 'Get a quote' }));
    expect(quote).toHaveBeenCalledWith({
      poolId: POOL_ID,
      direction: 'BaseToQuote',
      amountIn: '0.05',
      slippageBps: 50,
    });
    expect(await screen.findByRole('button', { name: 'Request swap' })).toBeInTheDocument();
    expect(screen.queryByText('Signing window closed')).not.toBeInTheDocument();

    const now = vi.spyOn(Date, 'now');
    try {
      signTransaction.mockImplementationOnce(async () => {
        now.mockReturnValue(signingDeadline);
        return { signature: SIGNATURE, fingerprint: PREPARATION.publicKeyFingerprint };
      });
      await user.click(screen.getByRole('button', { name: 'Request swap' }));

      expect(await screen.findByText('Signing window closed')).toBeInTheDocument();
      expect(screen.getByText('Nothing was sent. Get a new quote to continue with the same amount.')).toBeVisible();
      expect(screen.queryByText('The signing window has closed. Try again.')).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Request swap' })).not.toBeInTheDocument();
      expect(screen.getByLabelText('Amount in (BTC)')).toHaveValue('0.05');
      expect(screen.getByRole('button', { name: 'Get a quote' })).toBeEnabled();
      expect(signTransaction).toHaveBeenCalledOnce();
      expect(submit).not.toHaveBeenCalled();

      await user.click(screen.getByRole('button', { name: 'Get a quote' }));
      expect(await screen.findByRole('button', { name: 'Request swap' })).toBeEnabled();
      expect(screen.queryByText('Signing window closed')).not.toBeInTheDocument();
      expect(quote).toHaveBeenCalledTimes(2);
    } finally {
      now.mockRestore();
    }
  });

  it('focuses a restored draft after its pool loads and preserves focus through later refreshes', async () => {
    const otherPool = {
      ...POOL,
      poolId: 'other-pool',
      name: 'BTC / USDC · 10 bps',
      settings: { ...POOL.settings, feeBps: '10' },
    };
    const waiting = swap({
      poolId: otherPool.poolId,
      poolName: otherPool.name,
      status: 'PREPARED',
      amountIn: '0.0500000000',
      arrivalSequence: null,
      submittedAt: null,
    });
    let resolvePool!: (pool: PoolDetail) => void;
    const delayedPool = new Promise<PoolDetail>((resolve) => {
      resolvePool = resolve;
    });
    const getPool = vi.fn<DexClient['pools']['get']>((poolId) =>
      poolId === otherPool.poolId ? delayedPool : Promise.resolve(POOL),
    );
    const quote = vi.fn<DexClient['swaps']['quote']>();
    const signTransaction = vi.fn<CantonWallet['signTransaction']>();
    const user = desk(
      {
        pools: {
          list: () =>
            Promise.resolve([POOL_SUMMARY, { ...POOL_SUMMARY, poolId: otherPool.poolId, name: otherPool.name }]),
          access: () =>
            Promise.resolve([POOL_ID, otherPool.poolId].map((poolId) => ({ poolId, hasAccess: true, request: null }))),
          get: getPool,
        },
        swaps: {
          activity: () => Promise.resolve({ items: [waiting], nextCursor: null }),
          get: () => Promise.resolve(waiting),
          prepare: () =>
            Promise.reject(new DomainError('The signing window has elapsed', 'CONFLICT', 'PREPARATION_EXPIRED')),
          quote,
        },
      },
      signingWallet({ signTransaction }),
    );

    await screen.findByRole('button', { name: 'Get a quote' });
    const pending = await screen.findByRole('list', { name: 'Awaiting your signature' });
    await user.click(within(pending).getByRole('button', { name: 'Continue' }));
    expect(await screen.findByText('Loading the pool…')).toBeVisible();
    expect(screen.queryByRole('list', { name: 'Awaiting your signature' })).not.toBeInTheDocument();

    await act(async () => resolvePool(otherPool));
    const heading = await screen.findByRole('heading', { name: 'Swap', level: 2 });
    expect(heading).toBeVisible();
    expect(heading).toHaveFocus();
    const amount = screen.getByLabelText('Amount in (BTC)');
    expect(amount).toHaveValue('0.05');
    expect(screen.getByRole('combobox', { name: 'Pool' })).toHaveTextContent(otherPool.name);
    expect(quote).not.toHaveBeenCalled();
    expect(signTransaction).not.toHaveBeenCalled();

    await user.click(amount);
    const reads = getPool.mock.calls.length;
    await act(async () => document.dispatchEvent(new Event('visibilitychange')));
    await waitFor(() => expect(getPool.mock.calls.length).toBeGreaterThan(reads));
    expect(amount).toHaveFocus();
    expect(amount).toHaveValue('0.05');
  });

  it('reads an expired preparation back before deciding that nothing was sent', async () => {
    const waiting = swap({
      status: 'PREPARED',
      arrivalSequence: null,
      submittedAt: null,
    });
    let current = waiting;
    const settled = swap({ status: 'SETTLED', amountOut: '2950' });
    const get = vi.fn<DexClient['swaps']['get']>(() => Promise.resolve(current));
    const prepare = vi.fn<DexClient['swaps']['prepare']>(() => {
      current = settled;
      return Promise.reject(new DomainError('The signing window has elapsed', 'CONFLICT', 'PREPARATION_EXPIRED'));
    });
    const quote = vi.fn<DexClient['swaps']['quote']>();
    const signTransaction = vi.fn<CantonWallet['signTransaction']>();
    const user = desk(
      {
        swaps: {
          activity: () => Promise.resolve({ items: [current], nextCursor: null }),
          get,
          prepare,
          quote,
        },
      },
      signingWallet({ signTransaction }),
    );

    const pending = await screen.findByRole('list', {
      name: 'Awaiting your signature',
    });
    await user.click(within(pending).getByRole('button', { name: 'Continue' }));

    await waitFor(() =>
      expect(screen.queryByRole('list', { name: 'Awaiting your signature' })).not.toBeInTheDocument(),
    );
    expect(
      get.mock.calls.filter(([swapId, options]) => swapId === waiting.swapId && options === undefined),
    ).toHaveLength(2);
    expect(screen.queryByText('Signing window closed')).not.toBeInTheDocument();
    expect(screen.queryByText('Nothing was sent')).not.toBeInTheDocument();
    expect(screen.queryByRole('list', { name: 'Awaiting your signature' })).not.toBeInTheDocument();
    expect(quote).not.toHaveBeenCalled();
    expect(signTransaction).not.toHaveBeenCalled();
  });

  it('skips a wallet prompt when a pending snapshot was already submitted in another tab', async () => {
    const waiting = swap({
      status: 'PREPARED',
      arrivalSequence: null,
      submittedAt: null,
    });
    let current = waiting;
    const get = vi.fn<DexClient['swaps']['get']>(() => Promise.resolve(current));
    const prepare = vi.fn<DexClient['swaps']['prepare']>();
    const signTransaction = vi.fn<CantonWallet['signTransaction']>();
    const user = desk(
      {
        swaps: {
          activity: () => Promise.resolve({ items: [current], nextCursor: null }),
          get,
          prepare,
        },
      },
      signingWallet({ signTransaction }),
    );

    const pending = await screen.findByRole('list', {
      name: 'Awaiting your signature',
    });
    current = swap({ status: 'UNRESOLVED' });
    await user.click(within(pending).getByRole('button', { name: 'Continue' }));

    await waitFor(() =>
      expect(screen.queryByRole('list', { name: 'Awaiting your signature' })).not.toBeInTheDocument(),
    );
    expect(get).toHaveBeenCalledWith(waiting.swapId);
    await waitFor(() => expect(get).toHaveBeenCalledWith(waiting.swapId, { signal: expect.any(AbortSignal) }));
    expect(prepare).not.toHaveBeenCalled();
    expect(signTransaction).not.toHaveBeenCalled();
    expect(screen.queryByText('Signing window closed')).not.toBeInTheDocument();
  });

  it('shows a pending-feed loading state and a contextual retry when the first read fails', async () => {
    const waiting = swap({
      status: 'PREPARED',
      arrivalSequence: null,
      submittedAt: null,
    });
    let rejectRead!: (error: Error) => void;
    const firstRead = new Promise<never>((_, reject) => {
      rejectRead = reject;
    });
    let first = true;
    const user = desk({
      swaps: {
        activity: (query) => {
          if (query?.status !== 'PREPARED')
            return Promise.resolve({
              items: [swap({ status: 'SETTLED' })],
              nextCursor: null,
            });
          if (first) {
            first = false;
            return firstRead;
          }
          return Promise.resolve({ items: [waiting], nextCursor: null });
        },
      },
    });

    expect(await screen.findByText('Loading pending swaps…')).toBeInTheDocument();
    expect(await screen.findByRole('button', { name: 'Get a quote' })).toBeInTheDocument();
    await act(async () => rejectRead(new Error('Pending requests could not be read.')));
    expect(await screen.findByText('Could not load pending swaps')).toBeInTheDocument();
    expect(screen.queryByRole('table', { name: 'Your swaps' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Try again' }));

    expect(await screen.findByRole('list', { name: 'Awaiting your signature' })).toBeInTheDocument();
    expect(screen.queryByText('Could not load pending swaps')).not.toBeInTheDocument();
  });

  it('loads live preparations without paging abandoned requests past their deadline', async () => {
    const abandoned = Array.from({ length: 20 }, (_, index) =>
      swap({
        swapId: `abandoned-${index}`,
        status: 'PREPARED',
        submittedAt: null,
        arrivalSequence: null,
        settlementDeadline: '2026-01-01T00:00:00Z',
      }),
    );
    const waiting = swap({ status: 'PREPARED', submittedAt: null, arrivalSequence: null });
    const pendingActivity = vi.fn<DexClient['activity']>().mockResolvedValue({
      items: [{ type: 'swap', request: waiting }],
      nextCursor: null,
    });
    const recentActivity = vi.fn<DexClient['swaps']['activity']>().mockResolvedValue({
      items: abandoned,
      nextCursor: 'more-abandoned-requests',
    });
    desk({ activity: pendingActivity, swaps: { activity: recentActivity } });

    const pending = await screen.findByRole('list', { name: 'Awaiting your signature' });
    expect(within(pending).getAllByRole('button', { name: 'Continue' })).toHaveLength(1);
    expect(pendingActivity).toHaveBeenCalledExactlyOnceWith(
      { status: 'PREPARED', unfinished: true, limit: 20 },
      { signal: expect.any(AbortSignal) },
    );
    expect(recentActivity).toHaveBeenCalledExactlyOnceWith({ limit: 20 }, { signal: expect.any(AbortSignal) });
    expect(screen.queryByText('Loading pending swaps…')).not.toBeInTheDocument();

    act(() => document.dispatchEvent(new Event('visibilitychange')));
    await waitFor(() => expect(pendingActivity).toHaveBeenCalledTimes(2));
    expect(recentActivity.mock.calls.every(([query]) => !query?.status && !query?.cursor)).toBe(true);
  });

  it('continues through a combined page containing only liquidity preparations', async () => {
    const liquidity = Array.from({ length: 20 }, (_, index) =>
      deposit({ requestId: `pending-deposit-${index}`, status: 'PREPARED', submittedAt: null }),
    );
    const waiting = swap({ status: 'PREPARED', submittedAt: null, arrivalSequence: null });
    const activity = vi.fn<DexClient['activity']>((query) =>
      Promise.resolve(
        query?.cursor === 'deposit:pending-deposit-19'
          ? { items: [{ type: 'swap', request: waiting }], nextCursor: null }
          : {
              items: liquidity.map((request) => ({ type: 'deposit' as const, request })),
              nextCursor: 'deposit:pending-deposit-19',
            },
      ),
    );
    desk({ activity });

    const pending = await screen.findByRole('list', { name: 'Awaiting your signature' });
    expect(within(pending).getAllByRole('button', { name: 'Continue' })).toHaveLength(1);
    expect(activity).toHaveBeenCalledTimes(2);
    expect(activity).toHaveBeenLastCalledWith(
      { status: 'PREPARED', unfinished: true, limit: 20, cursor: 'deposit:pending-deposit-19' },
      { signal: expect.any(AbortSignal) },
    );
  });

  it('follows pending cursors past locally elapsed requests so an older signature can continue', async () => {
    const lapsed = Array.from({ length: 20 }, (_, index) =>
      swap({
        swapId: `expired-prepared-${index}`,
        quoteId: `expired-quote-${index}`,
        status: 'PREPARED',
        submittedAt: null,
        arrivalSequence: null,
        settlementDeadline: '2026-01-01T00:00:00Z',
      }),
    );
    const waiting = swap({
      status: 'PREPARED',
      submittedAt: null,
      arrivalSequence: null,
    });
    let current = waiting;
    const activity = vi.fn<DexClient['swaps']['activity']>((query) => {
      if (query?.status !== 'PREPARED') return Promise.resolve({ items: [], nextCursor: null });
      return Promise.resolve(
        query.cursor === 'older-pending'
          ? {
              items: current.status === 'PREPARED' ? [current] : [],
              nextCursor: null,
            }
          : { items: lapsed, nextCursor: 'older-pending' },
      );
    });
    const prepare = vi.fn<DexClient['swaps']['prepare']>(() => Promise.resolve(PREPARATION));
    const submit = vi.fn<DexClient['swaps']['submit']>(() => {
      current = swap({ status: 'SUBMITTING' });
      return Promise.resolve(current);
    });
    const user = desk({
      swaps: { activity, get: () => Promise.resolve(current), prepare, submit },
    });

    const pending = await screen.findByRole('list', {
      name: 'Awaiting your signature',
    });
    expect(activity).toHaveBeenCalledWith(
      { status: 'PREPARED', limit: 20, cursor: 'older-pending' },
      expect.anything(),
    );
    expect(within(pending).getAllByRole('button', { name: 'Continue' })).toHaveLength(1);
    await user.click(within(pending).getByRole('button', { name: 'Continue' }));

    await waitFor(() => expect(submit).toHaveBeenCalledOnce());
    expect(prepare).toHaveBeenCalledExactlyOnceWith({
      quoteId: waiting.quoteId,
      minOut: waiting.minOut,
      settlementDeadline: waiting.settlementDeadline,
    });
  });

  it('refreshes pending requests when recent activity is already terminal', async () => {
    const waiting = swap({
      status: 'PREPARED',
      submittedAt: null,
      arrivalSequence: null,
    });
    let current = waiting;
    const old = swap({ swapId: 'old-terminal-swap', status: 'SETTLED' });
    const activity = vi.fn<DexClient['swaps']['activity']>((query) => {
      if (query?.status === 'PREPARED')
        return Promise.resolve({
          items: current.status === 'PREPARED' ? [current] : [],
          nextCursor: null,
        });
      return Promise.resolve({ items: [old], nextCursor: null });
    });
    desk({ swaps: { activity } });
    await screen.findByRole('list', { name: 'Awaiting your signature' });
    const reads = activity.mock.calls.filter(([query]) => query?.status === 'PREPARED').length;
    current = swap({ status: 'SETTLED' });

    await waitFor(
      () => expect(screen.queryByRole('list', { name: 'Awaiting your signature' })).not.toBeInTheDocument(),
      { timeout: 4_500 },
    );
    expect(activity.mock.calls.filter(([query]) => query?.status === 'PREPARED').length).toBeGreaterThan(reads);
    expect(screen.queryByRole('table', { name: 'Your swaps' })).not.toBeInTheDocument();
  }, 7_000);

  it('observes an uncertain continuation through UNRESOLVED to settlement outside recent activity', async () => {
    const waiting = swap({
      status: 'PREPARED',
      submittedAt: null,
      arrivalSequence: null,
    });
    const other = swap({
      swapId: 'other-pending',
      quoteId: 'other-quote',
      status: 'PREPARED',
      submittedAt: null,
      arrivalSequence: null,
    });
    const old = swap({ swapId: 'old-terminal-swap', status: 'SETTLED' });
    let current = waiting;
    let otherOpen = true;
    const balances = vi.fn<DexClient['tokens']['balances']>(() => Promise.resolve(BALANCES));
    const get = vi.fn<DexClient['swaps']['get']>((swapId) =>
      Promise.resolve(swapId === waiting.swapId ? current : other),
    );
    const submit = vi.fn<DexClient['swaps']['submit']>(() =>
      Promise.reject(new Error('Submission response was lost.')),
    );
    const signTransaction = vi.fn<CantonWallet['signTransaction']>(() =>
      Promise.resolve({
        signature: SIGNATURE,
        fingerprint: PREPARATION.publicKeyFingerprint,
      }),
    );
    const user = desk(
      {
        tokens: { balances },
        swaps: {
          activity: (query) => {
            if (query?.status === 'PREPARED')
              return Promise.resolve({
                items: [...(current.status === 'PREPARED' ? [current] : []), ...(otherOpen ? [other] : [])],
                nextCursor: null,
              });
            return Promise.resolve({ items: [old], nextCursor: null });
          },
          get,
          prepare: () => Promise.resolve(PREPARATION),
          submit,
        },
      },
      signingWallet({ signTransaction }),
    );
    const pending = await screen.findByRole('list', {
      name: 'Awaiting your signature',
    });
    await user.click(within(pending).getAllByRole('button', { name: 'Continue' })[0]!);

    expect(await screen.findByText('Sent, outcome unknown')).toBeInTheDocument();
    expect(within(pending).getByRole('button', { name: 'Retry submission' })).toBeEnabled();
    expect(within(pending).getByRole('button', { name: 'Continue' })).toBeEnabled();
    expect(signTransaction).toHaveBeenCalledOnce();
    expect(submit).toHaveBeenCalledOnce();

    current = swap({ status: 'UNRESOLVED' });
    otherOpen = false;
    await waitFor(() => expect(screen.queryByText('Sent, outcome unknown')).not.toBeInTheDocument(), {
      timeout: 4_500,
    });
    await waitFor(() =>
      expect(screen.queryByRole('list', { name: 'Awaiting your signature' })).not.toBeInTheDocument(),
    );
    const reads = balances.mock.calls.length;
    const requestReads = get.mock.calls.length;
    current = swap({ status: 'SETTLED', amountOut: '2950' });

    await waitFor(() => expect(get.mock.calls.length).toBeGreaterThan(requestReads), { timeout: 4_500 });
    await waitFor(() => expect(balances.mock.calls.length).toBeGreaterThan(reads));
    expect(get).toHaveBeenCalledWith(waiting.swapId, {
      signal: expect.any(AbortSignal),
    });
    expect(screen.queryByRole('table', { name: 'Your swaps' })).not.toBeInTheDocument();
    expect(signTransaction).toHaveBeenCalledOnce();
    expect(submit).toHaveBeenCalledOnce();
  }, 10_000);

  it('does not prepare or sign after access is lost while a continuation checks the existing request', async () => {
    const waiting = swap({
      status: 'PREPARED',
      submittedAt: null,
      arrivalSequence: null,
    });
    let completeRead!: (swap: Swap) => void;
    const pendingRead = new Promise<Swap>((resolve) => {
      completeRead = resolve;
    });
    let hasAccess = true;
    const prepare = vi.fn<DexClient['swaps']['prepare']>();
    const signTransaction = vi.fn<CantonWallet['signTransaction']>();
    const user = desk(
      {
        pools: {
          access: () => Promise.resolve([{ poolId: POOL_ID, hasAccess, request: null }]),
        },
        swaps: {
          activity: () => Promise.resolve({ items: [waiting], nextCursor: null }),
          get: () => pendingRead,
          prepare,
        },
      },
      signingWallet({ signTransaction }),
    );
    const pending = await screen.findByRole('list', {
      name: 'Awaiting your signature',
    });
    await user.click(within(pending).getByRole('button', { name: 'Continue' }));
    hasAccess = false;
    await act(async () => document.dispatchEvent(new Event('visibilitychange')));
    expect(await screen.findByText('Pool access is required.')).toBeInTheDocument();
    await act(async () => completeRead(waiting));

    expect(within(pending).getByRole('button', { name: 'Continue' })).toBeDisabled();
    expect(prepare).not.toHaveBeenCalled();
    expect(signTransaction).not.toHaveBeenCalled();
  });

  it('retries confirmation after a lost continuation reply without asking for another signature', async () => {
    const waiting = swap({
      status: 'PREPARED',
      submittedAt: null,
      arrivalSequence: null,
    });
    const other = swap({
      swapId: 'other-pending',
      quoteId: 'other-quote',
      status: 'PREPARED',
      submittedAt: null,
      arrivalSequence: null,
    });
    let observed = false;
    let confirmed = false;
    const get = vi.fn<DexClient['swaps']['get']>((_swapId, options) => {
      if (!options) return Promise.resolve(waiting);
      if (!observed) {
        observed = true;
        return Promise.reject(new Error('Confirmation service unavailable.'));
      }
      confirmed = true;
      return Promise.resolve(swap({ status: 'UNRESOLVED' }));
    });
    const submit = vi.fn<DexClient['swaps']['submit']>(() =>
      Promise.reject(new Error('Submission response was lost.')),
    );
    const signTransaction = vi.fn<CantonWallet['signTransaction']>(() =>
      Promise.resolve({
        signature: SIGNATURE,
        fingerprint: PREPARATION.publicKeyFingerprint,
      }),
    );
    const user = desk(
      {
        swaps: {
          activity: (query) =>
            Promise.resolve({
              items:
                query?.status === 'PREPARED'
                  ? [...(confirmed ? [] : [waiting]), other]
                  : [confirmed ? swap({ status: 'UNRESOLVED' }) : waiting],
              nextCursor: null,
            }),
          get,
          prepare: () => Promise.resolve(PREPARATION),
          submit,
        },
      },
      signingWallet({ signTransaction }),
    );

    const pending = await screen.findByRole('list', {
      name: 'Awaiting your signature',
    });
    await user.click(within(pending).getAllByRole('button', { name: 'Continue' })[0]!);
    expect(
      await screen.findByText('Confirmation could not be read. The request is still being checked.'),
    ).toBeInTheDocument();
    expect(within(pending).getByRole('button', { name: 'Retry submission' })).toBeEnabled();
    await user.click(screen.getByRole('button', { name: 'Try again' }));

    await waitFor(() => expect(screen.queryByText('Sent, outcome unknown')).not.toBeInTheDocument());
    expect(screen.queryByText('Submission response was lost.')).not.toBeInTheDocument();
    expect(
      screen.queryByText('Confirmation could not be read. The request is still being checked.'),
    ).not.toBeInTheDocument();
    expect(
      within(screen.getByRole('list', { name: 'Awaiting your signature' })).getByRole('button', { name: 'Continue' }),
    ).toBeEnabled();
    expect(signTransaction).toHaveBeenCalledOnce();
    expect(submit).toHaveBeenCalledOnce();
  });

  it('keeps a sent PREPARED request observed when it leaves the unfinished feed at its deadline', async () => {
    const deadline = Date.parse(QUOTE.settlementDeadline);
    const now = vi.spyOn(Date, 'now').mockReturnValue(deadline - 60_000);
    try {
      const waiting = swap({ status: 'PREPARED', submittedAt: null, arrivalSequence: null });
      const activity = vi.fn<DexClient['activity']>(() =>
        Promise.resolve({
          items: Date.now() < deadline ? [{ type: 'swap', request: waiting }] : [],
          nextCursor: null,
        }),
      );
      const get = vi.fn<DexClient['swaps']['get']>().mockResolvedValue(waiting);
      const submit = vi.fn<DexClient['swaps']['submit']>().mockRejectedValue(new Error('Submission reply was lost.'));
      const signTransaction = vi.fn<CantonWallet['signTransaction']>().mockResolvedValue({
        signature: SIGNATURE,
        fingerprint: PREPARATION.publicKeyFingerprint,
      });
      const user = desk(
        {
          activity,
          swaps: {
            get,
            prepare: () => Promise.resolve({ ...PREPARATION, expiresAt: QUOTE.settlementDeadline }),
            submit,
          },
        },
        signingWallet({ signTransaction }),
      );
      const pending = await screen.findByRole('list', { name: 'Awaiting your signature' });
      await user.click(within(pending).getByRole('button', { name: 'Continue' }));
      expect(await screen.findByText('Sent, outcome unknown')).toBeInTheDocument();
      expect(within(pending).getByRole('button', { name: 'Retry submission' })).toBeEnabled();
      await waitFor(() => expect(get).toHaveBeenCalledWith(waiting.swapId, { signal: expect.any(AbortSignal) }));

      const reads = get.mock.calls.length;
      now.mockReturnValue(deadline);
      act(() => document.dispatchEvent(new Event('visibilitychange')));
      await waitFor(() => expect(screen.queryByRole('button', { name: 'Continue' })).not.toBeInTheDocument());
      await waitFor(() => expect(get.mock.calls.length).toBeGreaterThan(reads));
      expect(screen.getByText('Sent, outcome unknown')).toBeInTheDocument();
      expect(signTransaction).toHaveBeenCalledOnce();
      submit.mockRejectedValueOnce(
        new DomainError('The settlement deadline has elapsed', 'CONFLICT', 'DEADLINE_ELAPSED'),
      );
      await user.click(screen.getByRole('button', { name: 'Retry submission' }));
      expect(submit).toHaveBeenCalledTimes(2);
      expect(submit.mock.calls[1]).toEqual(submit.mock.calls[0]);
      expect(signTransaction).toHaveBeenCalledOnce();
      expect(await screen.findByRole('button', { name: 'Get a quote' })).toBeEnabled();
      expect(screen.getByLabelText('Amount in (BTC)')).toHaveValue('0.05');
      expect(screen.queryByText('Sent, outcome unknown')).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Retry submission' })).not.toBeInTheDocument();
      user.remountDesk();
      expect(await screen.findByRole('button', { name: 'Get a quote' })).toBeEnabled();
      expect(screen.queryByText('Sent, outcome unknown')).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Retry submission' })).not.toBeInTheDocument();
    } finally {
      now.mockRestore();
    }
  });

  it('shows another pending request refusal while an earlier submission is still uncertain', async () => {
    const waiting = swap({
      status: 'PREPARED',
      submittedAt: null,
      arrivalSequence: null,
    });
    const other = swap({
      swapId: 'other-pending',
      quoteId: 'other-quote',
      status: 'PREPARED',
      submittedAt: null,
      arrivalSequence: null,
    });
    const user = desk({
      swaps: {
        activity: () => Promise.resolve({ items: [waiting, other], nextCursor: null }),
        get: (swapId) => Promise.resolve(swapId === waiting.swapId ? waiting : other),
        prepare: ({ quoteId }) =>
          quoteId === waiting.quoteId ? Promise.resolve(PREPARATION) : Promise.reject(PAUSE_REFUSED),
        submit: () => Promise.reject(new Error('Submission response was lost.')),
      },
    });
    const pending = await screen.findByRole('list', {
      name: 'Awaiting your signature',
    });
    await user.click(within(pending).getAllByRole('button', { name: 'Continue' })[0]!);
    expect(await screen.findByText('Sent, outcome unknown')).toBeInTheDocument();
    await user.click(within(pending).getByRole('button', { name: 'Continue' }));

    expect(await screen.findByText('Pool paused')).toBeInTheDocument();
    expect(screen.getByText('Sent, outcome unknown')).toBeInTheDocument();
    expect(within(pending).getByRole('button', { name: 'Retry submission' })).toBeEnabled();
    expect(within(pending).getByRole('button', { name: 'Continue' })).toBeEnabled();
  });

  it('leaves the request of the quote the ticket holds to the ticket', async () => {
    const user = desk({
      swaps: {
        quote: () => Promise.resolve(QUOTE),
        activity: () =>
          Promise.resolve({
            items: [swap({ status: 'PREPARED', arrivalSequence: null })],
            nextCursor: null,
          }),
      },
    });

    expect(await screen.findByRole('list', { name: 'Awaiting your signature' })).toBeInTheDocument();
    await quoteFor(user, '0.05');
    expect(await screen.findByRole('button', { name: 'Request swap' })).toBeInTheDocument();
    expect(screen.queryByRole('list', { name: 'Awaiting your signature' })).not.toBeInTheDocument();
  });

  it('offers no continue without pool access, and says why', async () => {
    const prepare = vi.fn();
    const user = desk({
      onboarding: { mine: () => Promise.resolve(withoutAccess()) },
      pools: {
        access: () => Promise.resolve([{ poolId: POOL_ID, hasAccess: false, request: null }]),
      },
      swaps: {
        activity: () =>
          Promise.resolve({
            items: [swap({ status: 'PREPARED', arrivalSequence: null })],
            nextCursor: null,
          }),
        prepare,
      },
    });

    const pending = await screen.findByRole('list', {
      name: 'Awaiting your signature',
    });
    const button = within(pending).getByRole('button', { name: 'Continue' });
    expect(button).toBeDisabled();
    expect(button).toHaveAccessibleDescription(expect.stringContaining('Pool access is required.'));
    await user.click(button);
    expect(prepare).not.toHaveBeenCalled();
  });

  it('leaves out a never-signed request once its deadline has passed', async () => {
    const lapsed = swap({
      swapId: 'swap-lapsed',
      status: 'PREPARED',
      arrivalSequence: null,
      settlementDeadline: '2026-01-01T00:00:00Z',
    });
    portfolioHistory({
      swaps: {
        activity: () => Promise.resolve({ items: [lapsed, swap()], nextCursor: null }),
      },
    });

    const history = await screen.findByRole('table', { name: 'Your swaps' });
    expect(within(history).getAllByRole('row')).toHaveLength(2);
    expect(within(history).queryByRole('cell', { name: 'Awaiting your signature' })).not.toBeInTheDocument();
  });

  it('keeps the Trade form available after an unsigned request deadline passes', async () => {
    const lapsed = swap({
      swapId: 'swap-lapsed',
      status: 'PREPARED',
      arrivalSequence: null,
      settlementDeadline: '2026-01-01T00:00:00Z',
    });
    const activity = vi.fn<DexClient['swaps']['activity']>(() =>
      Promise.resolve({ items: [lapsed], nextCursor: null }),
    );
    desk({ swaps: { activity } });

    expect(await screen.findByRole('button', { name: 'Get a quote' })).toBeEnabled();
    await waitFor(() => expect(activity).toHaveBeenCalledWith({ status: 'PREPARED', limit: 20 }, expect.anything()));
    await waitFor(() => expect(screen.queryByText('Loading pending swaps…')).not.toBeInTheDocument());
    expect(screen.queryByRole('list', { name: 'Awaiting your signature' })).not.toBeInTheDocument();
    expect(screen.queryByRole('table', { name: 'Your swaps' })).not.toBeInTheDocument();
  });

  it('offers no reclaim once pool access lapses, and signs nothing', async () => {
    const prepareCancellation = vi.fn();
    const signTransaction = vi.fn();
    const user = portfolioHistory(
      {
        onboarding: { mine: () => Promise.resolve(withoutAccess()) },
        pools: {
          access: () => Promise.resolve([{ poolId: POOL_ID, hasAccess: false, request: null }]),
        },
        swaps: {
          activity: () =>
            Promise.resolve({
              items: [swap({ status: 'EXPIRED', canWithdraw: true })],
              nextCursor: null,
            }),
          prepareCancellation,
        },
      },
      signingWallet({ signTransaction }),
    );

    const reclaim = await screen.findByRole('button', { name: 'Reclaim' });
    expect(reclaim).toBeDisabled();
    await user.click(reclaim);
    expect(prepareCancellation).not.toHaveBeenCalled();
    expect(signTransaction).not.toHaveBeenCalled();
  });
});

describe('which pools are open', () => {
  it('offers only a pool the ledger has confirmed access to', async () => {
    const list = vi
      .fn()
      .mockRejectedValueOnce(new Error('Pool catalogue unavailable'))
      .mockResolvedValue([POOL_SUMMARY]);
    const user = desk({
      pools: {
        list,
        access: () => Promise.resolve([{ poolId: POOL_ID, hasAccess: false, request: null }]),
      },
      onboarding: {
        mine: () =>
          Promise.resolve(
            onboarded({
              ledgerSteps: onboarded().ledgerSteps.map((step) => ({
                ...step,
                status: 'PENDING' as const,
              })),
            }),
          ),
      },
    });

    expect(await screen.findByText('Pool catalogue unavailable')).toBeInTheDocument();
    expect(screen.queryByText('No pools are open to you')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('No pools are open to you')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Get a quote' })).not.toBeInTheDocument();
  });
});

describe('a submission whose reply never arrives', () => {
  it('confirms a lost response outside the recent page and keeps observing its settlement', async () => {
    let sent = swap({ status: 'PREPARED', submittedAt: null });
    const recent = Array.from({ length: 20 }, (_, index) =>
      swap({ swapId: `recent-swap-${index}`, quoteId: `recent-quote-${index}`, status: 'SETTLED' }),
    );
    const activity = vi.fn<DexClient['swaps']['activity']>().mockResolvedValue({ items: recent, nextCursor: 'older' });
    const get = vi.fn<DexClient['swaps']['get']>(async () => sent);
    const submit = vi.fn<DexClient['swaps']['submit']>().mockRejectedValue(new Error('Connection lost'));
    const signTransaction = vi.fn<CantonWallet['signTransaction']>(async () => ({
      signature: SIGNATURE,
      fingerprint: PREPARATION.publicKeyFingerprint,
    }));
    const user = desk(
      {
        activity: async () => ({ items: [], nextCursor: null }),
        swaps: {
          quote: async () => QUOTE,
          prepare: async () => PREPARATION,
          submit,
          get,
          activity,
        },
      },
      signingWallet({ signTransaction }),
    );

    await quoteFor(user, '0.05');
    await user.click(await screen.findByRole('button', { name: 'Request swap' }));
    expect(await screen.findByText('Sent, outcome unknown')).toBeVisible();
    expect(screen.getByRole('button', { name: 'New swap' })).toBeDisabled();

    vi.useFakeTimers();
    try {
      sent = swap({ status: 'READY' });
      await act(async () => document.dispatchEvent(new Event('visibilitychange')));

      expect(screen.queryByText('Sent, outcome unknown')).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Retry submission' })).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'New swap' })).toBeEnabled();
      expect(screen.getByText('Assets locked. Waiting for the venue operator to settle your swap.')).toBeVisible();
      const activityReads = activity.mock.calls.length;
      const directReads = get.mock.calls.length;

      await act(async () => vi.advanceTimersByTimeAsync(PENDING_OPERATION_POLL_MS));

      expect(activity).toHaveBeenCalledTimes(activityReads);
      expect(get).toHaveBeenCalledTimes(directReads + 1);
      sent = swap({ status: 'SETTLED', amountOut: '2950' });
      await act(async () => vi.advanceTimersByTimeAsync(PENDING_OPERATION_POLL_MS));

      expect(screen.getByLabelText('Amount in (BTC)')).toHaveValue('');
      expect(screen.getByRole('button', { name: 'Get a quote' })).toBeEnabled();
      expect(screen.queryByText('Sent, outcome unknown')).not.toBeInTheDocument();
      // Settlement releases the ticket's read. The pending observer takes
      // ownership once, records final evidence and refreshes activity once.
      expect(activity).toHaveBeenCalledTimes(activityReads + 1);
      expect(get).toHaveBeenCalledTimes(directReads + 3);
      await act(async () => vi.advanceTimersByTimeAsync(60_000));
      expect(activity).toHaveBeenCalledTimes(activityReads + 1);
      expect(get).toHaveBeenCalledTimes(directReads + 3);
      expect(signTransaction).toHaveBeenCalledOnce();
      expect(submit).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it('recovers the request from the venue rather than asking for another signature, unlike a pause refusal', async () => {
    let history: Swap[] = [];
    const quote = vi.fn<DexClient['swaps']['quote']>().mockResolvedValue(QUOTE);
    const prepare = vi.fn<DexClient['swaps']['prepare']>().mockResolvedValue(PREPARATION);
    const signTransaction = vi.fn<CantonWallet['signTransaction']>(() =>
      Promise.resolve({
        signature: SIGNATURE,
        fingerprint: PREPARATION.publicKeyFingerprint,
      }),
    );
    const submit = vi
      .fn()
      .mockRejectedValueOnce(PAUSE_REFUSED)
      .mockRejectedValueOnce(new DomainError('The signing window has elapsed', 'CONFLICT', 'PREPARATION_EXPIRED'))
      .mockRejectedValueOnce(new DomainError('The settlement deadline has elapsed', 'CONFLICT', 'DEADLINE_ELAPSED'))
      .mockRejectedValue(new Error('The venue could not be reached.'));

    const user = desk(
      {
        swaps: {
          quote,
          prepare,
          submit,
          get: async () => history[0] ?? swap({ status: 'PREPARED', submittedAt: null }),
          activity: () => Promise.resolve({ items: history, nextCursor: null }),
        },
      },
      signingWallet({ signTransaction }),
    );

    await quoteFor(user, '0.05');
    await user.click(await screen.findByRole('button', { name: 'Request swap' }));

    // A pause refusal is the venue's answer that nothing was sent.
    expect(await screen.findByText('Pool paused')).toBeInTheDocument();
    expect(screen.queryByText('Sent, outcome unknown')).not.toBeInTheDocument();
    for (const title of ['Signing window closed', 'Deadline elapsed']) {
      await user.click(screen.getByRole('button', { name: 'Request swap' }));
      expect(await screen.findByText(title)).toBeInTheDocument();
      expect(screen.queryByText('Sent, outcome unknown')).not.toBeInTheDocument();
      expect(screen.getByLabelText('Amount in (BTC)')).toHaveValue('0.05');
      await user.click(screen.getByRole('button', { name: 'Get a quote' }));
      await screen.findByRole('button', { name: 'Request swap' });
    }
    await user.click(screen.getByRole('button', { name: 'Request swap' }));

    expect(await screen.findByText('Sent, outcome unknown')).toBeInTheDocument();
    // Nothing here may be signed again: that would be a second request.
    expect(screen.getByRole('button', { name: 'New swap' })).toBeDisabled();

    submit.mockRejectedValueOnce(PAUSE_REFUSED);
    await user.click(screen.getByRole('button', { name: 'Retry submission' }));
    expect(await screen.findByText(PAUSE_REFUSED.message)).toBeInTheDocument();
    expect(screen.getByText('Sent, outcome unknown')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'New swap' })).toBeDisabled();
    expect(signTransaction).toHaveBeenCalledTimes(4);

    submit.mockRejectedValueOnce(new DomainError('Signing window closed', 'CONFLICT', 'PREPARATION_EXPIRED'));
    await user.click(screen.getByRole('button', { name: 'Retry submission' }));
    expect(submit.mock.calls[4]).toEqual(submit.mock.calls[3]);
    expect(submit.mock.calls[5]).toEqual(submit.mock.calls[3]);
    expect(await screen.findByText('Signing window closed')).toBeInTheDocument();
    expect(screen.getByText('Nothing was sent. Get a new quote to continue with the same amount.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Get a quote' })).toBeEnabled();
    expect(screen.getByLabelText('Amount in (BTC)')).toHaveValue('0.05');
    expect(screen.queryByText('Sent, outcome unknown')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Retry submission' })).not.toBeInTheDocument();

    user.remountDesk();
    expect(await screen.findByRole('button', { name: 'Get a quote' })).toBeEnabled();
    expect(screen.queryByText('Sent, outcome unknown')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Retry submission' })).not.toBeInTheDocument();
    const freshQuote = { ...QUOTE, quoteId: 'fresh-quote' };
    const freshPreparation = { ...PREPARATION, preparationId: 'fresh-preparation', swapId: 'fresh-swap' };
    quote.mockResolvedValueOnce(freshQuote);
    prepare.mockResolvedValueOnce(freshPreparation);
    submit.mockImplementationOnce(async () => {
      const accepted = swap({ swapId: freshPreparation.swapId, quoteId: freshQuote.quoteId, status: 'READY' });
      history = [accepted];
      return accepted;
    });
    await quoteFor(user, '0.05');
    await user.click(await screen.findByRole('button', { name: 'Request swap' }));

    expect(await screen.findAllByText('Queued for settlement', {}, { timeout: 10_000 })).not.toHaveLength(0);
    await waitFor(() => expect(screen.queryByText('Sent, outcome unknown')).not.toBeInTheDocument());
    expect(signTransaction).toHaveBeenCalledTimes(5);
    expect(submit).toHaveBeenCalledTimes(7);
    expect(submit.mock.calls[6]![0]).toEqual({ preparationId: freshPreparation.preparationId, signature: SIGNATURE });
  });

  it('reconciles the original request when the venue refuses to prepare the quote again', async () => {
    const signTransaction = vi.fn<CantonWallet['signTransaction']>();
    const user = desk(
      {
        swaps: {
          quote: () => Promise.resolve(QUOTE),
          prepare: () =>
            Promise.reject(new DomainError('This preparation has expired', 'CONFLICT', 'PREPARATION_EXPIRED')),
          activity: () =>
            Promise.resolve({
              items: [swap({ status: 'UNRESOLVED' })],
              nextCursor: null,
            }),
        },
      },
      signingWallet({ signTransaction }),
    );

    await quoteFor(user, '0.05');
    await user.click(await screen.findByRole('button', { name: 'Request swap' }));

    expect(await screen.findByText('This quote already has a request')).toBeInTheDocument();
    // A dispatched submission can still recover to READY, so nothing is signed
    // until that request has an outcome.
    expect(screen.getByRole('button', { name: /^(Request|New) swap$/ })).toBeDisabled();
    expect(signTransaction).not.toHaveBeenCalled();
    expect(screen.queryByRole('table', { name: 'Your swaps' })).not.toBeInTheDocument();
  });
});

describe('what the ledger does to a balance', () => {
  it('reads holdings again when a queued request settles', async () => {
    const previous = swap({
      swapId: 'swap-previous',
      status: 'SETTLED',
      amountOut: '2941.176470',
    });
    let history: Swap[] = [previous, swap({ status: 'READY' })];
    let held = BALANCES;
    const balances = vi.fn(() => Promise.resolve(held));

    portfolioHistory({
      tokens: { balances, faucetStatus: () => Promise.resolve(CLAIMED) },
      swaps: {
        activity: () => Promise.resolve({ items: history, nextCursor: null }),
      },
    });

    const activity = await screen.findByRole('table', { name: 'Your swaps' });
    const row = within(activity).getByRole('button', { name: 'Details for swap swap-0001' }).closest('tr')!;
    expect(within(row).getByRole('cell', { name: 'Queued for settlement' })).toBeInTheDocument();
    expect(within(row).queryByRole('cell', { name: 'Settled' })).not.toBeInTheDocument();
    const previousRow = within(activity)
      .getByRole('button', { name: `Details for swap ${previous.swapId}` })
      .closest('tr')!;
    expect(within(previousRow).getByRole('cell', { name: 'Settled' })).toBeInTheDocument();
    const reads = balances.mock.calls.length;

    history = [previous, swap({ status: 'SETTLED', amountOut: '2950.123456' })];
    held = {
      ...BALANCES,
      balances: [
        {
          instrument: BTC,
          symbol: 'BTC',
          decimals: 8,
          available: '0.05',
          locked: '0',
          total: '0.05',
        },
        {
          instrument: USDC,
          symbol: 'USDC',
          decimals: 6,
          available: '12950.123456',
          locked: '0',
          total: '12950.123456',
        },
      ],
    };

    // The poll notices the settlement, and the holdings follow from it.
    expect(await within(row).findByRole('cell', { name: 'Settled' }, { timeout: 10_000 })).toBeInTheDocument();
    await waitFor(() => expect(balances.mock.calls.length).toBeGreaterThan(reads));
    const holdings = screen.getByRole('list', { name: 'Balances' });
    const bitcoin = within(holdings).getByText('BTC').closest('li')!;
    const dollars = within(holdings).getByText('USDC').closest('li')!;
    await waitFor(() => expect(within(bitcoin).getByText('Available').nextElementSibling).toHaveTextContent('0.05'));
    expect(within(dollars).getByText('Available').nextElementSibling).toHaveTextContent('12,950.123456');
  });
});

describe('reaching an old request', () => {
  it('pages back to one no page of newer requests would show', async () => {
    const newest = Array.from({ length: 20 }, (_, index) =>
      swap({
        swapId: `swap-new-${index}`,
        status: 'SETTLED',
        amountOut: '2941.176470',
      }),
    );
    const oldest = swap({
      swapId: 'swap-old-0001',
      status: 'EXPIRED',
      canWithdraw: true,
    });
    const prepareCancellation = vi.fn(() => Promise.resolve({ ...PREPARATION, action: 'WITHDRAW' as const }));
    const submitCancellation = vi.fn(() => Promise.resolve(swap({ status: 'WITHDRAWING' })));

    const user = portfolioHistory({
      swaps: {
        activity: (query) =>
          Promise.resolve(
            query?.cursor === undefined
              ? { items: newest, nextCursor: 'cursor-page-2' }
              : { items: [oldest], nextCursor: null },
          ),
        prepareCancellation,
        submitCancellation,
      },
    });

    // Nothing reclaimable is on the newest page.
    const history = await screen.findByRole('table', { name: 'Your swaps' });
    expect(within(history).getAllByRole('row')).toHaveLength(newest.length + 1);
    for (const request of newest) {
      const row = within(history)
        .getByRole('button', { name: `Details for swap ${request.swapId}` })
        .closest('tr')!;
      expect(within(row).getByRole('cell', { name: 'Settled' })).toBeInTheDocument();
    }
    expect(screen.queryByRole('button', { name: 'Reclaim' })).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Older' }));

    await user.click(await screen.findByRole('button', { name: 'Reclaim' }));
    await waitFor(() => expect(prepareCancellation).toHaveBeenCalledWith(oldest.swapId));
    expect(submitCancellation).toHaveBeenCalledWith(oldest.swapId, {
      preparationId: PREPARATION.preparationId,
      signature: SIGNATURE,
    });
  });
});
