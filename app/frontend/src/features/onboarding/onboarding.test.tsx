import { createDexClient, type Onboarding } from '@canton-dex/client';
import { createWalletConnection, type CantonWallet, type WalletConnection } from '@canton-dex/client/wallets';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { OperatorOnboarding } from './OperatorOnboarding';
import { TraderOnboarding } from './TraderOnboarding';
import { WalletConnectionProvider } from '../../app/walletConnection';

const pending: Onboarding = {
  id: 'application-1',
  accountId: 'trader-1',
  application: { legalName: 'Patagonia Markets', countryCode: 'AR', documents: [], documentReferences: ['identity.pdf'] },
  kycResult: 'PASS',
  status: 'AWAITING_REVIEW_AND_PARTY',
  partyMode: 'external',
  createdAt: '2026-11-24T12:00:00Z',
  review: null,
  party: null,
  ledgerSteps: [],
  suggestedPartyHint: 'dex_patagonia_markets',
};
const approved: Onboarding = {
  ...pending, status: 'AWAITING_PARTY',
  review: {
    decision: 'APPROVED', approvedPoolIds: ['p1', 'p2'], partyHint: 'dex_patagonia',
    reviewedAt: pending.createdAt, reviewedBy: 'operator',
  },
};

function clientForTest() {
  return createDexClient({ baseUrl: '/api', getAccessToken: () => 'token' });
}

function renderTrader(client: ReturnType<typeof clientForTest>, connection?: WalletConnection) {
  return render(
    <WalletConnectionProvider identity="trader" connection={connection}>
      <TraderOnboarding client={client} />
    </WalletConnectionProvider>,
  );
}

it('sends selected document metadata and resumes the saved application on a new visit', async () => {
  const client = clientForTest();
  vi.spyOn(client.onboarding, 'mine').mockResolvedValueOnce(null).mockResolvedValue(pending);
  const submit = vi.spyOn(client.onboarding, 'submitApplication').mockResolvedValue(pending);
  const page = renderTrader(client);
  const submitButton = await screen.findByRole('button', { name: 'Submit application' });
  expect(screen.queryByRole('button', { name: 'Connect MetaMask' })).toBeNull();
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
    legalName: 'Patagonia Markets', countryCode: 'AR',
    documents: [{
      category: 'IDENTITY', fileName: 'passport.pdf',
      mediaType: 'application/pdf', sizeBytes: 182_311, simulated: true,
    }],
  });
  expect(submit.mock.calls[0]?.[0].documents?.[0]?.id).toMatch(/^[0-9a-f-]{36}$/);
  page.unmount();
  renderTrader(client);
  await screen.findByText('Patagonia Markets');
  expect(screen.queryByRole('button', { name: 'Connect MetaMask' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Submit application' })).toBeNull();
});

it('sends the eligible pools selected by the operator and validates the suggested party name', async () => {
  const client = clientForTest();
  vi.spyOn(client.admin, 'listOnboardings').mockResolvedValueOnce([pending]).mockResolvedValue([approved]);
  vi.spyOn(client.pools, 'list').mockResolvedValue([{ poolId: 'p1', name: 'USD / EUR' }, { poolId: 'p2', name: 'USD / GBP' }]);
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
      decision: 'APPROVED', approvedPoolIds: ['p1', 'p2'], partyHint: 'dex_patagonia',
    });
  });
  await screen.findByText('2 pools approved.');
  expect(screen.queryByText(/p1|p2/)).toBeNull();
});

it('rejects from an empty venue and shows the decision to the trader without ledger access', async () => {
  const client = clientForTest();
  const rejected: Onboarding = {
    ...pending, status: 'REJECTED',
    review: { decision: 'REJECTED', approvedPoolIds: [], reviewedAt: pending.createdAt, reviewedBy: 'operator', partyHint: null },
  };
  vi.spyOn(client.admin, 'listOnboardings').mockResolvedValue([pending]);
  vi.spyOn(client.pools, 'list').mockResolvedValue([]);
  vi.spyOn(client.onboarding, 'mine').mockResolvedValue(rejected);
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
      decision: 'REJECTED', approvedPoolIds: [], partyHint: null,
    });
  });
  page.unmount();
  renderTrader(client);
  await screen.findByText('Application rejected by the venue.');
  expect(screen.queryByRole('button', { name: 'Connect MetaMask' })).toBeNull();
  expect(screen.getByText('Application rejected: stopped')).toBeDefined();
  expect(screen.queryByRole('button', { name: 'Get ledger version' })).toBeNull();
});

