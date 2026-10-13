import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactElement } from 'react';
import { App } from '../App';
import { describe, expect, it, vi } from 'vitest';
import { DexProvider, type Session } from '../app/runtime';
import { Faucet } from '../features/tokens/Faucet';
import {
  DomainError,
  type FaucetPreparation,
  type FaucetResult,
  type FaucetStatusQuery,
  type PrepareFaucetClaimInput,
  type SubmitSignatureInput,
} from '../lib/api/types';
import { WalletError, type CantonWallet } from '../wallet/types';
import { keycloakSession, testClient } from './clients';
import { testWallet } from './wallets';
import { goTo } from './flows';
import { BALANCES, BTC, FAUCET_AVAILABLE, onboarded, PREPARATION, PREPARED_HASH, TRADER, USDC } from './venue-fixtures';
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
  claimId: 'claim-faucet-0001',
  preparationId: 'prep-faucet-0001',
  amounts: faucetPreparation().amounts,
  status: 'COMPLETED',
  updateId: '1220update99',
  errorCode: null,
  error: null,
};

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

function faucet(
  parts: Parameters<typeof testClient>[0] = {},
  wallet = signingWallet(),
  content: ReactElement = <Faucet />,
  session: Session = { mode: 'keycloak', current: TRADER, loading: false },
) {
  const client = testClient({
    ...parts,
    onboarding: {
      mine: () => Promise.resolve(onboarded()),
      ...parts.onboarding,
    },
    tokens: { faucetStatus: () => Promise.resolve(CLAIMED), ...parts.tokens },
  });
  render(
    <DexProvider client={client} session={session} wallet={wallet}>
      {content}
    </DexProvider>,
  );
  return userEvent.setup();
}

async function requestClaim(user: ReturnType<typeof userEvent.setup>, amounts = { USDC: '10000', BTC: '0.1' }) {
  for (const [symbol, amount] of Object.entries(amounts)) {
    const field = await screen.findByRole('textbox', { name: `${symbol} amount` });
    if ((field as HTMLInputElement).readOnly) continue;
    await user.clear(field);
    if (amount !== '') await user.type(field, amount);
  }
  await user.click(await screen.findByRole('button', { name: /^(Get test tokens|Review claim)$/ }));
}

function card(title: string): HTMLElement {
  return screen.getByText(title).closest<HTMLElement>('[data-slot="card"]')!;
}

function faucetPreparation(overrides: Partial<FaucetPreparation> = {}): FaucetPreparation {
  return {
    preparationId: 'prep-faucet-0001',
    preparedTransactionHash: PREPARED_HASH,
    hashEncoding: 'base64',
    hashingSchemeVersion: 3,
    partyId: PREPARATION.partyId,
    publicKeyFingerprint: PREPARATION.publicKeyFingerprint,
    expiresAt: '2099-01-01T00:05:00Z',
    amounts: [
      { instrument: USDC, symbol: 'USDC', decimals: 6, amount: '10000' },
      { instrument: BTC, symbol: 'BTC', decimals: 8, amount: '0.1' },
    ],
    ...overrides,
  };
}

function preparedStatus(preparation = faucetPreparation()): FaucetResult {
  return {
    ...FAUCET_AVAILABLE,
    status: 'PREPARED',
    claimId: 'claim-faucet-0001',
    preparationId: preparation.preparationId,
    amounts: preparation.amounts,
  };
}

