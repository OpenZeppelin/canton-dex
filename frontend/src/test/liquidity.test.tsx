import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { App } from '../App';
import { DexProvider, KeycloakRuntime, type Session } from '../app/runtime';
import type { AuthAdapter, AuthState } from '../auth/types';
import { LiquidityDesk } from '../features/liquidity/LiquidityDesk';
import { LiquidityHistory } from '../features/liquidity/LiquidityHistory';
import { KeyIndexControl } from '../features/wallet/KeyIndexControl';
import { accessStep } from '../lib/api/ledger-steps';
import type { DexClient } from '../lib/api/port';
import {
  DomainError,
  type DepositRequest,
  type FaucetResult,
  type LpPositions,
} from '../lib/api/types';
import type { CantonWallet } from '../wallet/types';
import { keycloakSession, testClient } from './clients';
import { testWallet } from './wallets';
import {
  ACCESS_REFUSED,
  BALANCES,
  BTC,
  deposit,
  DEPOSIT_PREPARATION,
  DEPOSIT_QUOTE,
  EMPTY_POOL,
  FINGERPRINT,
  LP,
  onboarded,
  PAUSE_REFUSED,
  PAUSED_AT,
  position,
  POOL,
  POOL_ID,
  POOL_SUMMARY,
  PREPARED_HASH,
  TRADER,
  USDC,
  withdrawal,
  WITHDRAWAL_PREPARATION,
  WITHDRAWAL_QUOTE,
  withoutAccess,
} from './venue-fixtures';

const SIGNATURE = 'MEQCIBEiM0RVZneImaq7zN3u/wACIDNEVWZ3iJmqu8zd7v8AESIz';
const CLAIMED: FaucetResult = { status: 'COMPLETED', updateId: null, errorCode: null, error: null };
const NO_HISTORY = () => Promise.resolve({ items: [], nextCursor: null });

type Parts = Parameters<typeof testClient>[0];

function liquidityClient(parts: Parts = {}): DexClient {
  return testClient({
    me: () => Promise.resolve(TRADER),
    ...parts,
    onboarding: { mine: () => Promise.resolve(onboarded()), ...parts.onboarding },
    pools: {
      access: () => Promise.resolve([{poolId: POOL_ID, hasAccess: true, request: null}]),
      list: () => Promise.resolve([POOL_SUMMARY]),
      get: () => Promise.resolve(EMPTY_POOL),
      ...parts.pools,
    },
    tokens: {
      balances: () => Promise.resolve(BALANCES),
      faucetStatus: () => Promise.resolve(CLAIMED),
      ...parts.tokens,
    },
    lp: {
      positions: () => Promise.resolve({ items: [], asOfOffset: 4821 }),
      deposits: NO_HISTORY,
      withdrawals: NO_HISTORY,
      ...parts.lp,
    },
  });
}

function signingWallet(overrides: Partial<CantonWallet> = {}): CantonWallet {
  return testWallet({
    connect: () => Promise.resolve(),
    signTransaction: () => Promise.resolve({ signature: SIGNATURE, fingerprint: FINGERPRINT }),
    ...overrides,
  });
}

function desk(parts: Parts = {}, wallet: CantonWallet = signingWallet(), beside?: ReactNode) {
  const session: Session = { mode: 'keycloak', current: TRADER, loading: false };
  render(
    <DexProvider client={liquidityClient(parts)} session={session} wallet={wallet}>
      {beside}
      <LiquidityDesk onGoToOnboarding={() => {}} />
    </DexProvider>,
  );
  return userEvent.setup();
}

/** One card's own section, so a label outside it never satisfies a query. */
async function card(title: string): Promise<HTMLElement> {
  if (title === 'Your deposits' || title === 'Your withdrawals') {
    const user = userEvent.setup();
    if (screen.queryByRole('dialog')) {
      await user.keyboard('{Escape}');
      await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    }
    await user.click(await screen.findByRole('tab', { name: 'Activity' }));
    await user.click(await screen.findByRole('tab', { name: title === 'Your deposits' ? 'Deposits' : 'Withdrawals' }));
  }
  const heading = await screen.findByRole('heading', { name: title });
  return heading.closest<HTMLElement>('[data-slot="card"]')!;
}

async function openManage(user: ReturnType<typeof userEvent.setup>) {
  if (!screen.queryByRole('dialog', { name: /^Manage position/ })) {
    await user.click(await screen.findByRole('button', { name: 'Add liquidity' }));
  }
}

async function openDeposit(user: ReturnType<typeof userEvent.setup>) {
  await openManage(user);
  const edit = screen.queryByRole('button', { name: 'Edit amounts' });
  const next = screen.queryByRole('button', { name: 'New deposit' });
  if (edit || next) await user.click((edit ?? next)!);
}

async function openWithdrawal(user: ReturnType<typeof userEvent.setup>, poolName = POOL.name) {
  await user.click(await screen.findByRole('button', { name: `Manage position · ${poolName}` }));
  await user.click(screen.getByRole('tab', { name: 'Remove liquidity' }));
}

async function quoteDeposit(user: ReturnType<typeof userEvent.setup>) {
  await openDeposit(user);
  await user.type(await screen.findByLabelText('Maximum BTC'), '0.05');
  await user.type(screen.getByLabelText('Maximum USDC'), '3000');
  await user.click(screen.getByRole('button', { name: 'Review deposit' }));
}