const signer = { publicKey: 'public-key', fingerprint: 'wallet-fingerprint' };
const hashHex = '1220' + 'ab'.repeat(32);
const hashBase64 = btoa(String.fromCharCode(0x12, 0x20) + '\xab'.repeat(32));
const signButton = 'Sign and register with MetaMask';

function setupRegistration() {
  const client = clientForTest();
  const mine = vi.spyOn(client.onboarding, 'mine').mockResolvedValue(approved);
  function report(next: Onboarding) {
    mine.mockResolvedValue(next);
    return Promise.resolve(next);
  }
  const prepared = { ...approved, party: {
    preparationId: 'prep', partyId: `dex_patagonia::${signer.fingerprint}`, publicKey: signer.publicKey, publicKeyFingerprint: signer.fingerprint,
    expiresAt: new Date(Date.now() + 600_000).toISOString(), multiHash: hashBase64, synchronizerId: 'venue-network',
    participantId: 'venue-node', status: 'PREPARED', topologyTransactions: ['topology'], confirmed: false,
  } } satisfies Onboarding;
  const prepare = vi.spyOn(client.onboarding, 'prepareParty').mockImplementation(() => report(prepared));
  let walletChanged = () => {};
  const signature = { signature: 'signature', fingerprint: signer.fingerprint };
  const signTopology = vi.fn<CantonWallet['signTopology']>().mockResolvedValue(signature);
  const connection = createWalletConnection('trader', () => ({
    status: () => Promise.resolve('connected'), connect: () => Promise.resolve(),
    subscribe: (listener) => { walletChanged = listener; return Promise.resolve(() => {}); },
    publicKey: () => Promise.resolve(signer), signTopology,
  }));
  const page = renderTrader(client, connection);
  return { client, prepared, mine, report, prepare, signTopology, signature, changeWallet: () => { walletChanged(); }, page };
}

async function clickButton(name: string) {
  fireEvent.click(await screen.findByRole('button', { name }));
}