it('opens Faucet from its own menu and keeps claim controls out of Trade and Positions', async () => {
  const faucetStatus = vi.fn(() => Promise.resolve(CLAIMED));
  const user = faucet(
    {
      pools: { list: () => Promise.resolve([]) },
      tokens: { balances: () => Promise.resolve(BALANCES), faucetStatus },
      swaps: {
        activity: () => Promise.resolve({ items: [], nextCursor: null }),
      },
    },
    signingWallet(),
    <App />,
    keycloakSession(TRADER),
  );
  const navigation = within(await screen.findByRole('navigation', { name: 'Sections' }));
  expect(navigation.getAllByRole('button').map((button) => button.textContent)).toEqual([
    'Trade',
    'Pools',
    'Positions',
    'Faucet',
  ]);
  for (const section of ['Trade', 'Positions']) {
    await user.click(navigation.getByRole('button', { name: section }));
    expect(await screen.findByRole('heading', { name: section, level: 1 })).toBeInTheDocument();
    expect(screen.queryByText('Claim confirmed')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Get test tokens' })).not.toBeInTheDocument();
  }
  // The shell observes completed claims from every section, without showing
  // claim controls or repeating an outcome already present at sign-in.
  expect(faucetStatus).toHaveBeenCalled();
  await goTo(user, 'Faucet');
  expect(await screen.findByRole('heading', { name: 'Faucet' })).toBeInTheDocument();
  expect(await screen.findByText('Claim confirmed')).toBeInTheDocument();
  expect(
    within(screen.getByRole('navigation', { name: 'Sections' })).getByRole('button', { name: 'Faucet' }),
  ).toHaveAttribute('aria-current', 'page');
});

describe('the development faucet', () => {
  it('requests chosen quantities and signs the exact amounts the venue prepared', async () => {
    const prepareFaucetClaim = vi.fn(() =>
      Promise.resolve({
        preparationId: 'prep-faucet-0001',
        preparedTransactionHash: PREPARED_HASH,
        hashEncoding: 'base64',
        hashingSchemeVersion: 3,
        partyId: PREPARATION.partyId,
        publicKeyFingerprint: PREPARATION.publicKeyFingerprint,
        expiresAt: '2099-01-01T00:05:00Z',
        amounts: [
          {
            instrument: { admin: 'issuer::1220iss', id: 'USDC' },
            symbol: 'USDC',
            decimals: 6,
            amount: '10000',
          },
          {
            instrument: { admin: 'issuer::1220iss', id: 'BTC' },
            symbol: 'BTC',
            decimals: 8,
            amount: '0.1',
          },
        ],
      }),
    );
    const submitFaucetClaim = vi.fn(() =>
      Promise.resolve({
        ...FAUCET_AVAILABLE,
        claimId: 'claim-faucet-0001',
        preparationId: 'prep-faucet-0001',
        status: 'SUBMITTING' as const,
        updateId: null,
        errorCode: null,
        error: null,
      }),
    );

    const user = faucet({
      tokens: {
        balances: () => Promise.resolve(BALANCES),
        faucetStatus: async (query) => (query ? preparedStatus() : FAUCET_AVAILABLE),
        prepareFaucetClaim,
        submitFaucetClaim,
      },
    });

    await requestClaim(user);
    expect(prepareFaucetClaim).toHaveBeenCalledWith({
      amounts: [
        { instrument: USDC, amount: '10000' },
        { instrument: BTC, amount: '0.1' },
      ],
    });

    const amounts = await screen.findByRole('list', {
      name: 'Tokens to receive',
    });
    const tokens = within(amounts).getAllByRole('listitem');
    expect(tokens[0]).toHaveTextContent('USDC');
    expect(tokens[0]).toHaveTextContent('10,000.00');
    expect(tokens[1]).toHaveTextContent('BTC');
    expect(tokens[1]).toHaveTextContent('0.10');
    await user.click(screen.getByRole('button', { name: 'Sign in MetaMask' }));

    await waitFor(() =>
      expect(submitFaucetClaim).toHaveBeenCalledWith({
        preparationId: 'prep-faucet-0001',
        signature: SIGNATURE,
      }),
    );
  });

  it('offers another claim after the previous claim completed', async () => {
    faucet({
      tokens: {
        faucetStatus: async () => ({
          ...CLAIMED,
          tokens: [...CLAIMED.tokens, { admin: BTC.admin, id: 'ETH', symbol: 'ETH', decimals: 10 }],
        }),
      },
    });

    const card = (await screen.findByText('Test tokens')).closest<HTMLElement>('[data-slot="card"]')!;
    expect(await within(card).findByText('Claim confirmed')).toBeInTheDocument();
    expect(within(card).getByRole('textbox', { name: 'USDC amount' })).toHaveValue('1000000');
    expect(within(card).getByRole('textbox', { name: 'BTC amount' })).toHaveValue('100');
    expect(within(card).getByRole('textbox', { name: 'ETH amount' })).toHaveValue('1000');
    expect(within(card).getByRole('button', { name: 'Get test tokens' })).toBeEnabled();
    expect(screen.queryByText(/one-time/)).not.toBeInTheDocument();
  });

  it('claims custom quantities again after each confirmation', async () => {
    let status = FAUCET_AVAILABLE;
    let sequence = 0;
    const prepareFaucetClaim = vi.fn(async (input?: PrepareFaucetClaimInput) => {
      const preparation = faucetPreparation({
        preparationId: `prep-faucet-${++sequence}`,
        amounts: input!.amounts.map((amount) => ({
          ...amount,
          symbol: amount.instrument.id,
          decimals: amount.instrument.id === 'BTC' ? 8 : 6,
        })),
      });
      status = {
        ...FAUCET_AVAILABLE,
        status: 'PREPARED',
        claimId: `claim-${preparation.preparationId}`,
        preparationId: preparation.preparationId,
        amounts: preparation.amounts,
      };
      return preparation;
    });
    const submitFaucetClaim = vi.fn(async () => {
      status = { ...status, status: 'COMPLETED', updateId: `update-${status.claimId}` };
      return status;
    });
    const signTransaction = vi.fn<CantonWallet['signTransaction']>(async () => ({
      signature: SIGNATURE,
      fingerprint: PREPARATION.publicKeyFingerprint,
    }));
    const user = faucet(
      { tokens: { faucetStatus: async () => status, prepareFaucetClaim, submitFaucetClaim } },
      signingWallet({ signTransaction }),
    );
    await requestClaim(user, { USDC: '1250.123456', BTC: '0' });
    expect(await screen.findByRole('list', { name: 'Tokens to receive' })).toHaveTextContent('1,250.123456');
    expect(screen.getAllByRole('listitem')).toHaveLength(1);
    await user.click(screen.getByRole('button', { name: 'Sign in MetaMask' }));
    await screen.findByText('Claim confirmed');
    await requestClaim(user, { USDC: '', BTC: '0.00000001' });
    expect(await screen.findByRole('list', { name: 'Tokens to receive' })).toHaveTextContent('0.00000001');
    await user.click(screen.getByRole('button', { name: 'Sign in MetaMask' }));
    await screen.findByText('Claim confirmed');
    expect(prepareFaucetClaim.mock.calls.map(([input]) => input)).toEqual([
      { amounts: [{ instrument: USDC, amount: '1250.123456' }] },
      { amounts: [{ instrument: BTC, amount: '0.00000001' }] },
    ]);
    expect(submitFaucetClaim).toHaveBeenCalledTimes(2);
    expect(signTransaction).toHaveBeenCalledTimes(2);
    expect(screen.getByRole('button', { name: 'Get test tokens' })).toBeEnabled();
  });

  it('keeps large token amounts exact and omits blank tokens', async () => {
    const amount = '1234567890123456789012345678.123456';
    const prepareFaucetClaim = vi.fn(async () =>
      faucetPreparation({ amounts: [{ instrument: USDC, symbol: 'USDC', decimals: 6, amount }] }),
    );
    const user = faucet({ tokens: { faucetStatus: async () => FAUCET_AVAILABLE, prepareFaucetClaim } });
    await requestClaim(user, { USDC: amount, BTC: '' });
    expect(prepareFaucetClaim).toHaveBeenCalledExactlyOnceWith({ amounts: [{ instrument: USDC, amount }] });
    expect(await screen.findByRole('list', { name: 'Tokens to receive' })).toHaveTextContent(
      '1,234,567,890,123,456,789,012,345,678.123456',
    );
  });

  it('requires a positive amount and refuses invalid precision or number formats', async () => {
    const prepareFaucetClaim = vi.fn();
    const user = faucet({ tokens: { faucetStatus: async () => FAUCET_AVAILABLE, prepareFaucetClaim } });
    const field = await screen.findByRole('textbox', { name: 'USDC amount' });
    const button = screen.getByRole('button', { name: 'Get test tokens' });
    await user.clear(screen.getByRole('textbox', { name: 'BTC amount' }));
    await user.clear(field);
    expect(button).toBeDisabled();
    for (const amount of ['0', '-1', '1e3', '1,000', '1.0000001']) {
      await user.clear(field);
      await user.type(field, amount);
      expect(button).toBeDisabled();
    }
    expect(screen.getByText('USDC has 6 decimal places.')).toBeVisible();
    expect(prepareFaucetClaim).not.toHaveBeenCalled();
  });

  it('resumes the amounts of an existing grant without offering edits', async () => {
    const prepared = faucetPreparation();
    const prepareFaucetClaim = vi.fn(async () => prepared);
    const user = faucet({
      tokens: {
        faucetStatus: async () => ({
          ...FAUCET_AVAILABLE,
          status: 'PREPARED',
          claimId: 'claim-faucet-0001',
          preparationId: prepared.preparationId,
          amounts: prepared.amounts,
        }),
        prepareFaucetClaim,
      },
    });
    const field = await screen.findByRole('textbox', { name: 'USDC amount' });
    expect(field).toHaveValue('10000');
    expect(field).toHaveAttribute('readonly');
    await requestClaim(user);
    expect(prepareFaucetClaim).toHaveBeenCalledExactlyOnceWith({
      amounts: prepared.amounts.map(({ instrument, amount }) => ({ instrument, amount })),
    });
    expect(await screen.findByRole('heading', { name: 'Review your claim' })).toBeVisible();
  });

  it('keeps prepared quantities fixed after Back while the status refresh is delayed', async () => {
    const prepareFaucetClaim = vi.fn(async () =>
      faucetPreparation({ amounts: [{ instrument: USDC, symbol: 'USDC', decimals: 6, amount: '10' }] }),
    );
    const faucetStatus = vi
      .fn()
      .mockResolvedValueOnce(FAUCET_AVAILABLE)
      .mockImplementation(() => new Promise(() => {}));
    const user = faucet({ tokens: { faucetStatus, prepareFaucetClaim } });
    await requestClaim(user, { USDC: '10', BTC: '' });
    await screen.findByRole('heading', { name: 'Review your claim' });
    await user.click(screen.getByRole('button', { name: 'Back' }));
    const field = screen.getByRole('textbox', { name: 'USDC amount' });
    expect(field).toHaveAttribute('readonly');
    expect(field).toHaveValue('10');
    await user.click(screen.getByRole('button', { name: 'Review claim' }));
    expect(prepareFaucetClaim.mock.calls).toEqual([
      [{ amounts: [{ instrument: USDC, amount: '10' }] }],
      [{ amounts: [{ instrument: USDC, amount: '10' }] }],
    ]);
    expect(faucetStatus.mock.calls.length).toBeGreaterThan(1);
  });

  it('discovers the saved grant after a lost preparation reply without navigation', async () => {
    const prepared = faucetPreparation({ amounts: [{ instrument: USDC, symbol: 'USDC', decimals: 6, amount: '10' }] });
    const faucetStatus = vi
      .fn()
      .mockResolvedValueOnce(FAUCET_AVAILABLE)
      .mockResolvedValue({
        ...FAUCET_AVAILABLE,
        status: 'PREPARED',
        claimId: 'claim-faucet-0001',
        preparationId: prepared.preparationId,
        amounts: prepared.amounts,
      });
    const prepareFaucetClaim = vi
      .fn()
      .mockRejectedValueOnce(new Error('Lost preparation reply'))
      .mockResolvedValue(prepared);
    const user = faucet({ tokens: { faucetStatus, prepareFaucetClaim } });
    await requestClaim(user, { USDC: '10', BTC: '' });
    await screen.findByText('Lost preparation reply');
    const field = await screen.findByRole('textbox', { name: 'USDC amount' });
    await waitFor(() => expect(field).toHaveAttribute('readonly'));
    expect(field).toHaveValue('10');
    await user.click(screen.getByRole('button', { name: 'Review claim' }));
    expect(await screen.findByRole('heading', { name: 'Review your claim' })).toBeVisible();
    expect(prepareFaucetClaim.mock.calls).toEqual([
      [{ amounts: [{ instrument: USDC, amount: '10' }] }],
      [{ amounts: [{ instrument: USDC, amount: '10' }] }],
    ]);
  });

  it('shows one mapped message when token preparation is definitively rejected', async () => {
    let status = FAUCET_AVAILABLE;
    const raw = 'The participant rejected grant creation; retry the request';
    const user = faucet({
      tokens: {
        faucetStatus: async () => ({ ...status }),
        prepareFaucetClaim: async () => {
          status = {
            ...FAUCET_AVAILABLE,
            claimId: 'claim-faucet-0001',
            amounts: faucetPreparation().amounts,
            errorCode: 'GRANT_REJECTED',
            error: raw,
          };
          throw new DomainError(raw, 'CONFLICT', 'GRANT_REJECTED');
        },
      },
    });
    await requestClaim(user);
    const message = 'Test tokens could not be prepared. Review your claim again.';
    expect(await screen.findByText(message)).toBeVisible();
    await screen.findByRole('button', { name: 'Review claim' });
    expect(screen.getAllByText(message)).toHaveLength(1);
    expect(screen.queryByText(raw)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Sign in MetaMask' })).not.toBeInTheDocument();
  });

  it.each([true, false])(
    'keeps the durable token preparation phase after a refused reply (known outcome: %s)',
    async (known) => {
      let status = FAUCET_AVAILABLE;
      const raw = known
        ? 'The venue is reconciling the operator grant; retry the request'
        : 'Temporary transport error';
      const user = faucet({
        tokens: {
          faucetStatus: async () => ({ ...status }),
          prepareFaucetClaim: async () => {
            status = {
              ...FAUCET_AVAILABLE,
              status: 'UNRESOLVED',
              claimId: 'claim-faucet-0001',
              amounts: faucetPreparation().amounts,
              errorCode: 'GRANT_UNRESOLVED',
              error: 'The venue is reconciling the operator grant',
            };
            throw known ? new DomainError(raw, 'CONFLICT', 'GRANT_UNRESOLVED') : new Error(raw);
          },
        },
      });
      await requestClaim(user);
      expect(await screen.findByRole('heading', { name: 'Preparing test tokens' })).toBeVisible();
      expect(screen.getAllByText('Preparing test tokens')).toHaveLength(1);
      expect(screen.getByText('Waiting for the venue to prepare your claim.')).toBeVisible();
      if (known) expect(screen.queryByText(raw)).not.toBeInTheDocument();
      else expect(screen.getByText(raw)).toBeVisible();
      expect(screen.queryByText('Claim sent, outcome unknown')).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Sign in MetaMask' })).not.toBeInTheDocument();
    },
  );

  it.each([true, false])(
    'retires only the reviewed preparation completed in another tab (matching: %s)',
    async (matching) => {
      const prepared = faucetPreparation();
      let status = FAUCET_AVAILABLE;
      const prepareFaucetClaim = vi.fn(async () => {
        status = {
          ...FAUCET_AVAILABLE,
          status: 'PREPARED',
          claimId: 'claim-faucet-0001',
          preparationId: prepared.preparationId,
          amounts: prepared.amounts,
        };
        return prepared;
      });
      const user = faucet({ tokens: { faucetStatus: async () => ({ ...status }), prepareFaucetClaim } });
      await requestClaim(user);
      await screen.findByRole('heading', { name: 'Review your claim' });
      await user.click(screen.getByRole('button', { name: 'Back' }));
      status = { ...CLAIMED, preparationId: matching ? prepared.preparationId : 'another-preparation' };
      await act(async () => document.dispatchEvent(new Event('visibilitychange')));
      const field = screen.getByRole('textbox', { name: 'USDC amount' });
      if (matching) {
        await screen.findByRole('button', { name: 'Get test tokens' });
        expect(field).not.toHaveAttribute('readonly');
      } else {
        expect(await screen.findByRole('button', { name: 'Review claim' })).toBeVisible();
        expect(field).toHaveAttribute('readonly');
      }
      expect(prepareFaucetClaim).toHaveBeenCalledOnce();
    },
  );

  it.each(['COMPLETED', 'AVAILABLE'] as const)(
    'retires an open unsigned review when the visible page observes %s',
    async (outcome) => {
      const prepared = faucetPreparation();
      let status = FAUCET_AVAILABLE;
      const prepareFaucetClaim = vi.fn(async () => {
        status = preparedStatus(prepared);
        return prepared;
      });
      const connect = vi.fn<CantonWallet['connect']>(async () => {});
      const signTransaction = vi.fn<CantonWallet['signTransaction']>();
      const submitFaucetClaim = vi.fn();
      const user = faucet(
        { tokens: { faucetStatus: async () => ({ ...status }), prepareFaucetClaim, submitFaucetClaim } },
        signingWallet({ connect, signTransaction }),
      );
      await requestClaim(user);
      await screen.findByRole('heading', { name: 'Review your claim' });
      status = {
        ...status,
        status: outcome,
        errorCode: outcome === 'AVAILABLE' ? 'CLAIM_REJECTED' : null,
        error: outcome === 'AVAILABLE' ? 'The previous claim did not commit; prepare a new signing request' : null,
      };
      await waitFor(() => expect(screen.queryByRole('button', { name: 'Sign in MetaMask' })).not.toBeInTheDocument(), {
        timeout: 5_000,
      });
      if (outcome === 'AVAILABLE') expect(screen.getByText('The claim did not complete.')).toBeVisible();
      else expect(screen.getByText('Claim confirmed')).toBeVisible();
      expect(connect).not.toHaveBeenCalled();
      expect(signTransaction).not.toHaveBeenCalled();
      expect(submitFaucetClaim).not.toHaveBeenCalled();
    },
  );

  it.each([false, true])(
    'explains an excluded old preparation replaced by another tab after its deadline (signed: %s)',
    async (signed) => {
      const now = Date.parse('2026-10-10T12:00:00Z');
      const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
      const first = faucetPreparation({ expiresAt: '2026-10-10T12:00:01Z' });
      const next = faucetPreparation({ preparationId: 'prep-faucet-0002', expiresAt: '2026-10-10T12:01:00Z' });
      let status = FAUCET_AVAILABLE;
      let renewed = false;
      const faucetStatus = vi.fn(async (query?: FaucetStatusQuery): Promise<FaucetResult> => {
        if (!renewed) return { ...status };
        if (query?.preparationId === first.preparationId) {
          return {
            ...preparedStatus(first),
            status: 'AVAILABLE',
            errorCode: 'CLAIM_REJECTED',
            error: 'The earlier signing preparation was excluded',
          };
        }
        return preparedStatus(next);
      });
      const prepareFaucetClaim = vi
        .fn()
        .mockImplementationOnce(async () => {
          status = preparedStatus(first);
          return first;
        })
        .mockResolvedValue(next);
      const submitFaucetClaim = vi.fn(async () => {
        status = { ...status, status: 'UNRESOLVED', errorCode: 'CLAIM_UNRESOLVED' };
        throw new Error('Lost reply');
      });
      const signTransaction = vi.fn<CantonWallet['signTransaction']>(async () => ({
        signature: SIGNATURE,
        fingerprint: PREPARATION.publicKeyFingerprint,
      }));
      try {
        const user = faucet(
          { tokens: { faucetStatus, prepareFaucetClaim, submitFaucetClaim } },
          signingWallet({ signTransaction }),
        );
        await requestClaim(user);
        await screen.findByRole('heading', { name: 'Review your claim' });
        if (signed) {
          await user.click(screen.getByRole('button', { name: 'Sign in MetaMask' }));
          await screen.findByText('Claim sent, outcome unknown');
        }
        clock.mockReturnValue(now + 1_000);
        renewed = true;
        await act(async () => document.dispatchEvent(new Event('visibilitychange')));
        const expired = 'The signing window closed. Review your claim again.';
        const rejected = 'The claim did not complete.';
        expect(await screen.findByText(signed ? rejected : expired)).toBeVisible();
        await screen.findByRole('button', { name: 'Review claim' });
        expect(screen.queryByText(signed ? expired : rejected)).not.toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Sign in MetaMask' })).not.toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Retry claim' })).not.toBeInTheDocument();
        expect(signTransaction).toHaveBeenCalledTimes(signed ? 1 : 0);
        expect(submitFaucetClaim).toHaveBeenCalledTimes(signed ? 1 : 0);
        await user.click(screen.getByRole('button', { name: 'Review claim' }));
        expect(await screen.findByRole('heading', { name: 'Review your claim' })).toBeVisible();
        expect(screen.queryByText(signed ? rejected : expired)).not.toBeInTheDocument();
        expect(prepareFaucetClaim).toHaveBeenCalledTimes(2);
      } finally {
        clock.mockRestore();
      }
    },
  );

  it('checks the exact preparation before opening the wallet, even before the next poll', async () => {
    let status = FAUCET_AVAILABLE;
    const prepareFaucetClaim = vi.fn(async () => {
      status = preparedStatus();
      return faucetPreparation();
    });
    const connect = vi.fn<CantonWallet['connect']>(async () => {});
    const signTransaction = vi.fn<CantonWallet['signTransaction']>();
    const submitFaucetClaim = vi.fn();
    const user = faucet(
      { tokens: { faucetStatus: async () => ({ ...status }), prepareFaucetClaim, submitFaucetClaim } },
      signingWallet({ connect, signTransaction }),
    );
    await requestClaim(user);
    await screen.findByRole('heading', { name: 'Review your claim' });
    status = { ...status, status: 'COMPLETED' };
    await user.click(screen.getByRole('button', { name: 'Sign in MetaMask' }));
    await screen.findByText('Claim confirmed');
    expect(connect).not.toHaveBeenCalled();
    expect(signTransaction).not.toHaveBeenCalled();
    expect(submitFaucetClaim).not.toHaveBeenCalled();
  });

  it('keeps the unsigned review after a refused status check without creating a sent-claim hold', async () => {
    let checking = true;
    const faucetStatus = vi.fn(async (query?: FaucetStatusQuery) => {
      if (query && !checking) throw new Error('Status unavailable');
      return query ? preparedStatus() : FAUCET_AVAILABLE;
    });
    const connect = vi.fn<CantonWallet['connect']>(async () => {});
    const signTransaction = vi.fn<CantonWallet['signTransaction']>();
    const user = faucet(
      { tokens: { faucetStatus, prepareFaucetClaim: async () => faucetPreparation() } },
      signingWallet({ connect, signTransaction }),
    );
    await requestClaim(user);
    await screen.findByRole('heading', { name: 'Review your claim' });
    checking = false;
    await user.click(screen.getByRole('button', { name: 'Sign in MetaMask' }));
    expect(await screen.findByText('Status unavailable')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Sign in MetaMask' })).toBeEnabled();
    expect(screen.queryByText('Claim sent, outcome unknown')).not.toBeInTheDocument();
    expect(connect).not.toHaveBeenCalled();
    expect(signTransaction).not.toHaveBeenCalled();
  });

  it.each(['SUBMITTING', 'UNRESOLVED'] as const)(
    'labels %s before a signing preparation as token preparation',
    async (status) => {
      faucet({
        tokens: {
          faucetStatus: async () => ({
            ...FAUCET_AVAILABLE,
            claimId: 'claim-faucet-0001',
            status,
            errorCode: status === 'UNRESOLVED' ? 'GRANT_UNRESOLVED' : null,
            error: status === 'UNRESOLVED' ? 'The venue is reconciling the operator grant' : null,
          }),
        },
      });
      expect(await screen.findByRole('heading', { name: 'Preparing test tokens' })).toBeVisible();
      expect(screen.getByText('Waiting for the venue to prepare your claim.')).toBeVisible();
      expect(screen.queryByText('Claim sent, outcome unknown')).not.toBeInTheDocument();
      expect(screen.queryByText('Waiting for the venue to confirm your claim.')).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Sign in MetaMask' })).not.toBeInTheDocument();
    },
  );

  it('explains when the venue serves no faucet', async () => {
    faucet({
      tokens: {
        balances: () => Promise.resolve(BALANCES),
        // What the venue answers for a route a deployment does not serve.
        faucetStatus: () => Promise.reject(new DomainError('Resource not found', 'NOT_FOUND')),
      },
    });

    await screen.findByText('Faucet unavailable');
    expect(screen.queryByRole('button', { name: 'Get test tokens' })).not.toBeInTheDocument();
    expect(screen.queryByText('One test-token claim')).not.toBeInTheDocument();
  });
});

