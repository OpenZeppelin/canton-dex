import type { Onboarding } from '@canton-dex/client';
import { createPartySetupWizard, type SnapWallet } from '@canton-dex/client/wallets';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { OperatorOnboarding } from './OperatorOnboarding';
import {
  clickButton,
  clientForTest,
  hashBase64,
  hashHex,
  createParty,
  renderTrader,
  signer,
} from '../../test/onboarding';
import {
  createSnapWalletForTest,
  cip103Option,
  createPartySetupWizardForTest,
  snapOption,
  createWalletConnectionForTest,
} from '../../test/wallets';

const pending: Onboarding = {
  id: 'application-1',
  accountId: 'trader-1',
  application: { legalName: 'Patagonia Markets', countryCode: 'AR', documents: [] },
  status: 'AWAITING_REVIEW_AND_PARTY',
  createdAt: '2026-11-24T12:00:00Z',
  review: null,
  party: null,
  pendingPartyChallenge: null,
  verifiedPartyId: null,
  ledgerSteps: [],
  suggestedPartyHint: 'dex_patagonia_markets',
};
const approved: Onboarding = {
  ...pending,
  status: 'AWAITING_PARTY',
  review: {
    decision: 'APPROVED',
    approvedPoolIds: ['p1', 'p2'],
    partyHint: 'dex_patagonia',
    reviewedAt: pending.createdAt,
    reviewedBy: 'operator',
  },
};

