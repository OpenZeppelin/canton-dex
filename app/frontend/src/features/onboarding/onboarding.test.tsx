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
  expect(screen.getByText('Application rejected: stopped')).toBeDefined();
  expect(screen.queryByRole('button', { name: 'Get ledger version' })).toBeNull();
});

it('registers the matching wallet key and opens trader home after ledger confirmation', async () => {
  const client = clientForTest();
  let record = approved;
  const mine = vi.spyOn(client.onboarding, 'mine').mockImplementation(() => Promise.resolve(record));
  const signer = { publicKey: 'public-key', fingerprint: 'wallet-fingerprint' };
  const hashBytes = String.fromCharCode(0x12, 0x20) + '\xab'.repeat(32);
  let walletChanged = () => {};
  const signTopology = vi.fn().mockResolvedValueOnce({ signature: 'wrong', fingerprint: 'other' })
    .mockImplementationOnce(() => { walletChanged(); return Promise.resolve({ signature: 'stale', fingerprint: signer.fingerprint }); })
    .mockResolvedValue({ signature: 'signature', fingerprint: signer.fingerprint });
  const snap: CantonWallet = {
    status: () => Promise.resolve('connected'), connect: () => Promise.resolve(),
    subscribe: (listener) => { walletChanged = listener; return Promise.resolve(() => {}); },
    publicKey: () => Promise.resolve(signer), signTopology,
  };
  const connection = createWalletConnection('trader', () => snap);
  const prepare = vi.spyOn(client.onboarding, 'prepareParty').mockImplementation(() => {
    record = { ...approved, party: {
      preparationId: 'prep', partyId: 'trader::namespace', publicKey: signer.publicKey, publicKeyFingerprint: signer.fingerprint,
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
      multiHash: btoa(hashBytes), synchronizerId: 'venue-network', participantId: 'venue-node', status: 'PREPARED',
      topologyTransactions: ['topology'], confirmed: false,
    } };
    return Promise.resolve(record);
  });
  const confirm = vi.spyOn(client.onboarding, 'confirmParty').mockImplementation((_id, submission) => {
    if (!record.party) throw new Error('Expected the signed party.');
    if (submission.signature) record = { ...record, party: { ...record.party, status: 'UNRESOLVED' }, status: 'PARTY_UNRESOLVED' };
    else if (!record.party.confirmed) record = { ...record, party: { ...record.party, status: 'CONFIRMED', confirmed: true }, status: 'LEDGER_UNRESOLVED' };
    else record = { ...record, status: 'COMPLETED' };
    return Promise.resolve(record);
  });
  const version = vi.spyOn(client, 'getLedgerVersion').mockResolvedValue({ version: '3.7.1' });
  const page = renderTrader(client, connection);
  await screen.findByText('Application approved.');
  await screen.findByText('2 pools approved.');
  expect(screen.getByText('Register party: current')).toBeDefined();
  expect(screen.queryByText(/p1|p2/)).toBeNull();
  expect(screen.queryByRole('button', { name: 'Get ledger version' })).toBeNull();
  async function connect() {
    fireEvent.click(await screen.findByRole('button', { name: 'Connect MetaMask' }));
  }
  await connect();
  fireEvent.click(await screen.findByRole('button', { name: 'Prepare party' }));
  await screen.findByText('venue-network');
  expect(screen.getByText('1220' + 'ab'.repeat(32))).toBeDefined();
  expect(prepare).toHaveBeenCalledWith(approved.id, { publicKey: signer.publicKey });
  const sign = screen.getByRole('button', { name: 'Sign and register with MetaMask' });
  if (!record.party) throw new Error('Expected the prepared party.');
  mine.mockResolvedValueOnce({ ...record, party: { ...record.party, multiHash: 'malformed' } });
  fireEvent.click(screen.getByRole('button', { name: 'Check for updates' }));
  await screen.findByText('The venue returned an invalid registration hash.');
  fireEvent.click(sign);
  expect(signTopology).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Check for updates' }));
  await screen.findByText('1220' + 'ab'.repeat(32));
  fireEvent.click(sign);
  await screen.findByText('The signature came from a different wallet key.');
  expect(confirm).not.toHaveBeenCalled();
  fireEvent.click(sign);
  await screen.findByText('The wallet account or network changed. Connect again.');
  expect(confirm).not.toHaveBeenCalled();
  await connect();
  fireEvent.click(await screen.findByRole('button', { name: 'Verify wallet key' }));
  let finishSignature!: () => void;
  const pendingSignature = new Promise<void>((resolve) => { finishSignature = resolve; })
    .then(() => ({ signature: 'obsolete', fingerprint: signer.fingerprint }));
  signTopology.mockReturnValueOnce(pendingSignature);
  fireEvent.click(await screen.findByRole('button', { name: 'Sign and register with MetaMask' }));
  record = { ...record, party: { ...record.party, preparationId: 'replacement', synchronizerId: 'updated-network' } };
  fireEvent.click(screen.getByRole('button', { name: 'Check for updates' }));
  await screen.findByText('updated-network');
  await act(async () => { finishSignature(); await pendingSignature; });
  expect(screen.getByText('The registration changed or expired. Review it and try again.')).toBeDefined();
  expect(confirm).not.toHaveBeenCalled();
  fireEvent.click(await screen.findByRole('button', { name: 'Sign and register with MetaMask' }));
  expect(signTopology).toHaveBeenCalledWith(btoa(hashBytes), 0);
  const retry = await screen.findByRole('button', { name: 'Retry signed registration' });
  expect(confirm).toHaveBeenCalledWith(approved.id, { preparationId: 'replacement', signature: 'signature' });
  expect(screen.queryByRole('button', { name: 'Sign and register with MetaMask' })).toBeNull();
  fireEvent.click(retry);
  await screen.findByText('Canton has not confirmed your pool access yet.');
  expect(confirm).toHaveBeenLastCalledWith(approved.id, { preparationId: 'replacement' });
  page.unmount();
  renderTrader(client);
  await screen.findByText('Canton has not confirmed your pool access yet.');
  expect(screen.queryByRole('button', { name: 'Get ledger version' })).toBeNull();
  mine.mockClear();
  fireEvent.click(screen.getByRole('button', { name: 'Check for updates' }));
  await waitFor(() => { expect(mine).toHaveBeenCalledOnce(); });
  expect(confirm).toHaveBeenCalledTimes(2);
  const signCount = signTopology.mock.calls.length;
  fireEvent.click(screen.getByRole('button', { name: 'Retry pool access' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Get ledger version' }));
  expect(confirm).toHaveBeenCalledTimes(3);
  expect(confirm).toHaveBeenLastCalledWith(approved.id, { preparationId: 'replacement' });
  expect(signTopology).toHaveBeenCalledTimes(signCount);
  await screen.findByText('Canton Ledger API 3.7.1');
  expect(version).toHaveBeenCalledOnce();
});