describe('a faucet claim whose reply never arrives', () => {
  it('keeps the exact signed retry visible when its status read returns an unrelated 404', async () => {
    let sent = false;
    const preparation = faucetPreparation();
    const faucetStatus = vi.fn(async (query?: FaucetStatusQuery) => {
      if (query && sent) throw new DomainError('Preparation not found', 'NOT_FOUND');
      return query ? preparedStatus(preparation) : FAUCET_AVAILABLE;
    });
    const prepareFaucetClaim = vi.fn(async () => preparation);
    const submitFaucetClaim = vi.fn<(input: SubmitSignatureInput) => Promise<FaucetResult>>(async () => {
      sent = true;
      throw new Error('Lost reply');
    });
    const signTransaction = vi.fn<CantonWallet['signTransaction']>(async () => ({
      signature: SIGNATURE,
      fingerprint: PREPARATION.publicKeyFingerprint,
    }));
    const user = faucet(
      { tokens: { faucetStatus, prepareFaucetClaim, submitFaucetClaim } },
      signingWallet({ signTransaction }),
    );
    await requestClaim(user);
    await user.click(await screen.findByRole('button', { name: 'Sign in MetaMask' }));
    await screen.findByText('Claim sent, outcome unknown');
    await screen.findByText('Preparation not found');
    expect(screen.queryByText('Faucet unavailable')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Sign in MetaMask' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Retry claim' }));
    expect(submitFaucetClaim.mock.calls.map(([input]) => input)).toEqual([
      { preparationId: preparation.preparationId, signature: SIGNATURE },
      { preparationId: preparation.preparationId, signature: SIGNATURE },
    ]);
    expect(signTransaction).toHaveBeenCalledOnce();
    expect(prepareFaucetClaim).toHaveBeenCalledOnce();
  });

  it('follows the current claim after another tab retires the held preparation', async () => {
    const first = faucetPreparation();
    const next = faucetPreparation({ preparationId: 'prep-faucet-0002' });
    const active: FaucetResult = {
      ...FAUCET_AVAILABLE,
      status: 'PREPARED',
      claimId: 'claim-faucet-0001',
      preparationId: next.preparationId,
      amounts: next.amounts,
    };
    let retired = false;
    const faucetStatus = vi.fn(async (query?: FaucetStatusQuery): Promise<FaucetResult> => {
      if (query?.preparationId === first.preparationId) {
        return retired
          ? { ...active, preparationId: first.preparationId, status: 'AVAILABLE', errorCode: 'CLAIM_REJECTED' }
          : { ...active, preparationId: first.preparationId };
      }
      return retired ? active : FAUCET_AVAILABLE;
    });
    const prepareFaucetClaim = vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(next);
    const submitFaucetClaim = vi.fn().mockRejectedValueOnce(new Error('Lost reply'));
    const signTransaction = vi.fn<CantonWallet['signTransaction']>(async () => ({
      signature: SIGNATURE,
      fingerprint: PREPARATION.publicKeyFingerprint,
    }));
    const user = faucet(
      { tokens: { faucetStatus, prepareFaucetClaim, submitFaucetClaim } },
      signingWallet({ signTransaction }),
    );
    await requestClaim(user);
    await user.click(await screen.findByRole('button', { name: 'Sign in MetaMask' }));
    await screen.findByText('Claim sent, outcome unknown');
    retired = true;
    await user.click(screen.getByRole('button', { name: 'Check again' }));
    await waitFor(() => expect(faucetStatus).toHaveBeenLastCalledWith(undefined, expect.anything()));
    expect(await screen.findByRole('button', { name: 'Review claim' })).toBeEnabled();
    expect(screen.queryByText('Claim sent, outcome unknown')).not.toBeInTheDocument();
    expect(screen.queryByText('Faucet unavailable')).not.toBeInTheDocument();
    expect(screen.getByText('The claim did not complete.')).toBeVisible();
    expect(screen.getByRole('textbox', { name: 'USDC amount' })).toHaveAttribute('readonly');
    await user.click(screen.getByRole('button', { name: 'Review claim' }));
    expect(await screen.findByRole('button', { name: 'Sign in MetaMask' })).toBeEnabled();
    expect(screen.queryByText('The claim did not complete.')).not.toBeInTheDocument();
    expect(prepareFaucetClaim).toHaveBeenCalledTimes(2);
    expect(signTransaction).toHaveBeenCalledOnce();
    expect(submitFaucetClaim).toHaveBeenCalledOnce();
  });

  it('retains a sent claim through fresh PREPARED reads and retries the same signature', async () => {
    const preparation = faucetPreparation();
    let status: FaucetResult = {
      ...FAUCET_AVAILABLE,
      status: 'PREPARED',
      claimId: 'claim-faucet-0001',
      preparationId: preparation.preparationId,
      amounts: preparation.amounts,
    };
    const faucetStatus = vi.fn(async () => ({ ...status }));
    const prepareFaucetClaim = vi.fn(async () => preparation);
    const submitFaucetClaim = vi
      .fn()
      .mockRejectedValueOnce(new Error('Lost reply'))
      .mockImplementationOnce(async () => {
        status = CLAIMED;
        return status;
      });
    const signTransaction = vi.fn<CantonWallet['signTransaction']>(async () => ({
      signature: SIGNATURE,
      fingerprint: PREPARATION.publicKeyFingerprint,
    }));
    const user = faucet(
      { tokens: { faucetStatus, prepareFaucetClaim, submitFaucetClaim } },
      signingWallet({ signTransaction }),
    );
    await requestClaim(user);
    await user.click(await screen.findByRole('button', { name: 'Sign in MetaMask' }));
    await screen.findByText('Claim sent, outcome unknown');
    await user.click(screen.getByRole('button', { name: 'Check again' }));
    await waitFor(() =>
      expect(faucetStatus).toHaveBeenCalledWith({ preparationId: preparation.preparationId }, expect.anything()),
    );
    expect(screen.queryByRole('button', { name: 'Get test tokens' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Sign in MetaMask' })).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Retry claim' }));
    await screen.findByText('Claim confirmed');
    expect(submitFaucetClaim.mock.calls.map(([input]) => input)).toEqual([
      { preparationId: preparation.preparationId, signature: SIGNATURE },
      { preparationId: preparation.preparationId, signature: SIGNATURE },
    ]);
    expect(signTransaction).toHaveBeenCalledOnce();
    expect(prepareFaucetClaim).toHaveBeenCalledOnce();
  });

  it('closes signing while the outcome is unknown, even when the status read also fails', async () => {
    const prepared: FaucetResult = {
      ...FAUCET_AVAILABLE,
      claimId: 'claim-faucet-0001',
      preparationId: 'prep-faucet-0001',
      amounts: faucetPreparation().amounts,
      status: 'PREPARED',
      updateId: null,
      errorCode: null,
      error: null,
    };
    let answer: () => Promise<FaucetResult> = () => Promise.resolve(prepared);
    const submitFaucetClaim = vi.fn(() => Promise.reject(new Error('The venue could not be reached.')));
    const signTransaction = vi.fn<CantonWallet['signTransaction']>(() =>
      Promise.resolve({
        signature: SIGNATURE,
        fingerprint: PREPARATION.publicKeyFingerprint,
      }),
    );

    const user = faucet(
      {
        tokens: {
          balances: () => Promise.resolve(BALANCES),
          faucetStatus: () => answer(),
          prepareFaucetClaim: () => Promise.resolve(faucetPreparation()),
          submitFaucetClaim,
        },
      },
      signingWallet({ signTransaction }),
    );

    await requestClaim(user);
    await user.click(await screen.findByRole('button', { name: 'Sign in MetaMask' }));

    // The status read fails too, so nothing new is known about the claim.
    answer = () => Promise.reject(new Error('The venue could not be reached.'));

    expect(await screen.findByText('Claim sent, outcome unknown')).toBeInTheDocument();
    // The cached PREPARED status must not put a signing button back.
    expect(screen.queryByRole('button', { name: 'Sign in MetaMask' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Get test tokens' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Check again' })).toBeInTheDocument();
    expect(signTransaction).toHaveBeenCalledTimes(1);
    expect(submitFaucetClaim).toHaveBeenCalledTimes(1);

    // The venue answers at last, and its answer is what is shown.
    answer = () => Promise.resolve(CLAIMED);
    await user.click(screen.getByRole('button', { name: 'Check again' }));

    expect(await within(card('Test tokens')).findByText('Claim confirmed')).toBeInTheDocument();
    expect(screen.queryByText('Claim sent, outcome unknown')).not.toBeInTheDocument();
    expect(submitFaucetClaim).toHaveBeenCalledTimes(1);
  });

  it('watches a pending claim until it completes', async () => {
    let status: FaucetResult = {
      ...FAUCET_AVAILABLE,
      claimId: 'claim-faucet-0001',
      preparationId: 'prep-faucet-0001',
      status: 'SUBMITTING',
      updateId: null,
      errorCode: null,
      error: null,
    };

    faucet({
      tokens: { faucetStatus: () => Promise.resolve(status) },
    });

    expect(await screen.findByText('Submitting')).toBeInTheDocument();

    status = CLAIMED;

    expect(
      await within(card('Test tokens')).findByText('Claim confirmed', {}, { timeout: 10_000 }),
    ).toBeInTheDocument();
  });
});