describe('where liquidity lives', () => {
  it('is a section of its own for a signed-in trader', async () => {
    const session = keycloakSession(TRADER);
    render(
      <DexProvider client={liquidityClient({ swaps: { activity: NO_HISTORY } })} session={session}>
        <App />
      </DexProvider>,
    );
    const user = userEvent.setup();

    const nav = await screen.findByRole('navigation', { name: 'Sections' });
    await user.click(within(nav).getByRole('button', { name: 'Portfolio' }));
    expect(await screen.findByRole('heading', { name: 'Your portfolio', level: 1 })).toBeInTheDocument();
  });

  it('signs with the key index chosen at registration, until another principal signs in', async () => {
    let publish: ((state: AuthState) => void) | undefined;
    const signedIn = (subject: string): AuthState => ({
      status: 'authenticated',
      principal: { issuer: 'http://localhost:18082/realms/Dex', subject, username: subject },
      error: null,
    });
    const auth: AuthAdapter = {
      start: async (onChange) => {
        publish = onChange;
        onChange(signedIn('alice'));
      },
      login: async () => {},
      register: async () => {},
      logout: async () => {},
      accessToken: async () => 'stub-token',
    };
    // Approved with no party yet, so onboarding offers the wallet registration.
    let onboarding = onboarded({ status: 'AWAITING_PARTY', party: null, ledgerSteps: [] });
    const signTransaction = vi.fn<CantonWallet['signTransaction']>(() =>
      Promise.resolve({ signature: SIGNATURE, fingerprint: FINGERPRINT }),
    );
    render(
      <KeycloakRuntime
        auth={auth}
        client={liquidityClient({
          onboarding: { mine: () => Promise.resolve(onboarding) },
          lp: {
            quoteDeposit: () => Promise.resolve(DEPOSIT_QUOTE),
            prepareDeposit: () => Promise.resolve(DEPOSIT_PREPARATION),
            submitDeposit: () => Promise.resolve(deposit({ status: 'SUBMITTING' })),
          },
        })}
        wallet={signingWallet({ signTransaction })}
      >
        <App />
      </KeycloakRuntime>,
    );
    const user = userEvent.setup();
    const section = async (name: string) => {
      await user.click(await within(await screen.findByRole('navigation', {
        name: name === 'Onboarding' ? 'Account' : 'Sections',
      })).findByRole('button', { name }));
    };

    await section('Onboarding');
    await user.click(await screen.findByRole('button', { name: 'Key details' }));
    const index = await screen.findByLabelText('Canton key index');
    await user.clear(index);
    await user.type(index, '3');

    // The party registered at index 3 is confirmed; that index signs from here on.
    onboarding = onboarded();
    await section('Portfolio');
    await quoteDeposit(user);
    await user.click(await screen.findByRole('button', { name: 'Request deposit' }));
    await waitFor(() => expect(signTransaction).toHaveBeenCalledTimes(1));
    expect(signTransaction.mock.calls[0]?.[1]).toBe(3);

    // Another principal is another reader, whose wallet starts at the first key.
    await screen.findByText('Submitting');
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    await act(async () => publish!(signedIn('bob')));
    await screen.findByText('Your portfolio');
    expect(screen.queryByRole('dialog', { name: /^Manage position/ })).not.toBeInTheDocument();
    await user.click(await screen.findByRole('button', { name: 'Account and settings' }));
    expect(await screen.findByLabelText('Canton key index')).toHaveValue(0);
  });
});