it('registers the approved party and resumes confirmation without another wallet signature', async () => {
  const { client, prepared, mine, report, prepare, signTopology, page } = setupRegistration();
  const registered = { ...prepared.party, status: 'CONFIRMED', confirmed: true } as const;
  const confirm = vi.spyOn(client.onboarding, 'confirmParty')
    .mockImplementationOnce(() => report({ ...prepared, party: { ...prepared.party, status: 'UNRESOLVED' }, status: 'PARTY_UNRESOLVED' }))
    .mockImplementationOnce(() => report({ ...prepared, party: registered, status: 'LEDGER_UNRESOLVED' }))
    .mockImplementationOnce(() => report({ ...prepared, party: registered, status: 'COMPLETED' }));
  const version = vi.spyOn(client, 'getLedgerVersion').mockResolvedValue({ version: '3.7.1' });
  await screen.findByText('Connect MetaMask to register your party.');
  expect(screen.getByText('2 pools approved.')).toBeDefined();
  expect(screen.getByText('Register party: current')).toBeDefined();
  expect(screen.queryByText(/p1|p2/)).toBeNull();
  expect(screen.queryByRole('button', { name: 'Get ledger version' })).toBeNull();
  await clickButton('Connect MetaMask');
  await clickButton('Prepare party');
  await screen.findByText(hashHex);
  expect(prepare).toHaveBeenCalledWith(approved.id, { publicKey: signer.publicKey });
  await clickButton(signButton);
  await screen.findByRole('button', { name: 'Retry signed registration' });
  expect(confirm).toHaveBeenCalledWith(approved.id, { preparationId: 'prep', signature: 'signature' });
  expect(signTopology).toHaveBeenCalledWith({
    partyHint: 'dex_patagonia', partyId: prepared.party.partyId, participantId: 'venue-node',
    multiHash: hashBase64, topologyTransactions: prepared.party.topologyTransactions,
  }, signer, 0);
  expect(screen.queryByRole('button', { name: signButton })).toBeNull();
  expect(screen.getByRole('button', { name: 'Disconnect MetaMask' })).toBeDefined();
  await clickButton('Retry signed registration');
  await screen.findByText('Canton has not confirmed your pool access yet.');
  expect(confirm).toHaveBeenLastCalledWith(approved.id, { preparationId: 'prep' });
  page.unmount();
  renderTrader(client);
  await screen.findByText('Canton has not confirmed your pool access yet.');
  expect(screen.queryByRole('button', { name: 'Get ledger version' })).toBeNull();
  mine.mockClear();
  await clickButton('Check for updates');
  await waitFor(() => { expect(mine).toHaveBeenCalledOnce(); });
  expect(confirm).toHaveBeenCalledTimes(2);
  await clickButton('Retry pool access');
  await clickButton('Get ledger version');
  expect(screen.queryByRole('button', { name: 'Connect MetaMask' })).toBeNull();
  expect(confirm).toHaveBeenCalledTimes(3);
  expect(confirm).toHaveBeenLastCalledWith(approved.id, { preparationId: 'prep' });
  expect(signTopology).toHaveBeenCalledOnce();
  await screen.findByText('Canton Ledger API 3.7.1');
  expect(version).toHaveBeenCalledOnce();
});

it('discards signatures for a malformed hash, changed wallet key or superseded registration', async () => {
  const { client, mine, prepared, signTopology, signature, changeWallet } = setupRegistration();
  const confirm = vi.spyOn(client.onboarding, 'confirmParty').mockResolvedValue(prepared);
  await clickButton('Connect MetaMask');
  await clickButton('Prepare party');
  await screen.findByText(hashHex);
  mine.mockResolvedValueOnce({ ...prepared, party: { ...prepared.party, multiHash: 'malformed' } });
  await clickButton('Check for updates');
  await screen.findByText('The venue returned an invalid registration hash.');
  await clickButton(signButton);
  mine.mockResolvedValueOnce({ ...prepared, party: { ...prepared.party, participantId: null } });
  await clickButton('Check for updates');
  await screen.findByText('The venue returned incomplete registration details.');
  await clickButton(signButton);
  expect(signTopology).not.toHaveBeenCalled();
  await clickButton('Check for updates');
  await screen.findByText(hashHex);
  signTopology.mockResolvedValueOnce({ ...signature, fingerprint: 'other' });
  await clickButton(signButton);
  await screen.findByText('The signature came from a different wallet key.');
  signTopology.mockImplementationOnce(() => { changeWallet(); return Promise.resolve(signature); });
  await clickButton(signButton);
  await screen.findByText('The wallet account or network changed. Connect again.');
  await clickButton('Connect MetaMask');
  await clickButton('Verify wallet key');
  let finishSignature!: () => void;
  const pendingSignature = new Promise<void>((resolve) => { finishSignature = resolve; }).then(() => signature);
  signTopology.mockReturnValueOnce(pendingSignature);
  await clickButton(signButton);
  mine.mockResolvedValue({ ...prepared, party: { ...prepared.party, preparationId: 'replacement', synchronizerId: 'updated-network' } });
  await clickButton('Check for updates');
  await screen.findByText('updated-network');
  await act(async () => { finishSignature(); await pendingSignature; });
  expect(screen.getByText('The registration changed or expired. Review it and try again.')).toBeDefined();
  expect(confirm).not.toHaveBeenCalled();
  await clickButton(signButton);
  await waitFor(() => { expect(confirm).toHaveBeenCalledWith(approved.id, { preparationId: 'replacement', signature: 'signature' }); });
});