describe('a test token claim whose signing window closes', () => {
  const NOW = Date.parse('2026-10-10T12:00:00Z');
  const AVAILABLE = FAUCET_AVAILABLE;

  it.each(['PREPARATION_EXPIRED', 'PREPARATION_MISMATCH'])(
    'releases a signature the venue definitively refused before dispatch (%s)',
    async (code) => {
      const prepared = faucetPreparation();
      const next = faucetPreparation({ preparationId: 'prep-faucet-0002' });
      const prepareFaucetClaim = vi.fn().mockResolvedValueOnce(prepared).mockResolvedValueOnce(next);
      const submitFaucetClaim = vi
        .fn()
        .mockRejectedValueOnce(new DomainError('The signing request expired; prepare it again', 'CONFLICT', code))
        .mockResolvedValueOnce({ ...CLAIMED, preparationId: next.preparationId });
      const signTransaction = vi.fn<CantonWallet['signTransaction']>(async () => ({
        signature: SIGNATURE,
        fingerprint: PREPARATION.publicKeyFingerprint,
      }));
      const user = faucet(
        {
          tokens: {
            faucetStatus: async (query) =>
              query ? preparedStatus(query.preparationId === next.preparationId ? next : prepared) : AVAILABLE,
            prepareFaucetClaim,
            submitFaucetClaim,
          },
        },
        signingWallet({ signTransaction }),
      );
      await requestClaim(user);
      await user.click(await screen.findByRole('button', { name: 'Sign in MetaMask' }));
      expect(
        await screen.findByText(
          code === 'PREPARATION_EXPIRED'
            ? 'The signing window closed. Review your claim again.'
            : 'The signing request changed. Review your claim again.',
        ),
      ).toBeVisible();
      expect(screen.queryByRole('button', { name: 'Retry claim' })).not.toBeInTheDocument();
      await requestClaim(user);
      await user.click(await screen.findByRole('button', { name: 'Sign in MetaMask' }));
      expect(submitFaucetClaim.mock.calls.map(([input]) => input.preparationId)).toEqual([
        prepared.preparationId,
        next.preparationId,
      ]);
      expect(signTransaction).toHaveBeenCalledTimes(2);
    },
  );

  it('offers Get test tokens again and signs the new claim after the earlier review expires', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(NOW);
    const first = faucetPreparation({ expiresAt: '2026-10-10T12:00:01Z' });
    const next = faucetPreparation({ preparationId: 'prep-faucet-0002', expiresAt: '2026-10-10T12:01:00Z' });
    const prepareFaucetClaim = vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(next);
    let status = AVAILABLE;
    const submitFaucetClaim = vi.fn(async () => {
      status = CLAIMED;
      return CLAIMED;
    });
    const connect = vi.fn<CantonWallet['connect']>(async () => {});
    const signTransaction = vi.fn<CantonWallet['signTransaction']>(async () => ({
      signature: SIGNATURE,
      fingerprint: PREPARATION.publicKeyFingerprint,
    }));
    try {
      const user = faucet(
        {
          tokens: {
            faucetStatus: async (query) =>
              query ? preparedStatus(query.preparationId === next.preparationId ? next : first) : status,
            prepareFaucetClaim,
            submitFaucetClaim,
          },
        },
        signingWallet({ connect, signTransaction }),
      );
      await requestClaim(user);
      await screen.findByRole('list', { name: 'Tokens to receive' });
      clock.mockReturnValue(NOW + 1_000);
      await user.click(screen.getByRole('button', { name: 'Sign in MetaMask' }));

      expect(await screen.findByText('The signing window closed. Review your claim again.')).toBeVisible();
      expect(screen.queryByRole('button', { name: 'Sign in MetaMask' })).not.toBeInTheDocument();
      expect(connect).not.toHaveBeenCalled();
      expect(signTransaction).not.toHaveBeenCalled();
      expect(submitFaucetClaim).not.toHaveBeenCalled();
      await requestClaim(user);
      expect(await screen.findByRole('list', { name: 'Tokens to receive' })).toBeVisible();
      expect(screen.queryByText('The signing window closed. Review your claim again.')).not.toBeInTheDocument();
      await user.click(screen.getByRole('button', { name: 'Sign in MetaMask' }));

      await waitFor(() =>
        expect(submitFaucetClaim).toHaveBeenCalledExactlyOnceWith({
          preparationId: next.preparationId,
          signature: SIGNATURE,
        }),
      );
      expect(prepareFaucetClaim).toHaveBeenCalledTimes(2);
      expect(signTransaction).toHaveBeenCalledOnce();
    } finally {
      clock.mockRestore();
    }
  });

  it('returns to Get test tokens when the window closes during wallet connection', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(NOW);
    let finishConnect!: () => void;
    const connection = new Promise<void>((resolve) => {
      finishConnect = resolve;
    });
    const connect = vi.fn<CantonWallet['connect']>(() => connection);
    const signTransaction = vi.fn<CantonWallet['signTransaction']>();
    const submitFaucetClaim = vi.fn();
    try {
      const user = faucet(
        {
          tokens: {
            faucetStatus: async (query) =>
              query ? preparedStatus(faucetPreparation({ expiresAt: '2026-10-10T12:00:01Z' })) : AVAILABLE,
            prepareFaucetClaim: async () => faucetPreparation({ expiresAt: '2026-10-10T12:00:01Z' }),
            submitFaucetClaim,
          },
        },
        signingWallet({ connect, signTransaction }),
      );
      await requestClaim(user);
      await user.click(await screen.findByRole('button', { name: 'Sign in MetaMask' }));
      expect(connect).toHaveBeenCalledOnce();
      clock.mockReturnValue(NOW + 1_000);
      await act(async () => finishConnect());

      expect(await screen.findByRole('button', { name: 'Review claim' })).toBeEnabled();
      expect(screen.getByText('The signing window closed. Review your claim again.')).toBeVisible();
      expect(screen.queryByRole('button', { name: 'Sign in MetaMask' })).not.toBeInTheDocument();
      expect(signTransaction).not.toHaveBeenCalled();
      expect(submitFaucetClaim).not.toHaveBeenCalled();
    } finally {
      clock.mockRestore();
    }
  });

  it('keeps the reviewed bundle after a wallet refusal and retries the same claim', async () => {
    const prepared = faucetPreparation();
    const prepareFaucetClaim = vi.fn(async () => prepared);
    const submitFaucetClaim = vi.fn(async () => CLAIMED);
    const signTransaction = vi
      .fn<CantonWallet['signTransaction']>()
      .mockRejectedValueOnce(new WalletError('rejected', 'You dismissed the MetaMask prompt.'))
      .mockResolvedValueOnce({ signature: SIGNATURE, fingerprint: PREPARATION.publicKeyFingerprint });
    const user = faucet(
      {
        tokens: {
          faucetStatus: async (query) => (query ? preparedStatus(prepared) : AVAILABLE),
          prepareFaucetClaim,
          submitFaucetClaim,
        },
      },
      signingWallet({ signTransaction }),
    );
    await requestClaim(user);
    await user.click(await screen.findByRole('button', { name: 'Sign in MetaMask' }));
    expect(await screen.findByText(/You dismissed the MetaMask prompt/)).toBeVisible();
    expect(screen.getByRole('list', { name: 'Tokens to receive' })).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Get test tokens' })).not.toBeInTheDocument();
    expect(submitFaucetClaim).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Sign in MetaMask' }));
    await waitFor(() =>
      expect(submitFaucetClaim).toHaveBeenCalledExactlyOnceWith({
        preparationId: prepared.preparationId,
        signature: SIGNATURE,
      }),
    );
    expect(prepareFaucetClaim).toHaveBeenCalledOnce();
  });

  it('keeps a sent claim held after its deadline while its status cannot be checked', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(NOW);
    const prepared = faucetPreparation({ expiresAt: '2026-10-10T12:00:01Z' });
    const prepareFaucetClaim = vi.fn(async () => prepared);
    let sent = false;
    const submitFaucetClaim = vi.fn(async () => {
      sent = true;
      throw new Error('Lost reply');
    });
    const signTransaction = vi.fn<CantonWallet['signTransaction']>(async () => ({
      signature: SIGNATURE,
      fingerprint: PREPARATION.publicKeyFingerprint,
    }));
    try {
      const user = faucet(
        {
          tokens: {
            faucetStatus: async (query) => {
              if (sent) throw new Error('Status unavailable');
              return query ? preparedStatus(prepared) : AVAILABLE;
            },
            prepareFaucetClaim,
            submitFaucetClaim,
          },
        },
        signingWallet({ signTransaction }),
      );
      await requestClaim(user);
      await user.click(await screen.findByRole('button', { name: 'Sign in MetaMask' }));
      expect(await screen.findByText('Claim sent, outcome unknown')).toBeVisible();
      clock.mockReturnValue(NOW + 2_000);
      await user.click(screen.getByRole('button', { name: 'Check again' }));
      expect(await screen.findByText('Status unavailable')).toBeVisible();
      expect(screen.getByText('Claim sent, outcome unknown')).toBeVisible();
      expect(screen.queryByRole('button', { name: 'Get test tokens' })).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Sign in MetaMask' })).not.toBeInTheDocument();
      expect(screen.queryByText('The signing window closed. Review your claim again.')).not.toBeInTheDocument();
      expect(prepareFaucetClaim).toHaveBeenCalledOnce();
      expect(signTransaction).toHaveBeenCalledOnce();
      expect(submitFaucetClaim).toHaveBeenCalledOnce();
    } finally {
      clock.mockRestore();
    }
  });
});