describe('a first deposit', () => {
  it('describes each token precision before entering an amount', async () => {
    const user = desk();
    await openDeposit(user);
    expect(screen.getByLabelText('Maximum BTC')).toHaveAccessibleDescription(/Up to 8 decimal places/);
    expect(screen.getByLabelText('Maximum USDC')).toHaveAccessibleDescription(/Up to 6 decimal places/);
    expect(screen.getByLabelText('Maximum BTC')).not.toHaveAttribute('aria-invalid');
  });

  it('fills each maximum with the exact available balance and retires an earlier quote', async () => {
    const quoteDepositCall = vi.fn(() => Promise.resolve(DEPOSIT_QUOTE));
    const available = ['0.00000001', '123456789012345.123456'];
    const user = desk({
      tokens: {
        balances: () => Promise.resolve({
          ...BALANCES,
          balances: BALANCES.balances.map((balance, index) => ({
            ...balance, available: available[index]!, total: available[index]!,
          })),
        }),
      },
      lp: { quoteDeposit: quoteDepositCall },
    });

    await openDeposit(user);
    await user.click(await screen.findByRole('button', { name: 'Max BTC' }));
    await user.click(screen.getByRole('button', { name: 'Max USDC' }));
    expect(screen.getByText(`${available[0]} BTC available`)).toBeInTheDocument();
    expect(screen.getByText('123,456,789,012,345.123456 USDC available')).toBeInTheDocument();
    expect(screen.getByLabelText('Maximum BTC')).toHaveValue(available[0]);
    expect(screen.getByLabelText('Maximum USDC')).toHaveValue(available[1]);
    await user.click(screen.getByRole('button', { name: 'Review deposit' }));
    expect(quoteDepositCall).toHaveBeenCalledWith(expect.objectContaining({
      maxBaseAmount: available[0], maxQuoteAmount: available[1],
    }));
    expect(await screen.findByRole('button', { name: 'Request deposit' })).toBeEnabled();

    await openDeposit(user);
    await user.click(screen.getByRole('button', { name: 'Max BTC' }));
    expect(screen.queryByRole('button', { name: 'Request deposit' })).not.toBeInTheDocument();
  });

  it('locks both maximum controls while a quote is pending', async () => {
    let finish!: (quote: typeof DEPOSIT_QUOTE) => void;
    const user = desk({ lp: { quoteDeposit: () => new Promise((resolve) => { finish = resolve; }) } });
    await quoteDeposit(user);
    expect(screen.getByRole('button', { name: 'Max BTC' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Max USDC' })).toBeDisabled();
    await act(async () => finish(DEPOSIT_QUOTE));
    await openDeposit(user);
    expect(screen.getByRole('button', { name: 'Max BTC' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Max USDC' })).toBeEnabled();
  });

  it('keeps grouping commas invalid in deposit amounts', async () => {
    const quoteDepositCall = vi.fn();
    const user = desk({ lp: { quoteDeposit: quoteDepositCall } });
    await openDeposit(user);
    await user.type(await screen.findByLabelText('Maximum BTC'), '0.05');
    await user.type(screen.getByLabelText('Maximum USDC'), '1,000');
    await user.click(screen.getByRole('button', { name: 'Review deposit' }));
    expect(screen.getByLabelText('Maximum USDC')).toHaveValue('1,000');
    expect(screen.getByLabelText('Maximum USDC')).toHaveAccessibleDescription(/omit commas/);
    expect(quoteDepositCall).not.toHaveBeenCalled();
  });

  it('shows the venue’s own terms, including the LP locked in the pool for good', async () => {
    const quoteDepositCall = vi.fn(() => Promise.resolve(DEPOSIT_QUOTE));
    const user = desk({ lp: { quoteDeposit: quoteDepositCall } });
    await openDeposit(user);

    expect(
      await screen.findByText('Empty pool · initial ratio 60,000.00 USDC per BTC'),
    ).toBeInTheDocument();
    await quoteDeposit(user);

    expect(quoteDepositCall).toHaveBeenCalledWith({
      poolId: POOL_ID,
      maxBaseAmount: '0.05',
      maxQuoteAmount: '3000',
      slippageBps: 50,
    });
    expect(await screen.findByText('Initial ratio')).toBeInTheDocument();
    expect(screen.getByText('Locked in the pool for good')).toBeInTheDocument();
    expect(screen.getByText('0.0000001 LP')).toBeInTheDocument();
    expect(screen.getByText('12.2474486745 LP')).toBeInTheDocument();
  });

  it('prepares with the quote’s bounds unchanged, signs its one hash and submits once', async () => {
    const prepareDeposit = vi.fn(() => Promise.resolve(DEPOSIT_PREPARATION));
    const submitDeposit = vi.fn(() => Promise.resolve(deposit({ status: 'SUBMITTING' })));
    const signTransaction = vi.fn<CantonWallet['signTransaction']>(() =>
      Promise.resolve({ signature: SIGNATURE, fingerprint: FINGERPRINT }),
    );
    const user = desk(
      { lp: { quoteDeposit: () => Promise.resolve(DEPOSIT_QUOTE), prepareDeposit, submitDeposit } },
      signingWallet({ signTransaction }),
    );

    await quoteDeposit(user);
    await user.click(await screen.findByRole('button', { name: 'Request deposit' }));

    await waitFor(() => expect(submitDeposit).toHaveBeenCalledTimes(1));
    // The ratio bounds are the venue's, sent back as given; nothing here edits them.
    expect(prepareDeposit).toHaveBeenCalledWith({
      quoteId: DEPOSIT_QUOTE.quoteId,
      minLpOut: DEPOSIT_QUOTE.minLpOut,
      minRatio: DEPOSIT_QUOTE.minRatio,
      maxRatio: DEPOSIT_QUOTE.maxRatio,
      settlementDeadline: DEPOSIT_QUOTE.settlementDeadline,
    });
    expect(signTransaction).toHaveBeenCalledTimes(1);
    expect(signTransaction.mock.calls[0]?.[0]).toBe(PREPARED_HASH);
    expect(submitDeposit).toHaveBeenCalledWith({
      preparationId: DEPOSIT_PREPARATION.preparationId,
      signature: SIGNATURE,
    });
    const notice = (await screen.findByText('Submitting')).closest<HTMLElement>('[role="alert"]')!;
    expect(notice.textContent).not.toMatch(/settled|minted|credited/i);
  });

  it('refuses a preparation for another key or another hashing scheme before it reaches the wallet', async () => {
    const signTransaction = vi.fn();
    const submitDeposit = vi.fn();
    const user = desk(
      {
        lp: {
          quoteDeposit: () => Promise.resolve(DEPOSIT_QUOTE),
          prepareDeposit: () =>
            Promise.resolve({ ...DEPOSIT_PREPARATION, hashingSchemeVersion: 2 }),
          submitDeposit,
        },
      },
      signingWallet({ signTransaction }),
    );

    await quoteDeposit(user);
    await user.click(await screen.findByRole('button', { name: 'Request deposit' }));

    expect(await screen.findByText(/hashing scheme 2/)).toBeInTheDocument();
    expect(signTransaction).not.toHaveBeenCalled();
    expect(submitDeposit).not.toHaveBeenCalled();
  });

  it('holds a lost reply as an unknown outcome and never signs it again', async () => {
    let history: DepositRequest[] = [];
    const submitDeposit = vi.fn(() => Promise.reject(new Error('The venue could not be reached.')));
    const signTransaction = vi.fn<CantonWallet['signTransaction']>(() =>
      Promise.resolve({ signature: SIGNATURE, fingerprint: FINGERPRINT }),
    );
    const user = desk(
      {
        lp: {
          quoteDeposit: () => Promise.resolve(DEPOSIT_QUOTE),
          prepareDeposit: () => Promise.resolve(DEPOSIT_PREPARATION),
          submitDeposit,
          deposits: () => Promise.resolve({ items: history, nextCursor: null }),
        },
      },
      signingWallet({ signTransaction }),
    );

    await quoteDeposit(user);
    await user.click(await screen.findByRole('button', { name: 'Request deposit' }));

    expect(await screen.findByText('Checking confirmation')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Request deposit' })).toBeDisabled();

    // Seen in history is not resolved: neither status says the submission took effect.
    for (const [status, label] of [
      ['SUBMITTING', 'Submitting'],
      ['PREPARED', 'Awaiting your signature'],
    ] as const) {
      history = [deposit({ status })];
      expect(
        await within(await card('Your deposits')).findByText(label, {}, { timeout: 10_000 }),
      ).toBeInTheDocument();
      await quoteDeposit(user);
      expect(within(screen.getByRole('dialog', { name: /^Manage position/ })).getByText('Checking confirmation')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Request deposit' })).toBeDisabled();
    }

    history = [deposit({ status: 'READY' })];

    expect(
      await within(await card('Your deposits')).findByText('Queued for settlement', {}, { timeout: 10_000 }),
    ).toBeInTheDocument();
    await openManage(user);
    await waitFor(() => expect(screen.queryByText('Checking confirmation')).not.toBeInTheDocument());
    expect(signTransaction).toHaveBeenCalledTimes(1);
    expect(submitDeposit).toHaveBeenCalledTimes(1);
  });

  it('treats a submit the venue refused before dispatch as definitive, and offers a new quote', async () => {
    const quoteDepositCall = vi.fn(() => Promise.resolve(DEPOSIT_QUOTE));
    const user = desk({
      lp: {
        quoteDeposit: quoteDepositCall,
        prepareDeposit: () => Promise.resolve(DEPOSIT_PREPARATION),
        submitDeposit: () =>
          Promise.reject(
            new DomainError('Request a new quote', 'CONFLICT', 'PREPARATION_EXPIRED'),
          ),
        deposits: () =>
          Promise.resolve({ items: [deposit({ status: 'PREPARED' })], nextCursor: null }),
      },
    });

    await quoteDeposit(user);
    await user.click(await screen.findByRole('button', { name: 'Request deposit' }));

    expect(await screen.findByText('Signing window closed')).toBeInTheDocument();
    expect(screen.queryByText('Checking confirmation')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Request deposit' })).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Review deposit' }));
    expect(await screen.findByRole('button', { name: 'Request deposit' })).toBeEnabled();
    expect(quoteDepositCall).toHaveBeenCalledTimes(2);
  });

  it('signs with the key index the trader chose', async () => {
    const signTransaction = vi.fn<CantonWallet['signTransaction']>(() =>
      Promise.resolve({ signature: SIGNATURE, fingerprint: FINGERPRINT }),
    );
    const user = desk(
      {
        lp: {
          quoteDeposit: () => Promise.resolve(DEPOSIT_QUOTE),
          prepareDeposit: () => Promise.resolve(DEPOSIT_PREPARATION),
          submitDeposit: () => Promise.resolve(deposit({ status: 'SUBMITTING' })),
        },
      },
      signingWallet({ signTransaction }),
      <KeyIndexControl />,
    );

    const index = screen.getByLabelText('Canton key index');
    await user.clear(index);
    await user.type(index, '3');
    await quoteDeposit(user);
    await user.click(await screen.findByRole('button', { name: 'Request deposit' }));

    await waitFor(() => expect(signTransaction).toHaveBeenCalledTimes(1));
    expect(signTransaction.mock.calls[0]?.[1]).toBe(3);
  });

  it('reads back an expired preparation’s request, rather than replacing it', async () => {
    const signTransaction = vi.fn();
    const user = desk(
      {
        lp: {
          quoteDeposit: () => Promise.resolve(DEPOSIT_QUOTE),
          prepareDeposit: () =>
            Promise.reject(
              new DomainError('This preparation has expired', 'CONFLICT', 'PREPARATION_EXPIRED'),
            ),
        },
      },
      signingWallet({ signTransaction }),
    );

    await quoteDeposit(user);
    await user.click(await screen.findByRole('button', { name: 'Request deposit' }));

    expect(await screen.findByText('This quote already has a request')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Request deposit' })).toBeDisabled();
    expect(signTransaction).not.toHaveBeenCalled();
  });

  it('signs nothing once the venue refuses the trader’s pool access', async () => {
    const signTransaction = vi.fn();
    const submitDeposit = vi.fn();
    const user = desk(
      {
        lp: {
          quoteDeposit: () => Promise.resolve(DEPOSIT_QUOTE),
          prepareDeposit: () => Promise.reject(ACCESS_REFUSED),
          submitDeposit,
        },
      },
      signingWallet({ signTransaction }),
    );

    await quoteDeposit(user);
    await user.click(await screen.findByRole('button', { name: 'Request deposit' }));

    expect(await screen.findByText(ACCESS_REFUSED.message)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Request deposit' })).toBeDisabled();
    expect(signTransaction).not.toHaveBeenCalled();
    expect(submitDeposit).not.toHaveBeenCalled();
  });

  it('treats an access or pause refusal at submit as final, not as an unknown outcome', async () => {
    const submitDeposit = vi.fn().mockRejectedValueOnce(ACCESS_REFUSED).mockRejectedValue(PAUSE_REFUSED);
    const user = desk({
      lp: {
        quoteDeposit: () => Promise.resolve(DEPOSIT_QUOTE),
        prepareDeposit: () => Promise.resolve(DEPOSIT_PREPARATION),
        submitDeposit,
      },
    });

    await quoteDeposit(user);
    await user.click(await screen.findByRole('button', { name: 'Request deposit' }));

    expect(await screen.findByText(ACCESS_REFUSED.message)).toBeInTheDocument();
    expect(screen.queryByText('Checking confirmation')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Request deposit' })).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Review deposit' }));
    await user.click(await screen.findByRole('button', { name: 'Request deposit' }));

    expect(await screen.findByText('Pool paused')).toBeInTheDocument();
    expect(screen.queryByText('Checking confirmation')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Request deposit' })).not.toBeInTheDocument();
    expect(submitDeposit).toHaveBeenCalledTimes(2);
  });

  it('asks for no deposit into a pool the trader’s current access does not open', async () => {
    desk({
      pools: { access: () => Promise.resolve([{poolId: POOL_ID, hasAccess: false, request: null}]) },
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

    expect(await screen.findByText('No pools are open to you')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Review deposit' })).not.toBeInTheDocument();
  });
});

describe('confirmed deposit drafts', () => {
  function pendingDeposit(overrides: Parts['lp'] = {}) {
    let history: DepositRequest[] = [];
    const user = desk({ lp: {
      quoteDeposit: () => Promise.resolve(DEPOSIT_QUOTE),
      prepareDeposit: () => Promise.resolve(DEPOSIT_PREPARATION),
      submitDeposit: () => Promise.resolve(deposit({ status: 'READY' })),
      getDeposit: () => Promise.resolve(history.find((request) => request.requestId === 'deposit-0001') ?? deposit()),
      deposits: () => Promise.resolve({ items: history, nextCursor: null }),
      ...overrides,
    } });
    return {
      user,
      async show(items: DepositRequest[]) {
        history = items;
        await act(async () => document.dispatchEvent(new Event('visibilitychange')));
      },
      async submit() {
        await quoteDeposit(user);
        await user.click(await screen.findByRole('button', { name: 'Request deposit' }));
      },
    };
  }

  it('preserves a new deposit and its quote error when an earlier deposit settles', async () => {
    const quote = vi.fn()
      .mockResolvedValueOnce(DEPOSIT_QUOTE)
      .mockRejectedValueOnce(new Error('Quote unavailable'));
    const flow = pendingDeposit({ quoteDeposit: quote });
    await openDeposit(flow.user);
    await flow.user.click(screen.getByRole('button', { name: /^Request settings/ }));
    const slippage = await screen.findByLabelText('Maximum slippage (bps)');
    await flow.user.clear(slippage);
    await flow.user.type(slippage, '75');
    await flow.user.keyboard('{Escape}');
    await flow.submit();
    expect(await screen.findByText('Queued for settlement')).toBeInTheDocument();
    await openDeposit(flow.user);
    expect(screen.getByLabelText('Maximum BTC')).toHaveValue('0.05');
    expect(screen.getByLabelText('Maximum USDC')).toHaveValue('3000');
    await flow.user.click(screen.getByRole('button', { name: 'Review deposit' }));
    expect(await screen.findByText('Quote unavailable')).toBeInTheDocument();

    await flow.show([deposit({ status: 'SETTLED' })]);
    expect(screen.getByLabelText('Maximum BTC')).toHaveValue('0.05');
    expect(screen.getByLabelText('Maximum USDC')).toHaveValue('3000');
    expect(screen.getByLabelText('Maximum BTC')).not.toHaveAttribute('aria-invalid');
    await flow.user.click(screen.getByRole('button', { name: /^Request settings/ }));
    expect(screen.getByLabelText('Maximum slippage (bps)')).toHaveValue('75');
    await flow.user.keyboard('{Escape}');
    expect(screen.getByRole('combobox', { name: 'Pool' })).toHaveTextContent(POOL.name);
    expect(screen.getByText('Quote unavailable')).toBeInTheDocument();
  });

  it('preserves an edited draft and its new quote even when the amounts were changed back', async () => {
    const flow = pendingDeposit();
    await flow.submit();
    expect(await screen.findByText('Queued for settlement')).toBeInTheDocument();
    await openDeposit(flow.user);
    const amount = screen.getByLabelText('Maximum BTC');
    await flow.user.clear(amount);
    await flow.user.type(amount, '0.05');
    await flow.user.click(screen.getByRole('button', { name: 'Review deposit' }));
    expect(await screen.findByRole('button', { name: 'Request deposit' })).toBeEnabled();

    await flow.show([deposit({ status: 'SETTLED' })]);
    expect(screen.getByRole('button', { name: 'Request deposit' })).toBeEnabled();
    await openDeposit(flow.user);
    expect(screen.getByLabelText('Maximum BTC')).toHaveValue('0.05');
    expect(screen.getByLabelText('Maximum USDC')).toHaveValue('3000');
  });

  it.each(['READY', 'UNRESOLVED', 'FAILED', 'CANCELLED'] as const)(
    'keeps the draft for %s and ignores an unrelated settled deposit', async (status) => {
      const flow = pendingDeposit();
      await flow.submit();
      expect(await screen.findByText('Queued for settlement')).toBeInTheDocument();
      await openDeposit(flow.user);
      await flow.show([
        deposit({ status }),
        deposit({ requestId: 'another-deposit', status: 'SETTLED' }),
      ]);
      expect(screen.getByLabelText('Maximum BTC')).toHaveValue('0.05');
      expect(screen.getByLabelText('Maximum USDC')).toHaveValue('3000');
    },
  );

  it('clears a recovered unknown submission and its error after confirmed settlement', async () => {
    const flow = pendingDeposit({ submitDeposit: () => Promise.reject(new Error('Reply lost')) });
    await flow.submit();
    expect(await screen.findByText('Checking confirmation')).toBeInTheDocument();
    await openDeposit(flow.user);
    expect(screen.getByLabelText('Maximum BTC')).toHaveValue('0.05');
    await flow.show([deposit({ status: 'SETTLED' })]);
    await waitFor(() => expect(screen.getByLabelText('Maximum BTC')).toHaveValue(''));
    expect(screen.getByLabelText('Maximum USDC')).toHaveValue('');
    expect(screen.queryByText('Reply lost')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Request deposit' })).not.toBeInTheDocument();
  });

  it('clears an unchanged draft when submission already returns its settlement', async () => {
    const flow = pendingDeposit({ submitDeposit: () => Promise.resolve(deposit({ status: 'SETTLED' })) });
    await flow.submit();
    await waitFor(() => expect(screen.getByLabelText('Maximum BTC')).toHaveValue(''));
    expect(screen.getByLabelText('Maximum USDC')).toHaveValue('');
  });

  it('keeps history paging available after closing a submitted deposit', async () => {
    let current = deposit();
    const flow = pendingDeposit({
      getDeposit: () => Promise.resolve(current),
      deposits: (query) => Promise.resolve({
        items: query?.cursor ? [deposit({ requestId: 'old-deposit', status: 'CANCELLED' })] : [current],
        nextCursor: query?.cursor ? null : 'older',
      }),
    });
    await flow.submit();
    expect(await screen.findByText('Queued for settlement')).toBeInTheDocument();
    const history = await card('Your deposits');
    await flow.user.click(within(history).getByRole('button', { name: 'Older' }));
    expect(await within(history).findByText('Cancelled, funds returned')).toBeInTheDocument();

    current = deposit({ status: 'SETTLED' });
    await flow.show([]);
    expect(within(history).getByRole('button', { name: 'Newer' })).toBeEnabled();
    await flow.user.click(within(history).getByRole('button', { name: 'Newer' }));
    expect(await within(history).findByText('Settled')).toBeInTheDocument();
    await openDeposit(flow.user);
    expect(screen.getByLabelText('Maximum BTC')).toHaveValue('');
    expect(screen.getByLabelText('Maximum USDC')).toHaveValue('');
  });

  it('preserves a pending new quote when the earlier deposit settles', async () => {
    let finish!: (quote: typeof DEPOSIT_QUOTE) => void;
    const quote = vi.fn()
      .mockResolvedValueOnce(DEPOSIT_QUOTE)
      .mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const flow = pendingDeposit({ quoteDeposit: quote });
    await flow.submit();
    expect(await screen.findByText('Queued for settlement')).toBeInTheDocument();
    await openDeposit(flow.user);
    await flow.user.click(screen.getByRole('button', { name: 'Review deposit' }));
    await flow.show([deposit({ status: 'SETTLED' })]);
    await act(async () => finish(DEPOSIT_QUOTE));
    expect(screen.getByRole('button', { name: 'Request deposit' })).toBeEnabled();
    await openDeposit(flow.user);
    expect(screen.getByLabelText('Maximum BTC')).toHaveValue('0.05');
    expect(screen.getByLabelText('Maximum USDC')).toHaveValue('3000');
  });
});

describe('positions and redemption', () => {
  const HELD: LpPositions = { items: [position()], asOfOffset: 4821 };
  const REDEEM = `Remove liquidity · ${POOL.name}`;

  it('describes LP precision before entering a withdrawal amount', async () => {
    const user = desk({ lp: { positions: () => Promise.resolve(HELD) } });
    await openWithdrawal(user);
    expect(screen.getByLabelText('LP to redeem')).toHaveAccessibleDescription(/Up to 10 decimal places/);
    expect(screen.getByLabelText('LP to redeem')).toHaveAccessibleDescription(/1,124\.7448713915 LP available/);
  });

  it('lists what the trader owns and redeems it with current pool access, pool by pool', async () => {
    const quoteWithdrawal = vi.fn(() => Promise.resolve(WITHDRAWAL_QUOTE));
    const prepareWithdrawal = vi.fn(() => Promise.resolve(WITHDRAWAL_PREPARATION));
    const submitWithdrawal = vi.fn(() => Promise.resolve(withdrawal({ status: 'SUBMITTING' })));
    // A second pool the trader may trade, which an operator has paused.
    const paused = position({ poolId: '00pool00ethusdc', poolName: 'ETH / USDC' });
    const [attestation, access] = onboarded().ledgerSteps;
    const user = desk({
      onboarding: {
        mine: () =>
          Promise.resolve(
            onboarded({ ledgerSteps: [attestation!, access!, { ...access!, key: accessStep(paused.poolId) }] }),
          ),
      },
      pools: {
        access: () => Promise.resolve([POOL_ID, paused.poolId].map((poolId) => ({poolId, hasAccess:true, request:null}))),
        list: () =>
          Promise.resolve([
            { poolId: paused.poolId, name: paused.poolName, paused: true, pausedAt: PAUSED_AT },
            POOL_SUMMARY,
          ]),
      },
      lp: {
        positions: () => Promise.resolve({ items: [position(), paused], asOfOffset: 4821 }),
        quoteWithdrawal,
        prepareWithdrawal,
        submitWithdrawal,
      },
    });

    const table = await card('Your positions');
    expect(await within(table).findAllByText('91.835%')).toHaveLength(2);
    const pausedRow = within(table).getByRole('heading', { name: 'ETH / USDC' }).closest('article')!;
    expect(within(pausedRow).getByText('Paused')).toBeInTheDocument();

    // The deposit ticket opens on the paused pool; the withdrawal follows its own position's pool.
    await openDeposit(user);
    const depositing = await card('Add liquidity');
    expect(within(depositing).getByText('Pool status').closest('[role="status"]')).toHaveTextContent('Paused since');
    expect(within(depositing).getByRole('button', { name: 'Review deposit' })).toBeDisabled();
    await user.click(screen.getByRole('tab', { name: 'Remove liquidity' }));
    expect(await screen.findByRole('button', { name: 'Review withdrawal' })).toBeDisabled();
    await user.keyboard('{Escape}');
    await openWithdrawal(user);
    const ticket = await card(REDEEM);
    expect(within(ticket).getByText('Pool status').closest('[role="status"]')).toHaveTextContent('Active');
    await user.type(within(ticket).getByLabelText('LP to redeem'), '100');
    await user.click(within(ticket).getByRole('button', { name: 'Review withdrawal' }));

    expect(quoteWithdrawal).toHaveBeenCalledWith({ poolId: POOL_ID, lpAmount: '100', slippageBps: 50 });
    await user.click(await within(ticket).findByRole('button', { name: 'Request withdrawal' }));

    await waitFor(() => expect(submitWithdrawal).toHaveBeenCalledTimes(1));
    expect(prepareWithdrawal).toHaveBeenCalledWith({
      quoteId: WITHDRAWAL_QUOTE.quoteId,
      minBaseOut: WITHDRAWAL_QUOTE.minBaseOut,
      minQuoteOut: WITHDRAWAL_QUOTE.minQuoteOut,
      settlementDeadline: WITHDRAWAL_QUOTE.settlementDeadline,
    });
  });

  it('still lists a position once pool access lapses, but offers no withdrawal', async () => {
    const quoteWithdrawal = vi.fn();
    const signTransaction = vi.fn();
    const user = desk(
      {
        onboarding: { mine: () => Promise.resolve(withoutAccess()) },
        pools: { access: () => Promise.resolve([{poolId: POOL_ID, hasAccess: false, request: null}]) },
        lp: { positions: () => Promise.resolve(HELD), quoteWithdrawal },
      },
      signingWallet({ signTransaction }),
    );

    expect(await screen.findByText('No pools are open to you')).toBeInTheDocument();
    const table = await card('Your positions');
    expect(await within(table).findByText('91.835%')).toBeInTheDocument();
    await openWithdrawal(user);
    expect(await screen.findByRole('button', { name: 'Review withdrawal' })).toBeDisabled();
    expect(quoteWithdrawal).not.toHaveBeenCalled();
    expect(signTransaction).not.toHaveBeenCalled();
  });

  it('blocks an open withdrawal and ignores a late preparation after access disappears', async () => {
    let finish!: (value: typeof WITHDRAWAL_PREPARATION) => void;
    const prepareWithdrawal = vi.fn(() =>
      new Promise<typeof WITHDRAWAL_PREPARATION>((resolve) => { finish = resolve; }),
    );
    const submitWithdrawal = vi.fn();
    const signTransaction = vi.fn();
    const wallet = signingWallet({ signTransaction });
    const session: Session = { mode: 'keycloak', current: TRADER, loading: false };
    const lp = {
      positions: () => Promise.resolve(HELD),
      quoteWithdrawal: () => Promise.resolve(WITHDRAWAL_QUOTE),
      prepareWithdrawal,
      submitWithdrawal,
    };
    const show = (client: DexClient) => (
      <DexProvider client={client} session={session} wallet={wallet}>
        <LiquidityDesk onGoToOnboarding={() => {}} />
      </DexProvider>
    );
    const view = render(show(liquidityClient({ lp })));
    const user = userEvent.setup();
    await openWithdrawal(user);
    const ticket = await card(REDEEM);
    await user.type(within(ticket).getByLabelText('LP to redeem'), '100');
    await user.click(within(ticket).getByRole('button', { name: 'Review withdrawal' }));
    await user.click(await within(ticket).findByRole('button', { name: 'Request withdrawal' }));
    await waitFor(() => expect(prepareWithdrawal).toHaveBeenCalledOnce());

    view.rerender(show(liquidityClient({
      lp,
      onboarding: { mine: () => Promise.resolve(withoutAccess()) },
        pools: { access: () => Promise.resolve([{poolId: POOL_ID, hasAccess: false, request: null}]) },
    })));
    expect(await screen.findByText('Pool access is required.')).toBeInTheDocument();
    await act(async () => finish(WITHDRAWAL_PREPARATION));
    expect(signTransaction).not.toHaveBeenCalled();
    expect(submitWithdrawal).not.toHaveBeenCalled();
    if (!screen.queryByRole('dialog', { name: /^Manage position/ })) await openWithdrawal(user);
    expect(screen.getByRole('button', { name: /^(Review|Request) withdrawal$/ })).toBeDisabled();
  });

  it('signs no withdrawal once the venue refuses the trader’s pool access', async () => {
    const signTransaction = vi.fn();
    const submitWithdrawal = vi.fn();
    const user = desk(
      {
        lp: {
          positions: () => Promise.resolve(HELD),
          quoteWithdrawal: () => Promise.resolve(WITHDRAWAL_QUOTE),
          prepareWithdrawal: () => Promise.reject(ACCESS_REFUSED),
          submitWithdrawal,
        },
      },
      signingWallet({ signTransaction }),
    );

    await openWithdrawal(user);
    const ticket = await card(REDEEM);
    await user.type(within(ticket).getByLabelText('LP to redeem'), '100');
    await user.click(within(ticket).getByRole('button', { name: 'Review withdrawal' }));
    await user.click(await within(ticket).findByRole('button', { name: 'Request withdrawal' }));

    expect(await within(ticket).findByText(ACCESS_REFUSED.message)).toBeInTheDocument();
    expect(within(ticket).getByRole('button', { name: 'Request withdrawal' })).toBeDisabled();
    expect(signTransaction).not.toHaveBeenCalled();
    expect(submitWithdrawal).not.toHaveBeenCalled();
  });

  it('will not redeem more LP than the position has available', async () => {
    const quoteWithdrawal = vi.fn();
    const user = desk({
      lp: {
        positions: () =>
          Promise.resolve({ items: [position({ availableLp: '10', allocatedLp: '5' })], asOfOffset: 1 }),
        quoteWithdrawal,
      },
    });

    await openWithdrawal(user);
    const ticket = await card(REDEEM);
    await user.type(within(ticket).getByLabelText('LP to redeem'), '11');
    await user.click(within(ticket).getByRole('button', { name: 'Review withdrawal' }));

    expect(await within(ticket).findByText('You have 10.00 LP available.')).toBeInTheDocument();
    expect(quoteWithdrawal).not.toHaveBeenCalled();
  });

  it('refreshes settled holdings and positions, then reads the pool when managed, even if the other history fails', async () => {
    let history: DepositRequest[] = [deposit({ status: 'READY' })];
    const positions = vi.fn(() => Promise.resolve(HELD));
    const balances = vi.fn(() => Promise.resolve(BALANCES));
    const get = vi.fn(() => Promise.resolve(EMPTY_POOL));
    const user = desk({
      pools: { get },
      tokens: { balances, faucetStatus: () => Promise.resolve(CLAIMED) },
      lp: {
        positions,
        deposits: () => Promise.resolve({ items: history, nextCursor: null }),
        withdrawals: () => Promise.reject(new Error('The venue could not be reached.')),
      },
    });

    expect(await within(await card('Your deposits')).findByText('Queued for settlement')).toBeInTheDocument();
    const reads = {
      positions: positions.mock.calls.length,
      balances: balances.mock.calls.length,
      pool: get.mock.calls.length,
    };

    history = [
      deposit({
        status: 'SETTLED',
        result: {
          actualBaseIn: '0.05',
          actualQuoteIn: '3000',
          actualBaseRefund: '0',
          actualQuoteRefund: '0',
          actualLpOut: '12.2474486745',
        },
      }),
    ];

    expect(await within(await card('Your deposits')).findByText('Settled', {}, { timeout: 10_000 })).toBeInTheDocument();
    expect(screen.getByText('12.2474486745 LP minted')).toBeInTheDocument();
    await waitFor(() => {
      expect(positions.mock.calls.length).toBeGreaterThan(reads.positions);
      expect(balances.mock.calls.length).toBeGreaterThan(reads.balances);
    });
    await openDeposit(user);
    await waitFor(() => expect(get.mock.calls.length).toBeGreaterThan(reads.pool));
  });

  it('reads the pool again once the initial deposit settles, so it is no longer empty', async () => {
    let history: DepositRequest[] = [deposit({ status: 'READY' })];
    let detail = EMPTY_POOL;
    const user = desk({
      pools: { get: () => Promise.resolve(detail) },
      lp: { deposits: () => Promise.resolve({ items: history, nextCursor: null }) },
    });
    await openDeposit(user);

    expect(await screen.findByText(/^Empty pool/)).toBeInTheDocument();

    detail = POOL;
    history = [deposit({ status: 'SETTLED' })];

    expect(await screen.findByText('Fee 30 bps', {}, { timeout: 10_000 })).toBeInTheDocument();
    expect(screen.queryByText(/^Empty pool/)).not.toBeInTheDocument();
  });
});

describe('what a settled request did', () => {
  it('details the actual amounts the ledger moved for each kind', async () => {
    const user = desk({
      lp: {
        deposits: () =>
          Promise.resolve({
            items: [
              deposit({
                status: 'SETTLED',
                result: {
                  actualBaseIn: '0.05',
                  actualQuoteIn: '2990',
                  actualBaseRefund: '0',
                  actualQuoteRefund: '10',
                  actualLpOut: '12.2270',
                },
              }),
            ],
            nextCursor: null,
          }),
        withdrawals: () =>
          Promise.resolve({
            items: [
              withdrawal({
                status: 'SETTLED',
                result: { actualLpBurned: '100', actualBaseOut: '0.41', actualQuoteOut: '24500' },
              }),
            ],
            nextCursor: null,
          }),
      },
    });

    const valueOf = (dialog: HTMLElement, label: string) =>
      within(dialog).getByText(label).nextElementSibling!.textContent;

    const deposits = await card('Your deposits');
    await user.click(
      await within(deposits).findByRole('button', { name: 'Details for deposit deposit-0001' }),
    );
    const depositDetail = await screen.findByRole('dialog');
    expect(valueOf(depositDetail, 'Accepted')).toBe('0.05 BTC + 2,990.00 USDC');
    expect(valueOf(depositDetail, 'Refunded')).toBe('0.00 BTC + 10.00 USDC');
    expect(valueOf(depositDetail, 'LP minted')).toBe('12.227 LP');
    // Amounts say "LP"; the pool's own LP instrument is named in full here.
    expect(within(depositDetail).getByText('LP-BTC-USDC')).toBeInTheDocument();
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());

    const withdrawals = await card('Your withdrawals');
    await user.click(
      await within(withdrawals).findByRole('button', { name: 'Details for withdrawal withdraw-0001' }),
    );
    const withdrawalDetail = await screen.findByRole('dialog');
    expect(valueOf(withdrawalDetail, 'LP burned')).toBe('100.00 LP');
    expect(valueOf(withdrawalDetail, 'Paid out')).toBe('0.41 BTC + 24,500.00 USDC');
  });
});

describe('recovering an expired request', () => {
  const EXPIRED = deposit({ status: 'EXPIRED', canRecover: true });
  const RECOVERY = {
    ...DEPOSIT_PREPARATION,
    action: 'RECOVER' as const,
    recoveryEffects: [
      { allocationCid: '00alloc0011', instrument: BTC, amount: '0.05', kind: 'RETURN_FUNDS' as const },
      { allocationCid: '00alloc0012', instrument: USDC, amount: '3000', kind: 'RETURN_FUNDS' as const },
      {
        allocationCid: '00alloc0013',
        instrument: LP,
        amount: '0',
        kind: 'RELEASE_PERMISSION' as const,
      },
    ],
  };

  it('says an elapsed deadline is not a recovery, and offers one only where the venue does', async () => {
    desk({
      lp: {
        deposits: () =>
          Promise.resolve({
            items: [
              deposit({ requestId: 'deposit-0002' }),
              EXPIRED,
              deposit({ requestId: 'deposit-0003', status: 'EXPIRED' }),
            ],
            nextCursor: null,
          }),
      },
    });

    const history = await card('Your deposits');
    expect(await within(history).findAllByText('Deadline elapsed')).toHaveLength(2);
    expect(within(history).getAllByRole('button', { name: 'Recover funds' })).toHaveLength(1);
    expect(within(history).queryByText('Funds recovered')).not.toBeInTheDocument();
  });

  it('shows what comes back and what is only released, then signs and reports it as under way', async () => {
    let answered = EXPIRED;
    const prepareDepositCancellation = vi.fn(() => Promise.resolve(RECOVERY));
    const submitDepositCancellation = vi.fn(async () => {
      answered = deposit({ status: 'RECOVERING' });
      return answered;
    });
    const signTransaction = vi.fn<CantonWallet['signTransaction']>(() =>
      Promise.resolve({ signature: SIGNATURE, fingerprint: FINGERPRINT }),
    );
    const user = desk(
      {
        lp: {
          deposits: () => Promise.resolve({ items: [answered], nextCursor: null }),
          prepareDepositCancellation,
          submitDepositCancellation,
        },
      },
      signingWallet({ signTransaction }),
    );

    await user.click(await within(await card('Your deposits')).findByRole('button', { name: 'Recover funds' }));

    const effects = await screen.findByRole('list', { name: 'What this recovery releases' });
    expect(within(effects).getByText('Returns 0.05 BTC')).toBeInTheDocument();
    expect(within(effects).getByText('Returns 3,000.00 USDC')).toBeInTheDocument();
    expect(
      within(effects).getByText('Releases LP receipt permission (no funds returned)'),
    ).toBeInTheDocument();
    expect(effects.textContent).not.toMatch(/\b0(\.0+)? LP/);
    // Nothing is signed until the trader has read what the recovery does.
    expect(signTransaction).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: 'Sign recovery' }));

    await waitFor(() =>
      expect(submitDepositCancellation).toHaveBeenCalledWith(EXPIRED.requestId, {
        preparationId: RECOVERY.preparationId,
        signature: SIGNATURE,
      }),
    );
    expect(prepareDepositCancellation).toHaveBeenCalledWith(EXPIRED.requestId);
    expect(signTransaction.mock.calls[0]?.[0]).toBe(PREPARED_HASH);
    expect(await within(await card('Your deposits')).findByText('Recovering funds')).toBeInTheDocument();
    expect(screen.queryByText('Funds recovered')).not.toBeInTheDocument();
  });

  it('recovers a withdrawal through its own routes', async () => {
    const prepareWithdrawalCancellation = vi.fn(() =>
      Promise.resolve({ ...WITHDRAWAL_PREPARATION, action: 'RECOVER' as const, recoveryEffects: [] }),
    );
    const submitWithdrawalCancellation = vi.fn(() =>
      Promise.resolve(withdrawal({ status: 'RECOVERING' })),
    );
    const user = desk({
      lp: {
        withdrawals: () =>
          Promise.resolve({ items: [withdrawal({ status: 'EXPIRED', canRecover: true })], nextCursor: null }),
        prepareWithdrawalCancellation,
        submitWithdrawalCancellation,
      },
    });

    await user.click(await within(await card('Your withdrawals')).findByRole('button', { name: 'Recover funds' }));
    await user.click(await screen.findByRole('button', { name: 'Sign recovery' }));

    await waitFor(() => expect(submitWithdrawalCancellation).toHaveBeenCalledTimes(1));
    expect(prepareWithdrawalCancellation).toHaveBeenCalledWith('withdraw-0001');
  });

  it.each(['prepared', 'preparing'] as const)('retires a %s recovery when access disappears', async (phase) => {
    let finish!: (value: typeof RECOVERY) => void;
    const pending = new Promise<typeof RECOVERY>((resolve) => { finish = resolve; });
    const prepareRecovery = vi.fn(() => phase === 'prepared' ? Promise.resolve(RECOVERY) : pending);
    const submitRecovery = vi.fn();
    const sign = vi.fn();
    const history = {
      activity: {
        data: { items: [EXPIRED], nextCursor: null },
        loading: false,
        error: undefined,
        reload: vi.fn(),
      },
      recovering: undefined,
      dispatched: vi.fn(),
      olderCursor: undefined,
      canShowNewer: false,
      showOlder: vi.fn(),
      showNewer: vi.fn(),
    };
    const show = (openPoolIds: string[]) => (
      <LiquidityHistory
        title="Your deposits"
        history={history}
        balances={BALANCES.balances}
        signer={{ sign }}
        openPoolIds={openPoolIds}
        prepareRecovery={prepareRecovery}
        submitRecovery={submitRecovery}
        onRecovered={vi.fn()}
      />
    );
    const view = render(show([POOL_ID]));
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Recover funds' }));
    if (phase === 'prepared') await screen.findByRole('button', { name: 'Sign recovery' });
    view.rerender(show([]));
    await act(async () => finish(RECOVERY));
    expect(screen.queryByRole('button', { name: 'Sign recovery' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Recover funds' })).toBeDisabled();
    expect(sign).not.toHaveBeenCalled();
    expect(submitRecovery).not.toHaveBeenCalled();
  });

  it('offers no recovery once pool access lapses, and signs nothing', async () => {
    const prepareDepositCancellation = vi.fn();
    const prepareWithdrawalCancellation = vi.fn();
    const signTransaction = vi.fn();
    const user = desk(
      {
        onboarding: { mine: () => Promise.resolve(withoutAccess()) },
        pools: { access: () => Promise.resolve([{poolId: POOL_ID, hasAccess: false, request: null}]) },
        lp: {
          deposits: () => Promise.resolve({ items: [EXPIRED], nextCursor: null }),
          withdrawals: () =>
            Promise.resolve({ items: [withdrawal({ status: 'EXPIRED', canRecover: true })], nextCursor: null }),
          prepareDepositCancellation,
          prepareWithdrawalCancellation,
        },
      },
      signingWallet({ signTransaction }),
    );

    for (const title of ['Your deposits', 'Your withdrawals']) {
      const recover = await within(await card(title)).findByRole('button', { name: 'Recover funds' });
      expect(recover).toBeDisabled();
      await user.click(recover);
    }
    expect(screen.queryByRole('list', { name: 'What this recovery releases' })).not.toBeInTheDocument();
    expect(prepareDepositCancellation).not.toHaveBeenCalled();
    expect(prepareWithdrawalCancellation).not.toHaveBeenCalled();
    expect(signTransaction).not.toHaveBeenCalled();
  });
});
