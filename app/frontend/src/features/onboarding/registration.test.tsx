import type { Onboarding } from '@canton-dex/client';
import { createPartySetupWizard, WalletError, type SnapWallet } from '@canton-dex/client/wallets';
import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  clickButton,
  clientForTest,
  hashHex,
  createOnboardingIn,
  createParty,
  renderTrader,
  signer,
} from '../../test/onboarding';
import { createSnapWalletForTest, createPartySetupWizardForTest } from '../../test/wallets';

const signButton = 'Sign and register with MetaMask';
const approved = createOnboardingIn('AWAITING_PARTY');
const preparedParty = createParty('PREPARED');
const prepared: Onboarding = { ...approved, party: preparedParty };

/** A trader with a connected wallet on the registration panel. `initial` is what the backend reports first. */
async function openRegistration(initial: Onboarding = approved) {
  const client = clientForTest();
  const loadOwnOnboarding = vi.spyOn(client.onboarding, 'loadOwnOnboarding').mockResolvedValue(initial);
  const prepare = vi.spyOn(client.onboarding, 'prepareParty').mockImplementation(() => {
    loadOwnOnboarding.mockResolvedValue(prepared);
    return Promise.resolve(prepared);
  });
  const submitParty = vi.spyOn(client.onboarding, 'submitParty').mockImplementation(() => {
    const submitted = createOnboardingIn('PARTY_SUBMITTING');
    loadOwnOnboarding.mockResolvedValue(submitted);
    return Promise.resolve(submitted);
  });
  const loadPublicKey = vi.fn<SnapWallet['loadPublicKey']>().mockResolvedValue(signer);
  const signTopology = vi
    .fn<SnapWallet['signTopology']>()
    .mockResolvedValue({ signature: 'signature', fingerprint: signer.fingerprint });
  const wallet = createSnapWalletForTest({ loadPublicKey, signTopology });
  const isCurrent = vi.fn(() => true);
  const wizard = createPartySetupWizardForTest({ phase: 'snap', snapSession: { wallet, isCurrent } });
  vi.mocked(createPartySetupWizard).mockReturnValue(wizard);
  const page = renderTrader(client);
  await screen.findByRole('heading', { name: 'Register your party' });
  const disconnectWallet = () => {
    isCurrent.mockReturnValue(false);
    wizard.setSnapshot({ phase: 'wallet', snapSession: null });
  };
  return { client, loadOwnOnboarding, prepare, submitParty, loadPublicKey, signTopology, disconnectWallet, page };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('preparing the party', () => {
  it('shows the approved party name before anything is prepared', async () => {
    await openRegistration();
    expect(screen.getByText('Party name')).toBeDefined();
    expect(screen.getByText('dex_patagonia')).toBeDefined();
    expect(screen.queryByText('Registration hash')).toBeNull();
    expect(screen.getByRole('button', { name: 'Prepare party' })).toBeDefined();
  });

  it('falls back to the suggested name when the operator approved without one', async () => {
    const withoutHint = { ...approved, review: approved.review && { ...approved.review, partyHint: null } };
    const { loadOwnOnboarding } = await openRegistration(withoutHint);
    expect(screen.getByText(approved.suggestedPartyHint)).toBeDefined();
    loadOwnOnboarding.mockResolvedValue({ ...withoutHint, suggestedPartyHint: 'dex_updated' });
    await clickButton('Check for updates');
    await screen.findByText('dex_updated');
  });

  it('sends the key of the chosen index and then shows what will be signed', async () => {
    const { prepare, loadPublicKey, signTopology } = await openRegistration();
    fireEvent.change(screen.getByLabelText('Canton key index'), { target: { value: '7' } });
    await clickButton('Prepare party');
    await screen.findByText(hashHex);
    expect(loadPublicKey).toHaveBeenCalledExactlyOnceWith(7);
    expect(prepare).toHaveBeenCalledExactlyOnceWith(approved.id, { publicKey: signer.publicKey });
    expect(screen.getByText(preparedParty.partyId)).toBeDefined();
    expect(screen.getByText('venue-network')).toBeDefined();
    expect(screen.getByText('venue-node')).toBeDefined();
    expect(screen.getByRole('button', { name: signButton })).toBeDefined();
    expect(signTopology).not.toHaveBeenCalled();
  });

  it.each(['', '-1', '1001', '1.5'])('disables the action for the key index %j', async (keyIndex) => {
    const { loadPublicKey } = await openRegistration();
    fireEvent.change(screen.getByLabelText('Canton key index'), { target: { value: keyIndex } });
    const button = screen.getByRole<HTMLButtonElement>('button', { name: 'Prepare party' });
    expect(button.disabled).toBe(true);
    fireEvent.click(button);
    expect(loadPublicKey).not.toHaveBeenCalled();
  });

  it.each([
    ['a dismissed prompt', new WalletError('rejected', 'You dismissed the MetaMask prompt.')],
    ['a Snap failure', new WalletError('snap', 'MetaMask could not run canton_getPublicKey: locked')],
  ])('reports %s when exporting the key and prepares nothing', async (_name, failure) => {
    const { loadPublicKey, prepare } = await openRegistration();
    loadPublicKey.mockRejectedValueOnce(failure);
    await clickButton('Prepare party');
    await screen.findByText(failure.message);
    expect(prepare).not.toHaveBeenCalled();
    await clickButton('Prepare party');
    await screen.findByText(hashHex);
  });

  it('reports a backend refusal to prepare and can try again', async () => {
    const { prepare } = await openRegistration();
    prepare.mockRejectedValueOnce(new Error('HTTP 409: This party is already registered on the synchronizer'));
    await clickButton('Prepare party');
    await screen.findByText(/This party is already registered on the synchronizer/);
    expect(screen.getByRole('button', { name: 'Prepare party' })).toBeDefined();
    await clickButton('Prepare party');
    await screen.findByText(hashHex);
  });

  it('disables verification when the venue omits the topology', async () => {
    const { loadPublicKey } = await openRegistration({
      ...prepared,
      party: { ...preparedParty, topologyTransactions: [] },
    });
    expect(screen.getByText('The venue returned incomplete registration details.')).toBeDefined();
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Verify wallet key' }).disabled).toBe(true);
    expect(loadPublicKey).not.toHaveBeenCalled();
  });

  it('refuses a preparation made for another wallet key', async () => {
    const { prepare, signTopology } = await openRegistration();
    prepare.mockResolvedValueOnce({ ...prepared, party: { ...preparedParty, publicKey: 'another-key' } });
    await clickButton('Prepare party');
    await screen.findByText('Choose the wallet and key index used to prepare this party.');
    expect(signTopology).not.toHaveBeenCalled();
  });

  it('asks to verify the wallet key of a preparation found on a new visit', async () => {
    const { prepare, loadPublicKey, signTopology } = await openRegistration(prepared);
    await clickButton('Verify wallet key');
    await screen.findByRole('button', { name: signButton });
    expect(loadPublicKey).toHaveBeenCalledOnce();
    // The saved preparation is reused, not replaced.
    expect(prepare).not.toHaveBeenCalled();
    expect(signTopology).not.toHaveBeenCalled();
  });

  it.each(['expires', 'is replaced'])(
    'discards the key when the saved preparation %s during verification',
    async (change) => {
      const { loadOwnOnboarding, loadPublicKey, prepare, submitParty, signTopology } = await openRegistration(prepared);
      const prompt = Promise.withResolvers<typeof signer>();
      loadPublicKey.mockReturnValueOnce(prompt.promise);
      await clickButton('Verify wallet key');
      expect(loadPublicKey).toHaveBeenCalledExactlyOnceWith(0);

      if (change === 'expires') {
        vi.spyOn(Date, 'now').mockReturnValue(Date.parse(preparedParty.expiresAt) + 1);
      } else {
        loadOwnOnboarding.mockResolvedValue({
          ...prepared,
          party: { ...preparedParty, preparationId: 'replacement', participantId: 'other-node' },
        });
        await clickButton('Check for updates');
        await screen.findByText('other-node');
      }
      await act(async () => {
        prompt.resolve(signer);
        await prompt.promise;
      });
      await screen.findByText('The registration changed or expired. Review it and try again.');
      expect(screen.queryByRole('button', { name: signButton })).toBeNull();
      expect(prepare).not.toHaveBeenCalled();
      expect(submitParty).not.toHaveBeenCalled();
      expect(signTopology).not.toHaveBeenCalled();
    },
  );

  it('refuses a wallet key that differs from the one a saved preparation was made for', async () => {
    const { loadPublicKey, signTopology } = await openRegistration(prepared);
    loadPublicKey.mockResolvedValueOnce({ publicKey: 'another-key', fingerprint: 'another-fingerprint' });
    await clickButton('Verify wallet key');
    await screen.findByText('Choose the wallet and key index used to prepare this party.');
    expect(screen.getByRole('button', { name: 'Verify wallet key' })).toBeDefined();
    expect(signTopology).not.toHaveBeenCalled();
  });

  it('forgets the verified key and the error when the key index changes', async () => {
    const { loadPublicKey } = await openRegistration(prepared);
    loadPublicKey.mockResolvedValueOnce({ publicKey: 'another-key', fingerprint: 'another-fingerprint' });
    await clickButton('Verify wallet key');
    await screen.findByText('Choose the wallet and key index used to prepare this party.');
    fireEvent.change(screen.getByLabelText('Canton key index'), { target: { value: '3' } });
    expect(screen.queryByText('Choose the wallet and key index used to prepare this party.')).toBeNull();
    await clickButton('Verify wallet key');
    await screen.findByRole('button', { name: signButton });
    expect(loadPublicKey).toHaveBeenLastCalledWith(3);
  });

  it('treats an expired preparation as none and prepares a new one', async () => {
    const expired = { ...approved, party: createParty('PREPARED', -1000) };
    const { prepare } = await openRegistration(expired);
    expect(screen.queryByText('Registration hash')).toBeNull();
    await clickButton('Prepare party');
    await waitFor(() => {
      expect(prepare).toHaveBeenCalledOnce();
    });
  });

  it('offers a new preparation after the participant rejected one', async () => {
    const { prepare } = await openRegistration(createOnboardingIn('PARTY_REJECTED'));
    expect(
      screen.getByText('The participant rejected the registration. Prepare a new request with your wallet.'),
    ).toBeDefined();
    await clickButton('Prepare party');
    await screen.findByText(hashHex);
    expect(prepare).toHaveBeenCalledOnce();
  });
});

describe('signing and submitting', () => {
  async function readyToSign() {
    const context = await openRegistration();
    await clickButton('Prepare party');
    await screen.findByText(hashHex);
    return context;
  }

  it.each([
    ['PARTY_ALLOCATION_LIMIT', /reached its party allocation limit/],
    ['PARTY_ALLOCATION_DENIED', /check your party allocation limit and registration permissions/],
    ['PARTY_SESSION_EXPIRED', /Sign out and sign in again/],
  ] as const)('shows %s after signing and waits for explicit recovery', async (registrationBlock, message) => {
    const { loadOwnOnboarding, submitParty, prepare, signTopology } = await readyToSign();
    const rejected: Onboarding = {
      ...createOnboardingIn('PARTY_REJECTED'),
      party: { ...preparedParty, status: 'REJECTED', registrationBlock },
    };
    submitParty.mockImplementationOnce(() => {
      loadOwnOnboarding.mockResolvedValue(rejected);
      return Promise.resolve(rejected);
    });
    await clickButton(signButton);
    expect((await screen.findByRole('alert')).textContent).toMatch(message);
    await clickButton('Check for updates');
    expect(screen.queryByRole('button', { name: 'Prepare party' })).toBeNull();
    expect(screen.queryByRole('button', { name: signButton })).toBeNull();
    expect(screen.getByText('Party registration blocked: stopped')).toBeDefined();
    await clickButton('Resume after resolving the issue');
    expect(screen.getByRole('button', { name: 'Prepare party' })).toBeDefined();
    expect(prepare).toHaveBeenCalledOnce();
    expect(signTopology).toHaveBeenCalledOnce();
    expect(submitParty).toHaveBeenCalledOnce();
  });

  it('signs the prepared topology with the approved name and submits the signature once', async () => {
    const { submitParty, signTopology } = await readyToSign();
    await clickButton(signButton);
    await screen.findByText('Waiting for the participant to confirm your signed registration.');
    expect(signTopology).toHaveBeenCalledExactlyOnceWith({ ...preparedParty, partyHint: 'dex_patagonia' }, signer, 0);
    expect(submitParty).toHaveBeenCalledExactlyOnceWith(approved.id, { preparationId: 'prep', signature: 'signature' });
    expect(screen.queryByRole('heading', { name: 'Register your party' })).toBeNull();
  });

  it.each([
    ['a dismissed prompt', new WalletError('rejected', 'You dismissed the MetaMask prompt.')],
    [
      'a topology that does not match',
      new WalletError('response', 'The topology does not match this party registration.'),
    ],
  ])('submits nothing after %s and lets the trader sign again', async (_name, failure) => {
    const { submitParty, signTopology } = await readyToSign();
    signTopology.mockRejectedValueOnce(failure);
    await clickButton(signButton);
    await screen.findByText(failure.message);
    expect(submitParty).not.toHaveBeenCalled();
    await clickButton(signButton);
    await waitFor(() => {
      expect(submitParty).toHaveBeenCalledOnce();
    });
  });

  it('shows a backend refusal of the signature and reads the application again', async () => {
    const { submitParty, loadOwnOnboarding } = await readyToSign();
    submitParty.mockReset().mockRejectedValueOnce(new Error('HTTP 400: Invalid preparation signature'));
    loadOwnOnboarding.mockClear();
    await clickButton(signButton);
    await screen.findByText(/Invalid preparation signature/);
    await waitFor(() => {
      expect(loadOwnOnboarding).toHaveBeenCalled();
    });
    expect(screen.getByRole('button', { name: signButton })).toBeDefined();
  });

  it('refuses to ask the wallet once the preparation has expired', async () => {
    const { signTopology, loadOwnOnboarding } = await openRegistration();
    const now = Date.now();
    const shortLived: Onboarding = {
      ...prepared,
      party: { ...preparedParty, expiresAt: new Date(now + 60_000).toISOString() },
    };
    loadOwnOnboarding.mockResolvedValue(shortLived);
    await clickButton('Check for updates');
    await screen.findByText(hashHex);
    await clickButton('Verify wallet key');
    await screen.findByRole('button', { name: signButton });
    // The clock passes the expiry while the panel is still showing the preparation.
    const dateNow = vi.spyOn(Date, 'now').mockReturnValue(now + 120_000);
    await clickButton(signButton);
    await screen.findByText('The registration expired. Prepare it again.');
    expect(signTopology).not.toHaveBeenCalled();
    dateNow.mockRestore();
  });

  it('reads the application again when the preparation expires on screen', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { loadOwnOnboarding } = await openRegistration({
      ...prepared,
      party: { ...preparedParty, expiresAt: new Date(Date.now() + 5_000).toISOString() },
    });
    loadOwnOnboarding.mockClear();
    loadOwnOnboarding.mockResolvedValue(approved);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_100);
    });
    await waitFor(() => {
      expect(loadOwnOnboarding).toHaveBeenCalled();
    });
    await screen.findByRole('button', { name: 'Prepare party' });
  });

  it('discards a signature that arrives after the trader disconnected the wallet', async () => {
    const { submitParty, signTopology, disconnectWallet } = await readyToSign();
    let finish!: () => void;
    signTopology.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = () => {
          resolve({ signature: 'signature', fingerprint: signer.fingerprint });
        };
      }),
    );
    await clickButton(signButton);
    await waitFor(() => {
      expect(signTopology).toHaveBeenCalledOnce();
    });
    act(disconnectWallet);
    await act(async () => {
      finish();
      await Promise.resolve();
    });
    expect(submitParty).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Connect MetaMask + Canton Snap' })).toBeDefined();
  });

  it('discards a signature that arrives after the screen closed', async () => {
    const { submitParty, signTopology, page } = await readyToSign();
    let finish!: () => void;
    signTopology.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = () => {
          resolve({ signature: 'signature', fingerprint: signer.fingerprint });
        };
      }),
    );
    await clickButton(signButton);
    await waitFor(() => {
      expect(signTopology).toHaveBeenCalledOnce();
    });
    page.unmount();
    await act(async () => {
      finish();
      await Promise.resolve();
    });
    expect(submitParty).not.toHaveBeenCalled();
  });

  it('asks the wallet once for a double click', async () => {
    const { signTopology, submitParty } = await readyToSign();
    const button = screen.getByRole('button', { name: signButton });
    fireEvent.click(button);
    fireEvent.click(button);
    await waitFor(() => {
      expect(submitParty).toHaveBeenCalledOnce();
    });
    expect(signTopology).toHaveBeenCalledOnce();
  });
});