it('sends selected document metadata and resumes the saved application on a new visit', async () => {
  const client = clientForTest();
  vi.spyOn(client.onboarding, 'loadOwnOnboarding').mockResolvedValueOnce(null).mockResolvedValue(pending);
  const submit = vi.spyOn(client.onboarding, 'submitApplication').mockResolvedValue(pending);
  const page = renderTrader(client);
  const submitButton = await screen.findByRole('button', { name: 'Submit application' });
  expect(screen.queryByRole('button', { name: 'Connect MetaMask + Canton Snap' })).toBeNull();
  fireEvent.change(screen.getByRole('textbox', { name: 'Legal name' }), { target: { value: '  Patagonia Markets ' } });
  const country = screen.getByRole('textbox', { name: 'Country of incorporation' });
  fireEvent.change(country, { target: { value: 'ARG' } });
  fireEvent.click(submitButton);
  await screen.findByText(/Use a two-letter ISO country code/);
  await screen.findByText('Choose at least one supporting document');
  expect(submit).not.toHaveBeenCalled();
  fireEvent.change(country, { target: { value: 'ar' } });
  fireEvent.click(screen.getByRole('checkbox', { name: 'passport.pdf' }));
  fireEvent.click(submitButton);
  await screen.findByText(/Waiting for the venue operator/);
  expect(submit.mock.calls[0]?.[0]).toMatchObject({
    legalName: 'Patagonia Markets',
    countryCode: 'AR',
    documents: [
      {
        category: 'IDENTITY',
        fileName: 'passport.pdf',
        mediaType: 'application/pdf',
        sizeBytes: 182_311,
        simulated: true,
      },
    ],
  });
  expect(submit.mock.calls[0]?.[0].documents[0]?.id).toMatch(/^[0-9a-f-]{36}$/);
  page.unmount();
  renderTrader(client);
  await screen.findByText('Patagonia Markets');
  expect(screen.queryByRole('button', { name: 'Connect MetaMask + Canton Snap' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Submit application' })).toBeNull();
});

it('sends the eligible pools selected by the operator and validates the suggested party name', async () => {
  const client = clientForTest();
  vi.spyOn(client.admin, 'listOnboardings').mockResolvedValueOnce([pending]).mockResolvedValue([approved]);
  vi.spyOn(client.pools, 'listPools').mockResolvedValue([
    { poolId: 'p1', name: 'USD / EUR' },
    { poolId: 'p2', name: 'USD / GBP' },
  ]);
  const decide = vi.spyOn(client.admin, 'reviewOnboarding').mockResolvedValue(approved);
  render(<OperatorOnboarding client={client} />);
  fireEvent.click(await screen.findByRole('button', { name: pending.application.legalName }));
  const pool = await screen.findByRole('checkbox', { name: 'USD / EUR' });
  fireEvent.click(screen.getByRole('button', { name: 'Accept with 0 pools' }));
  expect(decide).not.toHaveBeenCalled();
  await screen.findByText('Select at least one pool.');
  fireEvent.click(pool);
  fireEvent.change(screen.getByRole('textbox', { name: 'Party name' }), { target: { value: 'invalid-name' } });
  fireEvent.click(screen.getByRole('button', { name: 'Accept with 1 pool' }));
  expect(decide).not.toHaveBeenCalled();
  fireEvent.change(screen.getByRole('textbox', { name: 'Party name' }), { target: { value: 'dex_patagonia' } });
  fireEvent.click(screen.getByRole('checkbox', { name: 'USD / GBP' }));
  fireEvent.click(screen.getByRole('button', { name: 'Accept with 2 pools' }));
  await waitFor(() => {
    expect(decide).toHaveBeenCalledWith(pending.id, {
      decision: 'APPROVED',
      approvedPoolIds: ['p1', 'p2'],
      partyHint: 'dex_patagonia',
    });
  });
  await screen.findByText('2 pools approved.');
  expect(screen.queryByText(/p1|p2/)).toBeNull();
});

it('rejects from an empty venue and shows the decision to the trader', async () => {
  const client = clientForTest();
  const rejected: Onboarding = {
    ...pending,
    status: 'REJECTED',
    review: {
      decision: 'REJECTED',
      approvedPoolIds: [],
      reviewedAt: pending.createdAt,
      reviewedBy: 'operator',
      partyHint: null,
    },
  };
  vi.spyOn(client.admin, 'listOnboardings').mockResolvedValue([pending]);
  vi.spyOn(client.pools, 'listPools').mockResolvedValue([]);
  vi.spyOn(client.onboarding, 'loadOwnOnboarding').mockResolvedValue(rejected);
  const decide = vi.spyOn(client.admin, 'reviewOnboarding').mockResolvedValue(rejected);
  const page = render(<OperatorOnboarding client={client} />);
  fireEvent.click(await screen.findByRole('button', { name: pending.application.legalName }));
  await screen.findByText(/No eligible pools/);
  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Accept with 0 pools' }).disabled).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: 'Reject' }));
  expect(decide).not.toHaveBeenCalled();
  const dialog = await screen.findByRole('dialog', { name: 'Reject this application?' });
  fireEvent.click(within(dialog).getByRole('button', { name: 'Yes, reject' }));
  await waitFor(() => {
    expect(decide).toHaveBeenCalledWith(pending.id, {
      decision: 'REJECTED',
      approvedPoolIds: [],
      partyHint: null,
    });
  });
  page.unmount();
  renderTrader(client);
  await screen.findByText('Application rejected by the venue.');
  expect(screen.queryByRole('button', { name: 'Connect MetaMask + Canton Snap' })).toBeNull();
  expect(screen.getByText('Application rejected: stopped')).toBeDefined();
});

const signButton = 'Sign and register with MetaMask';

function setupRegistration() {
  const client = clientForTest();
  const loadOwnOnboarding = vi.spyOn(client.onboarding, 'loadOwnOnboarding').mockResolvedValue(approved);
  function report(next: Onboarding) {
    loadOwnOnboarding.mockResolvedValue(next);
    return Promise.resolve(next);
  }
  const prepared = { ...approved, party: createParty('PREPARED') };
  const prepare = vi.spyOn(client.onboarding, 'prepareParty').mockImplementation(() => report(prepared));
  const signature = { signature: 'signature', fingerprint: signer.fingerprint };
  const signTopology = vi.fn<SnapWallet['signTopology']>().mockResolvedValue(signature);
  const wallet = createSnapWalletForTest({ loadPublicKey: () => Promise.resolve(signer), signTopology });
  const connection = createWalletConnectionForTest('trader');
  const wizard = createPartySetupWizardForTest();
  const isCurrent = vi.fn(() => true);
  const session = { wallet, isCurrent };
  connection.disconnect.mockImplementation(() => {
    isCurrent.mockReturnValue(false);
    connection.setSnapshot({ snapSession: null });
  });
  wizard.chooseIntent.mockImplementation(() => {
    wizard.setSnapshot({ phase: 'wallet' });
  });
  wizard.connect.mockImplementation(() => {
    isCurrent.mockReturnValue(true);
    connection.setSnapshot({ snapSession: session });
    wizard.setSnapshot({ phase: 'snap', snapSession: session, error: null });
    return Promise.resolve();
  });
  vi.mocked(createPartySetupWizard).mockReturnValue(wizard);
  const page = renderTrader(client, connection);
  return {
    client,
    prepared,
    loadOwnOnboarding,
    report,
    prepare,
    signTopology,
    signature,
    changeWallet: () => {
      connection.disconnect();
      wizard.setSnapshot({
        phase: 'wallet',
        snapSession: null,
        error: 'The wallet account or network changed. Connect again.',
      });
    },
    page,
  };
}

it('offers the wallet picker after a party choice and keeps the approval visible', async () => {
  const client = clientForTest();
  vi.spyOn(client.onboarding, 'loadOwnOnboarding').mockResolvedValue(approved);
  const wizard = createPartySetupWizardForTest();
  vi.mocked(createPartySetupWizard).mockReturnValue(wizard);
  renderTrader(client, undefined, true);
  await screen.findByRole('button', { name: 'Create a new party' });
  const findOption = (name: string) => screen.queryByRole<HTMLButtonElement>('button', { name });
  const cip103 = 'Connect Canton wallet (CIP-0103)';
  const snap = 'Connect MetaMask + Canton Snap';
  expect(findOption(cip103)).toBeNull();
  expect(findOption(snap)).toBeNull();
  await clickButton('Use an existing party');
  expect(wizard.chooseIntent).toHaveBeenLastCalledWith('existing');
  const existingOptions = [{ ...snapOption, disabledReason: 'Choose a CIP-0103 wallet' }, cip103Option];
  act(() => {
    wizard.setSnapshot({ phase: 'wallet', options: existingOptions });
  });
  expect(findOption(snap)?.disabled).toBe(true);
  expect(findOption(cip103)?.disabled).toBe(false);
  expect(wizard.connect).not.toHaveBeenCalled();
  findOption(cip103)?.focus();
  await clickButton(cip103);
  expect(wizard.connect).toHaveBeenCalledExactlyOnceWith('cip103');
  act(() => {
    wizard.setSnapshot({ busy: true });
  });
  expect(document.activeElement).toBe(findOption(cip103));
  expect(findOption(cip103)?.getAttribute('aria-disabled')).toBe('true');
  expect(screen.getByText('Continue in your wallet to connect.')).toBeDefined();
  act(() => {
    wizard.setSnapshot({ busy: false, error: 'Allow popups to choose a Canton wallet.' });
  });
  await screen.findByText('Allow popups to choose a Canton wallet.');
  await clickButton('Back');
  expect(wizard.goBack).toHaveBeenCalledOnce();
  act(() => {
    wizard.setSnapshot({ phase: 'intent', error: null });
  });
  await clickButton('Use a party hosted on another node');
  expect(wizard.chooseIntent).toHaveBeenLastCalledWith('existing');
  act(() => {
    wizard.setSnapshot({ phase: 'wallet', options: existingOptions });
  });
  expect(findOption(snap)?.disabled).toBe(true);
  expect(findOption(cip103)?.disabled).toBe(false);
  expect(wizard.connect).toHaveBeenCalledOnce();
  await clickButton('Back');
  expect(wizard.goBack).toHaveBeenCalledTimes(2);
  act(() => {
    wizard.setSnapshot({ phase: 'intent' });
  });
  await clickButton('Create a new party');
  expect(wizard.chooseIntent).toHaveBeenLastCalledWith('create');
  act(() => {
    wizard.setSnapshot({ phase: 'wallet', options: [snapOption, cip103Option] });
  });
  expect(findOption(snap)?.disabled).toBe(false);
  expect(findOption(cip103)?.disabled).toBe(false);
  expect(screen.getByText('2 pools approved.')).toBeDefined();
});

const partyId = 'trader::1220' + 'b'.repeat(64);
const preparationId = '9fb84d79-c08a-4b2f-9cc6-9d8d17929dc6';
const awaitingProof: Onboarding = {
  ...approved,
  pendingPartyChallenge: {
    preparationId,
    partyId,
    operator: 'venue::operator',
    synchronizerId: 'sync::namespace',
    templateId: 'package:Canton.Internal.Ping:Ping',
    challenge: 'Link this party to its approved account',
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  },
};
const verified: Onboarding = { ...approved, status: 'LEDGER_PENDING', verifiedPartyId: partyId };

it('keeps focus on Check confirmation and lets the trader authorize again during a proof check', async () => {
  const client = clientForTest();
  vi.spyOn(client.onboarding, 'loadOwnOnboarding').mockResolvedValue(awaitingProof);
  const wizard = createPartySetupWizardForTest({ phase: 'party', partyId, submitted: true, canLink: true });
  vi.mocked(createPartySetupWizard).mockReturnValue(wizard);
  renderTrader(client);
  const check = await screen.findByRole<HTMLButtonElement>('button', { name: 'Check confirmation' });
  const field = screen.getByLabelText<HTMLInputElement>('Party ID');
  expect(field.value).toBe(partyId);
  expect(field.disabled).toBe(true);
  expect(field.getAttribute('aria-invalid')).toBe('false');
  expect(field.hasAttribute('aria-describedby')).toBe(false);
  check.focus();
  fireEvent.click(check);
  expect(wizard.link).toHaveBeenCalledOnce();
  act(() => {
    wizard.setSnapshot({ checkingProof: true, canLink: false });
  });
  expect(check.getAttribute('aria-disabled')).toBe('true');
  expect(check.getAttribute('aria-busy')).toBe('true');
  expect(check.matches(':disabled')).toBe(false);
  expect(document.activeElement).toBe(check);
  fireEvent.click(check);
  expect(wizard.link).toHaveBeenCalledOnce();
  const authorize = screen.getByRole('button', { name: 'Authorize again', description: /Waiting for Canton/ });
  expect(authorize.matches(':disabled')).toBe(false);
  fireEvent.click(authorize);
  expect(wizard.authorizeAgain).toHaveBeenCalledOnce();
  act(() => {
    wizard.setSnapshot({ phase: 'wallet', checkingProof: false });
  });
  await screen.findByRole('heading', { name: 'Choose a wallet' });
  expect(screen.getByText(partyId)).toBeDefined();
});

it('lets the trader choose another party during a proof check and focuses the wallet choice', async () => {
  const client = clientForTest();
  vi.spyOn(client.onboarding, 'loadOwnOnboarding').mockResolvedValue(awaitingProof);
  const wizard = createPartySetupWizardForTest({ phase: 'party', partyId, submitted: true, checkingProof: true });
  vi.mocked(createPartySetupWizard).mockReturnValue(wizard);
  renderTrader(client);
  const change = await screen.findByRole('button', { name: 'Choose another party' });
  expect(change.matches(':disabled')).toBe(false);
  fireEvent.click(change);
  expect(wizard.changeParty).toHaveBeenCalledOnce();
  act(() => {
    wizard.setSnapshot({ discarding: true });
  });
  expect(change.matches(':disabled')).toBe(true);
  expect(screen.getByRole('button', { name: 'Back' }).matches(':disabled')).toBe(true);
  act(() => {
    wizard.setSnapshot({
      phase: 'wallet',
      partyId: '',
      submitted: false,
      checkingProof: false,
      discarding: false,
      options: [{ ...snapOption, disabledReason: 'Choose a CIP-0103 wallet' }, cip103Option],
    });
  });
  await screen.findByRole('heading', { name: 'Choose a wallet' });
  expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Connect Canton wallet (CIP-0103)' }));
  expect(screen.queryByText(partyId)).toBeNull();
  expect(screen.getByText('2 pools approved.')).toBeDefined();
});

it('keeps a verified party on screen and retries a failed application read', async () => {
  const client = clientForTest();
  const refresh = Promise.withResolvers<Onboarding>();
  vi.spyOn(client.onboarding, 'loadOwnOnboarding')
    .mockResolvedValueOnce(awaitingProof)
    .mockReturnValueOnce(refresh.promise)
    .mockResolvedValue({ ...verified, status: 'COMPLETED' });
  const wizard = createPartySetupWizardForTest({ phase: 'party', partyId, submitted: true });
  vi.mocked(createPartySetupWizard).mockReturnValue(wizard);
  renderTrader(client);
  await screen.findByRole('heading', { name: 'Link your party' });
  const config = vi.mocked(createPartySetupWizard).mock.calls[0]?.[0];
  expect(config?.onboarding).toEqual(awaitingProof);
  act(() => {
    wizard.setSnapshot({ phase: 'verified', submitted: false });
    config?.onChanged();
  });
  await screen.findByRole('heading', { name: 'Party verified' });
  expect(screen.getByText(partyId)).toBeDefined();
  const setup = within(screen.getByRole('region', { name: 'Party setup' }));
  expect(setup.queryAllByRole('button')).toHaveLength(0);
  await act(() => {
    refresh.reject(new Error('Could not refresh application'));
    return refresh.promise.catch(() => undefined);
  });
  await screen.findByText('Could not refresh application');
  expect(screen.getByRole('heading', { name: 'Party verified' })).toBeDefined();
  await clickButton('Try again');
  await screen.findByRole('heading', { name: 'Trader home' });
  expect(wizard.link).not.toHaveBeenCalled();
});

it('describes an unavailable Snap option and still offers the Canton picker', async () => {
  const client = clientForTest();
  vi.spyOn(client.onboarding, 'loadOwnOnboarding').mockResolvedValue({
    ...approved,
    status: 'PARTY_CONFLICT',
    party: createParty('CONFLICT'),
  });
  const wizard = createPartySetupWizardForTest({
    phase: 'wallet',
    options: [
      { ...snapOption, disabledReason: 'This registration conflicts with another party. Choose a CIP-0103 wallet.' },
      cip103Option,
    ],
  });
  vi.mocked(createPartySetupWizard).mockReturnValue(wizard);
  renderTrader(client);
  const snap = await screen.findByRole<HTMLButtonElement>('button', {
    name: 'Connect MetaMask + Canton Snap',
    description: /registration conflicts.*Choose a CIP-0103 wallet/,
  });
  expect(snap.disabled).toBe(true);
  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Connect Canton wallet (CIP-0103)' }).disabled).toBe(
    false,
  );
});

it('registers the approved party and resumes confirmation without another wallet signature', async () => {
  const { client, prepared, loadOwnOnboarding, report, prepare, signTopology, page } = setupRegistration();
  const registered = { ...prepared.party, status: 'CONFIRMED' } as const;
  const confirmed = { ...prepared, verifiedPartyId: registered.partyId, party: registered };
  const submitParty = vi
    .spyOn(client.onboarding, 'submitParty')
    .mockImplementationOnce(() =>
      report({ ...prepared, party: { ...prepared.party, status: 'UNRESOLVED' }, status: 'PARTY_UNRESOLVED' }),
    )
    .mockImplementationOnce(() => report({ ...confirmed, status: 'LEDGER_UNRESOLVED' }));
  const retryIssuance = vi
    .spyOn(client.onboarding, 'retryIssuance')
    .mockImplementation(() => report({ ...confirmed, status: 'COMPLETED' }));
  await screen.findByRole('heading', { name: 'Create or link a party' });
  expect(screen.getByText('2 pools approved.')).toBeDefined();
  expect(screen.getByText('Choose a party: current')).toBeDefined();
  expect(screen.queryByText(/p1|p2/)).toBeNull();
  await clickButton('Create a new party');
  await clickButton('Connect MetaMask + Canton Snap');
  await clickButton('Prepare party');
  await screen.findByText(hashHex);
  expect(prepare).toHaveBeenCalledWith(approved.id, { publicKey: signer.publicKey });
  await clickButton(signButton);
  await screen.findByRole('button', { name: 'Retry signed registration' });
  expect(submitParty).toHaveBeenCalledWith(approved.id, { preparationId: 'prep', signature: 'signature' });
  expect(signTopology).toHaveBeenCalledWith(
    expect.objectContaining({
      partyHint: 'dex_patagonia',
      partyId: prepared.party.partyId,
      participantId: 'venue-node',
      multiHash: hashBase64,
      topologyTransactions: prepared.party.topologyTransactions,
    }),
    signer,
    0,
  );
  expect(screen.queryByRole('button', { name: signButton })).toBeNull();
  await clickButton('Disconnect MetaMask');
  expect(screen.queryByRole('button', { name: 'Disconnect MetaMask' })).toBeNull();
  await clickButton('Retry signed registration');
  await screen.findByText('Canton has not confirmed your pool access yet.');
  expect(submitParty).toHaveBeenLastCalledWith(approved.id, { preparationId: 'prep' });
  page.unmount();
  renderTrader(client);
  await screen.findByText('Canton has not confirmed your pool access yet.');
  loadOwnOnboarding.mockClear();
  await clickButton('Check for updates');
  await waitFor(() => {
    expect(loadOwnOnboarding).toHaveBeenCalledOnce();
  });
  expect(submitParty).toHaveBeenCalledTimes(2);
  expect(retryIssuance).not.toHaveBeenCalled();
  await clickButton('Retry pool access');
  await screen.findByRole('heading', { name: 'Trader home' });
  expect(screen.queryByRole('button', { name: 'Connect MetaMask + Canton Snap' })).toBeNull();
  expect(submitParty).toHaveBeenCalledTimes(2);
  expect(retryIssuance).toHaveBeenCalledExactlyOnceWith(approved.id);
  expect(signTopology).toHaveBeenCalledOnce();
});

it('refuses a malformed hash and discards signatures for a changed wallet key or superseded registration', async () => {
  const { client, loadOwnOnboarding, prepared, signTopology, signature, changeWallet } = setupRegistration();
  const submitParty = vi.spyOn(client.onboarding, 'submitParty').mockResolvedValue(prepared);
  await clickButton('Create a new party');
  await clickButton('Connect MetaMask + Canton Snap');
  await clickButton('Prepare party');
  await screen.findByText(hashHex);
  loadOwnOnboarding.mockResolvedValueOnce({ ...prepared, party: { ...prepared.party, multiHash: 'malformed' } });
  await clickButton('Check for updates');
  await screen.findByText('The venue returned an invalid registration hash.');
  await clickButton(signButton);
  expect(signTopology).not.toHaveBeenCalled();
  await clickButton('Check for updates');
  await screen.findByText(hashHex);
  signTopology.mockResolvedValueOnce({ ...signature, fingerprint: 'other' });
  await clickButton(signButton);
  await screen.findByText('The signature came from a different wallet key.');
  signTopology.mockImplementationOnce(() => {
    changeWallet();
    return Promise.resolve(signature);
  });
  await clickButton(signButton);
  await screen.findByText('The wallet account or network changed. Connect again.');
  await clickButton('Connect MetaMask + Canton Snap');
  await clickButton('Verify wallet key');
  let finishSignature!: () => void;
  const pendingSignature = new Promise<void>((resolve) => {
    finishSignature = resolve;
  }).then(() => signature);
  signTopology.mockReturnValueOnce(pendingSignature);
  await clickButton(signButton);
  loadOwnOnboarding.mockResolvedValue({
    ...prepared,
    party: { ...prepared.party, preparationId: 'replacement', synchronizerId: 'updated-network' },
  });
  await clickButton('Check for updates');
  await screen.findByText('updated-network');
  await act(async () => {
    finishSignature();
    await pendingSignature;
  });
  expect(screen.getByText('The registration changed or expired. Review it and try again.')).toBeDefined();
  expect(submitParty).not.toHaveBeenCalled();
  await clickButton(signButton);
  await waitFor(() => {
    expect(submitParty).toHaveBeenCalledWith(approved.id, { preparationId: 'replacement', signature: 'signature' });
  });
});
