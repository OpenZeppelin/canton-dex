import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DexClientError } from '../client.js';
import { clientWith, fakeSnapWallet, fakeCip103Wallet } from '../test-support.js';
import { isPreparationExpired, type Onboarding, type PartyChallenge } from '@canton-dex/shared';
import { createPartyWizard } from './party-wizard.js';
import { gatewayWallet } from './gateway.js';
import { extensionWallet } from './extensions.js';
import { pickCip103Wallet } from './picker.js';
import { createWalletConnection, type WalletConnection } from './connection.js';
import type { PartyAccount } from './party-wallet.js';

vi.mock('./gateway.js', () => ({ gatewayWallet: vi.fn() }));
vi.mock('./extensions.js', () => ({ extensionWallet: vi.fn() }));
vi.mock('./picker.js', async (original) => ({
  ...(await original<typeof import('./picker.js')>()),
  pickCip103Wallet: vi.fn(),
}));
const partyA = ' Sam:Ops::namespace';
const partyB = ' Sam:Ops::namespace ';
const primaryRequired = 'Set this party as primary in your wallet before linking it.';
const onlyPartyB = [{ partyId: partyB, primary: true }];
const gateway = 'https://gateway.example/api/v0/dapp';
const closePickerWindow = vi.fn();
const pickerWindow = { close: closePickerWindow } as unknown as Window;
const gatewayChoice = (url: string) => ({ kind: 'gateway' as const, url, pickerWindow });
const openWizards = new Set<ReturnType<typeof createPartyWizard>>();
const preparationIdFor = (partyId: string, version = 1) =>
  `00000000-0000-4000-800${partyId === partyA ? '1' : '2'}-${String(version).padStart(12, '0')}`;
const challenge: PartyChallenge = {
  preparationId: preparationIdFor(partyB),
  templateId: 'a'.repeat(64) + ':Canton.Internal.Ping:Ping',
  partyId: partyB,
  operator: 'venue::operator',
  challenge: 'Link sam for trader A (nonce)',
  synchronizerId: 'sync',
  expiresAt: '2099-01-01T00:00:00Z',
};
const challengeFor = (partyId: string) => ({ ...challenge, partyId, preparationId: preparationIdFor(partyId) });

function storage() {
  const data = new Map<string, string>();
  return {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => data.set(key, value),
    removeItem: (key: string) => data.delete(key),
  };
}
function newTab() {
  vi.stubGlobal('window', Object.assign(new EventTarget(), { sessionStorage: storage() }));
}
function problem(code: string, message = code) {
  return new DexClientError('http', message, { status: 409, problem: { code } });
}
function delayNext<T>(mock: { mockReturnValueOnce: (response: Promise<T>) => unknown }) {
  const reply = Promise.withResolvers<T>();
  mock.mockReturnValueOnce(reply.promise);
  return reply;
}
function waitForCalls(mock: ReturnType<typeof vi.fn>, count = 1) {
  return vi.waitFor(() => {
    expect(mock).toHaveBeenCalledTimes(count);
  });
}

function setup(initialAccounts: PartyAccount[] = [{ partyId: partyA, primary: true }, { partyId: partyB }]) {
  const { client } = clientWith(null);
  const ensureWalletUser = vi
    .spyOn(client.onboarding, 'ensureWalletUser')
    .mockResolvedValue({ userId: 'trader-oidc-sub' });
  const request: Onboarding = {
    id: 'request',
    accountId: 'trader',
    status: 'AWAITING_PARTY',
    createdAt: '2026-11-26',
    application: { legalName: 'Sam', countryCode: 'AR', documents: [] },
    review: {
      decision: 'APPROVED',
      approvedPoolIds: ['pool'],
      partyHint: null,
      reviewedBy: 'operator',
      reviewedAt: '2026-11-26',
    },
    party: null,
    ledgerSteps: [],
    suggestedPartyHint: 'sam',
    pendingPartyChallenge: null,
    verifiedPartyId: null,
  };
  const versions = new Map<string, number>();
  let confirmed: PartyChallenge | null = null;
  const challengeParty = vi.spyOn(client.onboarding, 'challengeParty').mockImplementation((_id, { partyId }) => {
    const previous = request.pendingPartyChallenge;
    if (previous?.partyId === partyId && !isPreparationExpired(previous.expiresAt)) return Promise.resolve(previous);
    const version = (versions.get(partyId) ?? 0) + 1;
    versions.set(partyId, version);
    const current = { ...challengeFor(partyId), preparationId: preparationIdFor(partyId, version) };
    Object.assign(request, { status: 'AWAITING_PARTY', pendingPartyChallenge: current, verifiedPartyId: null });
    return Promise.resolve(current);
  });
  const confirmPartyChallenge = vi
    .spyOn(client.onboarding, 'confirmPartyChallenge')
    .mockImplementation((_id, { preparationId }) => {
      const current = request.pendingPartyChallenge ?? confirmed;
      if (current?.preparationId !== preparationId) return Promise.reject(problem('PARTY_CHALLENGE_REPLACED'));
      confirmed = current;
      request.pendingPartyChallenge = null;
      request.verifiedPartyId = current.partyId;
      return Promise.resolve(request);
    });
  const discardPartyChallenge = vi
    .spyOn(client.onboarding, 'discardPartyChallenge')
    .mockImplementation((_id, { preparationId }) => {
      if (request.pendingPartyChallenge?.preparationId === preparationId) request.pendingPartyChallenge = null;
      return Promise.resolve(request);
    });
  const getOnboarding = vi.spyOn(client.onboarding, 'get').mockImplementation(() => Promise.resolve(request));
  const onChanged = vi.fn();
  const accounts = vi.fn<() => Promise<PartyAccount[]>>().mockResolvedValue(initialAccounts);
  const provider = fakeCip103Wallet({ accounts, reserve: vi.fn(), release: vi.fn(), create: vi.fn() });
  const handlers = provider.notify;
  vi.mocked(gatewayWallet).mockReturnValue(provider);
  vi.mocked(pickCip103Wallet).mockImplementation((url) => Promise.resolve(gatewayChoice(url)));
  function wizard(identity = 'trader', requestId = 'request', snapConnection?: WalletConnection) {
    const flow = createPartyWizard({
      request:
        identity === request.accountId && requestId === request.id
          ? request
          : { ...request, id: requestId, accountId: identity, pendingPartyChallenge: null, verifiedPartyId: null },
      gatewayUrl: gateway,
      onboarding: client.onboarding,
      onChanged,
      snapConnection,
    });
    openWizards.add(flow);
    return {
      ...flow,
      dispose() {
        openWizards.delete(flow);
        flow.dispose();
      },
    };
  }
  async function existing(partyId: string) {
    const flow = wizard();
    await chooseExistingParty(flow, partyId);
    return flow;
  }
  async function unconfirmedPing(partyId: string, error: string) {
    const flow = await existing(partyId);
    provider.approvePing.mockRejectedValueOnce(new Error(error));
    await flow.link();
    return flow;
  }
  return {
    wizard,
    existing,
    unconfirmedPing,
    ensureWalletUser,
    request,
    accounts,
    provider,
    handlers,
    challengeParty,
    confirmPartyChallenge,
    discardPartyChallenge,
    getOnboarding,
    onChanged,
  };
}

async function chooseExistingParty(flow: ReturnType<typeof createPartyWizard>, partyId: string) {
  flow.chooseIntent('existing');
  await flow.connect('cip103');
  flow.selectParty(partyId);
}

async function expectLinkBlocked(
  flow: ReturnType<typeof createPartyWizard>,
  challengeParty: ReturnType<typeof vi.fn>,
  reason: string,
) {
  expect(flow.getSnapshot()).toMatchObject({ canLink: false, partyIdIssue: reason });
  await flow.link();
  expect(flow.getSnapshot().error).toBe(flow.getSnapshot().partyIdIssue);
  expect(challengeParty).not.toHaveBeenCalled();
}

function snapConnection() {
  return createWalletConnection('trader', () => fakeSnapWallet());
}

beforeEach(newTab);
afterEach(() => {
  for (const flow of openWizards) flow.dispose();
  openWizards.clear();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('party onboarding through a CIP-0103 wallet', () => {
  it('prepares the approved trader before opening the configured Gateway and lets the trader retry a failed setup', async () => {
    const { wizard, provider, ensureWalletUser } = setup();
    const flow = wizard();
    flow.chooseIntent('create');
    ensureWalletUser.mockRejectedValueOnce(new Error('Wallet setup is temporarily unavailable.'));
    await flow.connect('cip103');
    expect(flow.getSnapshot()).toMatchObject({ phase: 'wallet', error: 'Wallet setup is temporarily unavailable.' });
    expect(provider.connect).not.toHaveBeenCalled();
    await flow.connect('cip103');
    expect(ensureWalletUser).toHaveBeenCalledTimes(2);
    expect(provider.connect).toHaveBeenCalledExactlyOnceWith({ userId: 'trader-oidc-sub', openForm: true });
    expect(flow.getSnapshot()).toMatchObject({ phase: 'party', partyId: '', accounts: [partyA, partyB] });
  });

  it('cancels a pending user preparation on Back without navigating the picker after it resolves', async () => {
    const { wizard, provider, ensureWalletUser } = setup();
    const prepared = delayNext(ensureWalletUser);
    const flow = wizard();
    flow.chooseIntent('create');
    const connecting = flow.connect('cip103');
    await waitForCalls(ensureWalletUser);
    const signal = ensureWalletUser.mock.calls[0]?.[0]?.signal;
    flow.back();
    expect(signal?.aborted).toBe(true);
    prepared.resolve({ userId: 'trader-oidc-sub' });
    await connecting;
    expect(provider.connect).not.toHaveBeenCalled();
  });

  it('connects only the extension picked by the trader and accepts a different wallet on the next attempt', async () => {
    const { wizard, provider } = setup();
    const flow = wizard();
    flow.chooseIntent('existing');
    vi.mocked(pickCip103Wallet).mockResolvedValueOnce(undefined);
    await flow.connect('cip103');
    expect(flow.getSnapshot()).toMatchObject({ phase: 'wallet', busy: false, error: null });
    expect(provider.connect).not.toHaveBeenCalled();
    vi.mocked(pickCip103Wallet).mockResolvedValueOnce({
      kind: 'extension',
      id: 'second-wallet',
      target: 'second-target',
    });
    vi.mocked(extensionWallet).mockReturnValueOnce(provider);
    await flow.connect('cip103');
    expect(extensionWallet).toHaveBeenCalledExactlyOnceWith('second-target');
    expect(gatewayWallet).not.toHaveBeenCalled();
    expect(flow.getSnapshot()).toMatchObject({ phase: 'party', accounts: [partyA, partyB] });
  });

  it('aborts the picker on Back and closes a late gateway selection without connecting it', async () => {
    const { wizard, provider } = setup();
    const flow = wizard();
    flow.chooseIntent('create');
    const picked = delayNext(vi.mocked(pickCip103Wallet));
    const pending = flow.connect('cip103');
    const signal = vi.mocked(pickCip103Wallet).mock.lastCall?.[1];
    flow.back();
    picked.resolve(gatewayChoice(gateway));
    await pending;
    expect(signal?.aborted).toBe(true);
    expect(closePickerWindow).toHaveBeenCalled();
    expect(provider.connect).not.toHaveBeenCalled();
    expect(flow.getSnapshot().phase).toBe('wallet');
  });

  it('returns directly from the manual creation offer to link an explicitly selected party on the approved request', async () => {
    const { wizard, provider, request, confirmPartyChallenge, ensureWalletUser } = setup();
    const { create, ...manual } = provider;
    vi.mocked(gatewayWallet).mockReturnValue(manual);
    const flow = wizard();
    flow.chooseIntent('create');
    vi.mocked(pickCip103Wallet).mockResolvedValueOnce(gatewayChoice('https://another.example/api/v0/dapp'));
    await flow.connect('cip103');
    expect(flow.getSnapshot()).toMatchObject({ phase: 'wallet', offerManualCreation: true });
    expect(ensureWalletUser).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
    flow.back();
    expect(flow.getSnapshot().phase).toBe('intent');
    flow.chooseIntent('existing');
    await flow.connect('snap');
    expect(flow.getSnapshot()).toMatchObject({ phase: 'wallet', error: null });
    await flow.connect('cip103');
    expect(flow.getSnapshot()).toMatchObject({ phase: 'party', accounts: [partyA, partyB], partyId: '' });
    expect(ensureWalletUser).not.toHaveBeenCalled();
    flow.selectParty(partyA);
    await flow.link();
    expect(confirmPartyChallenge).toHaveBeenCalledExactlyOnceWith(
      request.id,
      { preparationId: preparationIdFor(partyA) },
      expect.anything(),
    );
  });

  it('asks for a new intent after reloading a registration conflict and allows CIP-0103 creation', async () => {
    const { wizard, request, provider } = setup();
    const first = wizard();
    first.chooseIntent('create');
    first.dispose();

    request.status = 'PARTY_CONFLICT';
    const snap = snapConnection();
    const connectSnap = vi.spyOn(snap, 'connectSnap');
    const reloaded = wizard('trader', 'request', snap);
    expect(reloaded.getSnapshot()).toMatchObject({ phase: 'intent', intent: null });
    reloaded.chooseIntent('create');
    expect(reloaded.getSnapshot().options.some((option) => option.id === 'snap' && !option.disabledReason)).toBe(false);
    await reloaded.connect('snap');
    expect(connectSnap).not.toHaveBeenCalled();
    await reloaded.connect('cip103');
    expect(reloaded.getSnapshot().phase).toBe('party');
    expect(provider.connect).toHaveBeenCalledExactlyOnceWith({ userId: 'trader-oidc-sub', openForm: true });
    expect(provider.create).not.toHaveBeenCalled();
  });

  it('leaves Snap when a conflict arrives and lets the trader link an existing CIP-0103 party', async () => {
    const { wizard, request, confirmPartyChallenge } = setup();
    const snap = snapConnection();
    const connectSnap = vi.spyOn(snap, 'connectSnap');
    const flow = wizard('trader', 'request', snap);
    flow.chooseIntent('create');
    await flow.connect('snap');
    expect(flow.getSnapshot().phase).toBe('snap');
    const conflict = { ...request, status: 'PARTY_CONFLICT' as const };
    flow.syncRequest(conflict);
    expect(flow.getSnapshot()).toMatchObject({ phase: 'intent', intent: null });
    expect(snap.getSnapshot().snapSession).toBeNull();
    flow.chooseIntent('create');
    expect(flow.getSnapshot().options.some((option) => option.id === 'snap' && !option.disabledReason)).toBe(false);
    await flow.connect('snap');
    expect(connectSnap).toHaveBeenCalledOnce();
    flow.back();
    flow.chooseIntent('existing');
    flow.syncRequest({ ...conflict });
    expect(flow.getSnapshot()).toMatchObject({ phase: 'wallet', intent: 'existing' });
    await flow.connect('cip103');
    flow.selectParty(partyA);
    await flow.link();
    expect(confirmPartyChallenge).toHaveBeenCalledExactlyOnceWith(
      request.id,
      { preparationId: preparationIdFor(partyA) },
      expect.anything(),
    );
  });

  it('reopens creation only on request after reload, then validates the full Party ID and current primary', async () => {
    const { wizard, provider, accounts, handlers, challengeParty } = setup();
    const first = wizard();
    first.chooseIntent('create');
    await first.connect('cip103');
    await first.startCreation();
    await first.startCreation();
    handlers.changed();
    first.dispose();
    const flow = wizard();
    await flow.connect('cip103');
    expect(flow.getSnapshot()).toMatchObject({
      phase: 'party',
      accounts: [partyA, partyB],
      partyId: '',
      partyIdIssue: null,
      canLink: false,
      canReopenCreation: true,
    });
    expect(provider.connect.mock.calls).toEqual([
      [{ userId: 'trader-oidc-sub', openForm: true }],
      [{ userId: 'trader-oidc-sub', openForm: false }],
    ]);
    expect(provider.create).not.toHaveBeenCalled();
    await flow.reopenCreation();
    expect(provider.create).toHaveBeenCalledOnce();
    flow.selectParty('sam');
    await expectLinkBlocked(flow, challengeParty, 'Enter the full Party ID, including the namespace after ::.');
    flow.selectParty(partyB);
    await expectLinkBlocked(flow, challengeParty, primaryRequired);
    accounts.mockResolvedValue([{ partyId: partyA }, { partyId: partyB, primary: true }]);
    await flow.refreshAccounts();
    expect(flow.getSnapshot()).toMatchObject({ canLink: true, partyIdIssue: null });
    await flow.link();
    expect(provider.approvePing).toHaveBeenCalledWith(
      expect.objectContaining({
        partyId: partyB,
        synchronizerId: 'sync',
      }),
      expect.any(Function),
      undefined,
    );
  });

  it('allows manual IDs on a wallet without a primary requirement, while blocking disabled accounts and double submission', async () => {
    const { existing, provider, challengeParty } = setup([{ partyId: partyB, disabled: true }]);
    provider.requiresPrimary = false;
    const flow = await existing(partyB);
    await expectLinkBlocked(flow, challengeParty, 'Your wallet has disabled this party.');
    flow.selectParty(partyA);
    expect(flow.getSnapshot().canLink).toBe(true);
    const linking = flow.link();
    expect(flow.getSnapshot().canLink).toBe(false);
    await linking;
    expect(provider.approvePing).toHaveBeenCalledOnce();
  });

  it('recovers an uncertain send after reload without another wallet connection', async () => {
    const { wizard, unconfirmedPing, provider, confirmPartyChallenge, request, onChanged, challengeParty } =
      setup(onlyPartyB);
    const stored = vi.spyOn(window.sessionStorage, 'setItem');
    const first = await unconfirmedPing(partyB, 'Wallet closed');
    expect(first.getSnapshot().submitted).toBe(true);
    expect(stored.mock.calls.some(([, value]) => value.includes(challenge.challenge))).toBe(false);
    first.dispose();

    confirmPartyChallenge.mockRejectedValueOnce(problem('PARTY_PROOF_PENDING'));
    const flow = wizard();
    await vi.waitFor(() => {
      expect(confirmPartyChallenge).toHaveBeenCalledExactlyOnceWith(
        'request',
        { preparationId: preparationIdFor(partyB) },
        expect.anything(),
      );
      expect(flow.getSnapshot()).toMatchObject({
        phase: 'party',
        submitted: true,
        partyId: partyB,
        canLink: true,
        partyIdIssue: null,
      });
    });
    await flow.link();
    expect(confirmPartyChallenge).toHaveBeenCalledTimes(2);
    expect(provider.connect).toHaveBeenCalledOnce();
    expect(provider.approvePing).toHaveBeenCalledOnce();
    expect(challengeParty).toHaveBeenCalledOnce();
    expect(onChanged).toHaveBeenCalledOnce();
    expect(request.verifiedPartyId).toBe(partyB);
  });

  it('picks up the server candidate from an idle tab and confirms the delayed Ping without another gesture or wallet', async () => {
    const { wizard, request, confirmPartyChallenge, challengeParty, provider } = setup();
    confirmPartyChallenge.mockRejectedValueOnce(problem('PARTY_PROOF_PENDING'));
    const flow = wizard();
    request.pendingPartyChallenge = challengeFor(partyB);
    vi.useFakeTimers();
    flow.syncRequest({ ...request, accountId: 'other-trader' });
    flow.syncRequest({ ...request, id: 'another-request' });
    expect(flow.getSnapshot().phase).toBe('intent');
    flow.syncRequest(request);
    flow.syncRequest(request);
    await vi.waitFor(() => {
      expect(confirmPartyChallenge).toHaveBeenCalledExactlyOnceWith(
        'request',
        { preparationId: preparationIdFor(partyB) },
        expect.anything(),
      );
      expect(flow.getSnapshot()).toMatchObject({ phase: 'party', partyId: partyB, submitted: true, busy: false });
    });
    expect(request.verifiedPartyId).toBeNull();
    expect(challengeParty).not.toHaveBeenCalled();
    expect(provider.connect).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2500);
    expect(request.verifiedPartyId).toBe(partyB);
    expect(provider.approvePing).not.toHaveBeenCalled();
  });

  it('asks the venue before reauthorizing and skips the wallet if the original Ping arrived', async () => {
    const { unconfirmedPing, provider, challengeParty, confirmPartyChallenge, request } = setup(onlyPartyB);
    const flow = await unconfirmedPing(partyB, 'Connection lost');
    await flow.authorizeAgain();
    expect(confirmPartyChallenge).toHaveBeenCalledExactlyOnceWith(
      'request',
      { preparationId: preparationIdFor(partyB) },
      expect.anything(),
    );
    expect(challengeParty).toHaveBeenCalledOnce();
    expect(provider.approvePing).toHaveBeenCalledOnce();
    expect(request.verifiedPartyId).toBe(partyB);
  });

  it('keeps checking Canton after a slow reauthorization request fails', async () => {
    const { unconfirmedPing, challengeParty, confirmPartyChallenge, provider, request } = setup(onlyPartyB);
    const flow = await unconfirmedPing(partyB, 'Connection lost');
    vi.useFakeTimers();
    confirmPartyChallenge.mockRejectedValueOnce(problem('PARTY_PROOF_PENDING'));
    const approval = delayNext(provider.approvePing);
    const retry = flow.authorizeAgain();
    await waitForCalls(provider.approvePing, 2);
    await vi.advanceTimersByTimeAsync(2500);
    approval.reject(new Error('Gateway unavailable'));
    await retry;
    await vi.advanceTimersByTimeAsync(2500);
    expect(request.verifiedPartyId).toBe(partyB);
    expect(challengeParty).toHaveBeenCalledOnce();
    expect(provider.approvePing).toHaveBeenCalledTimes(2);
  });

  it('ignores a pending confirmation from the wallet session the trader just left', async () => {
    const { unconfirmedPing, confirmPartyChallenge, challengeParty, provider } = setup(onlyPartyB);
    const flow = await unconfirmedPing(partyB, 'Connection lost');
    const proof = delayNext(confirmPartyChallenge);
    const retry = flow.authorizeAgain();
    expect(provider.reserve).toHaveBeenCalledTimes(2);
    expect(provider.release).toHaveBeenCalledOnce();
    await waitForCalls(confirmPartyChallenge);
    flow.back();
    proof.reject(problem('PARTY_PROOF_PENDING'));
    await retry;
    expect(flow.getSnapshot()).toMatchObject({ phase: 'wallet', error: null });
    expect(provider.release).toHaveBeenCalledTimes(2);
    expect(challengeParty).toHaveBeenCalledOnce();
    expect(provider.approvePing).toHaveBeenCalledOnce();
  });

  it('reuses the original Ping command on an explicit reauthorization after an uncertain send', async () => {
    const { unconfirmedPing, provider, confirmPartyChallenge, challengeParty } = setup(onlyPartyB);
    const flow = await unconfirmedPing(partyB, 'Connection lost');
    confirmPartyChallenge.mockRejectedValueOnce(problem('PARTY_PROOF_PENDING'));
    await flow.authorizeAgain();
    expect(provider.approvePing).toHaveBeenCalledTimes(2);
    const [first, retry] = provider.approvePing.mock.calls;
    expect(retry?.[0]).toEqual(first?.[0]);
    expect(first?.[0].preparationId).toBeTruthy();
    expect(first?.[2]).toBeUndefined();
    expect(retry?.[2]).toBe(true);
    expect(challengeParty).toHaveBeenCalledExactlyOnceWith('request', { partyId: partyB });
  });

  it('retains the server candidate when reconnecting from a new tab and waits for a new authorization gesture', async () => {
    const { wizard, request, provider, challengeParty, confirmPartyChallenge } = setup();
    request.pendingPartyChallenge = challengeFor(partyA);
    confirmPartyChallenge.mockRejectedValue(problem('PARTY_PROOF_PENDING'));
    newTab();
    const flow = wizard();
    await vi.waitFor(() => {
      expect(confirmPartyChallenge).toHaveBeenCalledExactlyOnceWith(
        'request',
        { preparationId: preparationIdFor(partyA) },
        expect.anything(),
      );
      expect(flow.getSnapshot()).toMatchObject({ phase: 'party', busy: false, submitted: true, partyId: partyA });
    });
    await flow.authorizeAgain();
    expect(flow.getSnapshot()).toMatchObject({ phase: 'wallet', intent: 'existing' });
    expect(provider.connect).not.toHaveBeenCalled();
    const otherUrl = 'https://another.example/api/v0/dapp';
    vi.mocked(pickCip103Wallet).mockResolvedValueOnce(gatewayChoice(otherUrl));
    await flow.connect('cip103');
    expect(gatewayWallet).toHaveBeenCalledWith(otherUrl, gateway, pickerWindow);
    expect(flow.getSnapshot()).toMatchObject({ phase: 'party', submitted: true, partyId: partyA });
    expect(challengeParty).not.toHaveBeenCalled();
    expect(provider.approvePing).not.toHaveBeenCalled();
    await flow.authorizeAgain();
    expect(challengeParty).not.toHaveBeenCalled();
    expect(provider.approvePing).toHaveBeenCalledOnce();
    expect(request.verifiedPartyId).toBeNull();
    flow.dispose();
    expect(wizard().getSnapshot().gatewayUrl).toBe(otherUrl);
  });

  it('releases a replaced candidate when another tab has challenged a different full Party ID', async () => {
    const { unconfirmedPing, request, provider } = setup();
    const first = await unconfirmedPing(partyA, 'Wallet closed');
    request.pendingPartyChallenge = challengeFor(partyB);
    await first.link();
    expect(first.getSnapshot().submitted).toBe(false);
    expect(request.verifiedPartyId).toBeNull();
    expect(request.pendingPartyChallenge.partyId).toBe(partyB);
    expect(provider.approvePing).toHaveBeenCalledOnce();
    first.selectParty(partyB);
    expect(first.getSnapshot().partyId).toBe(partyB);
  });

  it('allows retry after explicit wallet cancellation, then releases a spent challenge when the venue confirms expiry', async () => {
    vi.useFakeTimers();
    const { existing, provider, confirmPartyChallenge, request } = setup(onlyPartyB);
    const flow = await existing(partyB);
    provider.approvePing.mockRejectedValueOnce(Object.assign(new Error('Cancelled'), { code: 4001 }));
    await flow.link();
    expect(flow.getSnapshot()).toMatchObject({ submitted: false, error: 'Cancelled' });
    await vi.advanceTimersByTimeAsync(5000);
    expect(confirmPartyChallenge).not.toHaveBeenCalled();
    expect(provider.approvePing).toHaveBeenCalledOnce();
    confirmPartyChallenge.mockImplementationOnce(() => {
      request.pendingPartyChallenge = null;
      return Promise.reject(problem('PARTY_CHALLENGE_EXPIRED', 'expired'));
    });
    await flow.link();
    expect(flow.getSnapshot()).toMatchObject({ submitted: false, error: 'expired' });
    await flow.link();
    const submissions = provider.approvePing.mock.calls.map(([params]) => params.preparationId);
    expect(submissions).toHaveLength(3);
    expect(submissions[2]).not.toBe(submissions[1]);
    expect(request.verifiedPartyId).toBe(partyB);
    expect(flow.getSnapshot().submitted).toBe(false);
  });

  it('reconnects and renews an expired venue challenge only after the trader chooses Link', async () => {
    const { wizard, request, confirmPartyChallenge, challengeParty, provider } = setup(onlyPartyB);
    request.pendingPartyChallenge = challengeFor(partyB);
    confirmPartyChallenge.mockImplementationOnce(() => {
      request.pendingPartyChallenge = null;
      return Promise.reject(problem('PARTY_CHALLENGE_EXPIRED'));
    });
    const flow = wizard();
    await expect.poll(flow.getSnapshot).toMatchObject({ submitted: false, busy: false });
    expect(challengeParty).not.toHaveBeenCalled();
    expect(provider.approvePing).not.toHaveBeenCalled();
    await chooseExistingParty(flow, partyB);
    expect(request.verifiedPartyId).toBeNull();
    await flow.link();
    expect(challengeParty).toHaveBeenCalledExactlyOnceWith('request', { partyId: partyB });
    expect(request.verifiedPartyId).toBe(partyB);
  });

  it('unlocks the full ID when another trader already linked this party', async () => {
    const { existing, provider, confirmPartyChallenge } = setup(onlyPartyB);
    const flow = await existing(partyB);
    confirmPartyChallenge.mockRejectedValueOnce(problem('PARTY_ALREADY_LINKED'));
    await flow.link();
    expect(flow.getSnapshot().submitted).toBe(false);
    flow.selectParty(partyA);
    expect(flow.getSnapshot().partyId).toBe(partyA);
    expect(provider.approvePing).toHaveBeenCalledOnce();
  });

  it('reconciles an uncertain authorization for the same party across an explicit change of gateway and intent', async () => {
    const { wizard, provider, confirmPartyChallenge } = setup(onlyPartyB);
    const flow = wizard();
    flow.chooseIntent('create');
    await flow.connect('cip103');
    await flow.startCreation();
    flow.selectParty(partyB);
    provider.approvePing.mockRejectedValueOnce(new Error('Connection lost'));
    await flow.link();
    flow.back();
    flow.back();
    flow.chooseIntent('existing');
    vi.mocked(pickCip103Wallet).mockResolvedValueOnce(gatewayChoice('https://another.example/api/v0/dapp'));
    await flow.connect('cip103');
    flow.selectParty(partyB);
    await flow.link();
    expect(confirmPartyChallenge).toHaveBeenCalledWith(
      'request',
      { preparationId: preparationIdFor(partyB) },
      expect.anything(),
    );
    expect(provider.approvePing).toHaveBeenCalledOnce();
  });

  it('links a remote party through the existing proof flow without creating or provisioning a party', async () => {
    const { existing, request, provider, accounts, challengeParty, confirmPartyChallenge, ensureWalletUser } = setup();
    const flow = await existing(partyA);
    const detail = 'Ask your node operator to vet the missing packages. Then link the party again.';
    challengeParty.mockRejectedValueOnce(problem('PARTY_PACKAGES_MISSING', detail));
    await flow.link();
    expect(flow.getSnapshot()).toMatchObject({ phase: 'party', submitted: false, error: detail });
    expect(provider.approvePing).not.toHaveBeenCalled();
    expect(confirmPartyChallenge).not.toHaveBeenCalled();
    accounts.mockResolvedValue(onlyPartyB);
    await flow.refreshAccounts();
    flow.selectParty(partyB);
    await flow.link();
    expect(challengeParty).toHaveBeenLastCalledWith(request.id, { partyId: partyB });
    expect(provider.approvePing).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ partyId: partyB }),
      expect.any(Function),
      undefined,
    );
    expect(request.verifiedPartyId).toBe(partyB);
    expect(provider.connect).toHaveBeenCalledExactlyOnceWith();
    expect(ensureWalletUser).not.toHaveBeenCalled();
    expect(provider.create).not.toHaveBeenCalled();
  });

  it('never submits a challenge for a different candidate, even when the names match', async () => {
    const { existing, request, provider, challengeParty, confirmPartyChallenge } = setup();
    challengeParty.mockResolvedValueOnce({ ...challenge, partyId: partyB });
    const flow = await existing(partyA);
    await flow.link();
    expect(flow.getSnapshot().error).toContain('another party');
    expect(provider.approvePing).not.toHaveBeenCalled();
    expect(confirmPartyChallenge).not.toHaveBeenCalled();
    expect(request.verifiedPartyId).toBeNull();
  });

  it('does not reauthorize a challenge replaced in another tab for the same party', async () => {
    const { unconfirmedPing, request, provider, challengeParty, confirmPartyChallenge } = setup();
    const flow = await unconfirmedPing(partyA, 'Wallet closed');
    const replacement = { ...challengeFor(partyA), preparationId: preparationIdFor(partyA, 2) };
    request.pendingPartyChallenge = replacement;
    await flow.authorizeAgain();
    expect(confirmPartyChallenge).toHaveBeenCalledExactlyOnceWith(
      'request',
      { preparationId: preparationIdFor(partyA) },
      expect.anything(),
    );
    expect(challengeParty).toHaveBeenCalledExactlyOnceWith('request', { partyId: partyA });
    expect(provider.approvePing).toHaveBeenCalledOnce();
    expect(request.pendingPartyChallenge).toBe(replacement);
    expect(request.verifiedPartyId).toBeNull();
  });

  it('rereads the signer after the venue returns the challenge', async () => {
    const { existing, provider, accounts, challengeParty } = setup(onlyPartyB);
    const flow = await existing(partyB);
    challengeParty.mockImplementation(() => {
      accounts.mockResolvedValue([{ partyId: partyA, primary: true }, { partyId: partyB }]);
      return Promise.resolve(challenge);
    });
    await flow.link();
    expect(flow.getSnapshot()).toMatchObject({ canLink: false, partyIdIssue: primaryRequired });
    expect(provider.approvePing).not.toHaveBeenCalled();
  });

  it('asks for a fresh challenge before signing if the current one expired during the wallet account read', async () => {
    vi.useFakeTimers();
    const { existing, accounts, provider, challengeParty, confirmPartyChallenge } = setup(onlyPartyB);
    const flow = await existing(partyB);
    const expiresAt = new Date(Date.now() + 5000);
    challengeParty.mockResolvedValueOnce({ ...challenge, expiresAt: expiresAt.toISOString() });
    accounts.mockImplementationOnce(() => {
      vi.setSystemTime(expiresAt);
      return Promise.resolve(onlyPartyB);
    });
    await flow.link();
    expect(flow.getSnapshot()).toMatchObject({
      submitted: false,
      canLink: true,
      error: 'The challenge expired before wallet approval. Link the party again.',
    });
    expect(provider.approvePing).not.toHaveBeenCalled();
    expect(confirmPartyChallenge).not.toHaveBeenCalled();
    await flow.link();
    expect(challengeParty).toHaveBeenCalledTimes(2);
    expect(provider.approvePing).toHaveBeenCalledOnce();
    expect(flow.getSnapshot().phase).toBe('confirmed');
  });

  it('keeps a connected wallet when the initial account read fails after a newer wallet report', async () => {
    const { wizard, accounts, handlers, provider } = setup(onlyPartyB);
    const firstRead = delayNext(accounts);
    const flow = wizard();
    flow.chooseIntent('existing');
    const connecting = flow.connect('cip103');
    await waitForCalls(accounts);
    handlers.changed();
    await expect.poll(() => flow.getSnapshot().accounts).toEqual([partyB]);
    firstRead.reject(new Error('An older wallet request timed out'));
    await connecting;
    expect(flow.getSnapshot()).toMatchObject({ phase: 'party', accounts: [partyB], error: null });
    expect(provider.dispose).not.toHaveBeenCalled();
    accounts.mockRejectedValueOnce(new Error('The current wallet read failed'));
    await flow.refreshAccounts();
    expect(flow.getSnapshot().error).toBe('The current wallet read failed');
  });

  it('never submits with a stale primary when a newer wallet report wins the race', async () => {
    const { existing, accounts, handlers, provider } = setup(onlyPartyB);
    const flow = await existing(partyB);
    const stale = delayNext(accounts);
    const linking = flow.link();
    await waitForCalls(accounts, 2);
    accounts.mockResolvedValue([{ partyId: partyA, primary: true }, { partyId: partyB }]);
    handlers.changed();
    await expect.poll(flow.getSnapshot).toMatchObject({ canLink: false, partyIdIssue: primaryRequired });
    stale.resolve(onlyPartyB);
    await linking;
    expect(provider.approvePing).not.toHaveBeenCalled();
    expect(flow.getSnapshot().error).toContain('Wallet accounts changed');
  });

  it('waits for review when a wallet event starts another account read just before signing', async () => {
    const { existing, accounts, handlers, provider } = setup(onlyPartyB);
    const flow = await existing(partyB);
    accounts.mockResolvedValueOnce(onlyPartyB);
    const walletReport = delayNext(accounts);
    const stop = flow.subscribe(() => {
      if (accounts.mock.calls.length !== 2) return;
      stop();
      handlers.changed();
    });
    await flow.link();
    expect(accounts).toHaveBeenCalledTimes(3);
    expect(provider.approvePing).not.toHaveBeenCalled();
    expect(flow.getSnapshot().error).toContain('Wallet accounts changed');
    walletReport.resolve([{ partyId: partyA, primary: true }]);
    await expect.poll(flow.getSnapshot).toMatchObject({ canLink: false, partyIdIssue: primaryRequired });
  });

  it('disconnects the shared MetaMask session when leaving Snap to select CIP-0103', async () => {
    const { wizard } = setup();
    const snap = snapConnection();
    const flow = wizard('trader', 'request', snap);
    flow.chooseIntent('create');
    await flow.connect('snap');
    const session = flow.getSnapshot().snapSession;
    expect(session?.isCurrent()).toBe(true);
    flow.back();
    await flow.connect('cip103');
    expect(session?.isCurrent()).toBe(false);
    expect(snap.getSnapshot().snapSession).toBeNull();
  });

  it('releases a declined proof and ignores a stale rejection from the previous approval', async () => {
    vi.useFakeTimers();
    const { existing, provider, confirmPartyChallenge, onChanged, request } = setup(onlyPartyB);
    confirmPartyChallenge.mockRejectedValue(problem('PARTY_PROOF_PENDING', 'pending'));
    const flow = await existing(partyB);
    await flow.link();
    const firstFailure = provider.approvePing.mock.calls[0]?.[1];
    const declined = Object.assign(new Error('Declined in wallet'), { code: 4001 });
    firstFailure?.(declined);
    expect(flow.getSnapshot()).toMatchObject({ submitted: false, error: 'Declined in wallet' });
    await flow.link();
    firstFailure?.(declined);
    expect(flow.getSnapshot()).toMatchObject({ submitted: true, error: null });
    await vi.advanceTimersByTimeAsync(2500);
    expect(flow.getSnapshot()).toMatchObject({ submitted: true, error: null });
    confirmPartyChallenge.mockResolvedValueOnce(request);
    await flow.link();
    expect(onChanged).toHaveBeenCalledOnce();
    expect(provider.approvePing).toHaveBeenCalledTimes(2);
  });

  it('confirms a Ping in the same tab after an uncertain wallet send without another signature', async () => {
    vi.useFakeTimers();
    const { unconfirmedPing, provider, request, confirmPartyChallenge, onChanged } = setup(onlyPartyB);
    confirmPartyChallenge.mockRejectedValueOnce(problem('PARTY_PROOF_PENDING'));
    const flow = await unconfirmedPing(partyB, 'Connection lost');
    await vi.advanceTimersToNextTimerAsync();
    expect(confirmPartyChallenge).toHaveBeenCalledExactlyOnceWith(
      request.id,
      { preparationId: preparationIdFor(partyB) },
      expect.anything(),
    );
    expect(flow.getSnapshot()).toMatchObject({ submitted: true, error: 'Connection lost' });
    await vi.advanceTimersToNextTimerAsync();
    expect(request.verifiedPartyId).toBe(partyB);
    expect(onChanged).toHaveBeenCalledOnce();
    expect(provider.approvePing).toHaveBeenCalledOnce();
  });

  it('confirms the Ping even if the wallet never reports that approval finished', async () => {
    vi.useFakeTimers();
    const { existing, confirmPartyChallenge, onChanged, provider } = setup(onlyPartyB);
    const flow = await existing(partyB);
    const approval = delayNext(provider.approvePing);
    const action = flow.link();
    await waitForCalls(provider.approvePing);
    expect(flow.getSnapshot()).toMatchObject({ submitted: true, busy: true });

    await vi.advanceTimersByTimeAsync(2500);

    expect(flow.getSnapshot()).toMatchObject({ phase: 'confirmed', partyId: partyB, busy: false });
    expect(confirmPartyChallenge).toHaveBeenCalledOnce();
    expect(confirmPartyChallenge.mock.calls[0]?.[2]?.signal?.aborted).toBe(false);
    expect(onChanged).toHaveBeenCalledOnce();
    expect(provider.dispose).toHaveBeenCalledOnce();

    approval.reject(new Error('Late wallet error'));
    await action;
    expect(flow.getSnapshot().error).toBeNull();
    expect(provider.approvePing).toHaveBeenCalledOnce();
  });

  it('hands the linked wallet to the shared connection once it has answered the Ping approval', async () => {
    const { wizard, provider } = setup(onlyPartyB);
    const shared = snapConnection();
    const flow = wizard('trader', 'request', shared);
    await chooseExistingParty(flow, partyB);
    await flow.link();

    expect(flow.getSnapshot()).toMatchObject({ phase: 'confirmed', partyId: partyB });
    expect(shared.getSnapshot().cip103Wallet).toBe(provider);
    expect(provider.dispose).not.toHaveBeenCalled();
    shared.dispose();
  });

  it('closes a wallet that still owes its Ping reply instead of handing it to the shared connection', async () => {
    vi.useFakeTimers();
    const { wizard, provider } = setup(onlyPartyB);
    const shared = snapConnection();
    const flow = wizard('trader', 'request', shared);
    await chooseExistingParty(flow, partyB);
    const approval = delayNext(provider.approvePing);
    const action = flow.link();
    await waitForCalls(provider.approvePing);

    // The venue confirms the Ping before the wallet reports that the approval finished.
    await vi.advanceTimersByTimeAsync(2500);
    expect(flow.getSnapshot()).toMatchObject({ phase: 'confirmed', partyId: partyB });
    expect(shared.getSnapshot().cip103Wallet).toBeNull();
    expect(provider.dispose).toHaveBeenCalledOnce();

    approval.resolve(undefined);
    await action;
    expect(shared.getSnapshot().cip103Wallet).toBeNull();
    shared.dispose();
  });

  it('recovers from network and HTTP outages by retrying only the same proof check', async () => {
    vi.useFakeTimers();
    const { existing, confirmPartyChallenge, challengeParty, provider, request } = setup(onlyPartyB);
    const flow = await existing(partyB);
    confirmPartyChallenge
      .mockRejectedValueOnce(problem('PARTY_PROOF_PENDING'))
      .mockRejectedValueOnce(new DexClientError('network', 'Network unavailable'))
      .mockRejectedValueOnce(new DexClientError('http', 'Canton unavailable', { status: 503 }))
      .mockRejectedValueOnce(problem('PARTY_PROOF_PENDING'));
    await flow.link();
    await vi.advanceTimersToNextTimerAsync();
    expect(flow.getSnapshot()).toMatchObject({ busy: false, submitted: true, error: 'Network unavailable' });
    await vi.advanceTimersToNextTimerAsync();
    expect(flow.getSnapshot().error).toBe('Canton unavailable');
    await vi.advanceTimersToNextTimerAsync();
    expect(flow.getSnapshot()).toMatchObject({ busy: false, submitted: true, error: null });
    await vi.advanceTimersToNextTimerAsync();
    expect(flow.getSnapshot()).toMatchObject({ phase: 'confirmed', partyId: partyB });
    expect(confirmPartyChallenge.mock.calls.map(([id, input]) => [id, input.preparationId])).toEqual(
      Array.from({ length: 5 }, () => [request.id, preparationIdFor(partyB)]),
    );
    expect(challengeParty).toHaveBeenCalledOnce();
    expect(provider.approvePing).toHaveBeenCalledOnce();
  });

  it('keeps checking across a prolonged HTTP outage at a capped interval without opening the wallet again', async () => {
    vi.useFakeTimers();
    const { existing, confirmPartyChallenge, provider, request } = setup(onlyPartyB);
    const flow = await existing(partyB);
    const startedAt = Date.now();
    const elapsed: number[] = [];
    confirmPartyChallenge.mockImplementation(() => {
      elapsed.push(Date.now() - startedAt);
      return Promise.reject(new DexClientError('http', 'Canton unavailable', { status: 503 }));
    });
    await flow.link();
    await vi.advanceTimersByTimeAsync(68_000);
    expect(elapsed).toEqual([0, 2500, 7500, 17500, 27500, 37500, 47500, 57500, 67500]);
    expect(flow.getSnapshot()).toMatchObject({ submitted: true, busy: false, canLink: true });
    confirmPartyChallenge.mockResolvedValueOnce({ ...request, pendingPartyChallenge: null, verifiedPartyId: partyB });
    await vi.advanceTimersToNextTimerAsync();
    expect(flow.getSnapshot().phase).toBe('confirmed');
    expect(provider.approvePing).toHaveBeenCalledOnce();
  });

  it('shows a permanent HTTP error and leaves confirmation available without automatic retries', async () => {
    vi.useFakeTimers();
    const { existing, confirmPartyChallenge, provider, request } = setup(onlyPartyB);
    const flow = await existing(partyB);
    confirmPartyChallenge.mockRejectedValue(new DexClientError('http', 'Unable to check the proof', { status: 403 }));
    await flow.link();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(confirmPartyChallenge).toHaveBeenCalledOnce();
    expect(flow.getSnapshot()).toMatchObject({
      submitted: true,
      busy: false,
      canLink: true,
      error: 'Unable to check the proof',
    });
    confirmPartyChallenge.mockResolvedValueOnce({ ...request, pendingPartyChallenge: null, verifiedPartyId: partyB });
    await flow.link();
    expect(flow.getSnapshot().phase).toBe('confirmed');
    expect(provider.approvePing).toHaveBeenCalledOnce();
  });

  it('invalidates a challenge on disconnect before it reaches a wallet and isolates a different trader or request', async () => {
    const { wizard, existing, provider, handlers, challengeParty } = setup(onlyPartyB);
    const flow = await existing(partyB);
    const answer = Promise.withResolvers<PartyChallenge>();
    challengeParty.mockReturnValue(answer.promise);
    const linking = flow.link();
    expect(provider.reserve).toHaveBeenCalledOnce();
    expect(provider.release).not.toHaveBeenCalled();
    await waitForCalls(challengeParty);
    handlers.disconnected();
    answer.resolve(challenge);
    await linking;
    expect(flow.getSnapshot().phase).toBe('wallet');
    expect(provider.approvePing).not.toHaveBeenCalled();
    flow.dispose();
    for (const [identity, request] of [
      ['other', 'request'],
      ['trader', 'other-request'],
    ] as const) {
      const fresh = wizard(identity, request);
      expect(fresh.getSnapshot().phase).toBe('intent');
      fresh.chooseIntent('existing');
      await fresh.connect('cip103');
      expect(fresh.getSnapshot().partyId).toBe('');
    }
  });

  it('shows the reason the wallet gives for ending the session and a default one otherwise', async () => {
    const { existing, handlers } = setup(onlyPartyB);
    const flow = await existing(partyB);
    handlers.disconnected('Your wallet session expired. Connect again.');
    expect(flow.getSnapshot()).toMatchObject({ phase: 'wallet', error: 'Your wallet session expired. Connect again.' });
    await flow.connect('cip103');
    expect(flow.getSnapshot()).toMatchObject({ phase: 'party', error: null });
    handlers.disconnected();
    expect(flow.getSnapshot()).toMatchObject({
      phase: 'wallet',
      error: 'The wallet account or network changed. Connect again.',
    });
  });

  it('changes party without reconnecting and ignores a late confirmation for the abandoned party', async () => {
    const { unconfirmedPing, confirmPartyChallenge, provider, request, onChanged } = setup();
    provider.requiresPrimary = false;
    const flow = await unconfirmedPing(partyA, 'Connection lost');
    const oldProof = delayNext(confirmPartyChallenge);
    const newProof = delayNext(confirmPartyChallenge);
    const oldCheck = flow.link();
    await waitForCalls(confirmPartyChallenge);
    const oldSignal = confirmPartyChallenge.mock.calls[0]?.[2]?.signal;
    await flow.changeParty();
    expect(oldSignal?.aborted).toBe(true);
    expect(flow.getSnapshot()).toMatchObject({ phase: 'party', partyId: '', submitted: false, checkingProof: false });
    expect(provider.dispose).not.toHaveBeenCalled();

    flow.selectParty(partyB);
    const newCheck = flow.link();
    await waitForCalls(confirmPartyChallenge, 2);
    expect(confirmPartyChallenge.mock.calls.map(([, input]) => input.preparationId)).toEqual([
      preparationIdFor(partyA),
      preparationIdFor(partyB),
    ]);
    oldProof.resolve({ ...request, pendingPartyChallenge: null, verifiedPartyId: partyA });
    await oldCheck;
    expect(onChanged).toHaveBeenCalledOnce();
    expect(flow.getSnapshot()).toMatchObject({ phase: 'party', partyId: partyB, submitted: true, checkingProof: true });
    newProof.resolve({ ...request, pendingPartyChallenge: null, verifiedPartyId: partyB });
    await newCheck;
    expect(flow.getSnapshot()).toMatchObject({ phase: 'confirmed', partyId: partyB });
    expect(onChanged).toHaveBeenCalledTimes(2);
    expect(provider.connect).toHaveBeenCalledOnce();
  });

  it('returns to the existing-wallet selector when abandoning a recovered party without a wallet', async () => {
    const { wizard, request, confirmPartyChallenge, provider, onChanged } = setup();
    request.pendingPartyChallenge = challengeFor(partyA);
    const response = delayNext(confirmPartyChallenge);
    const flow = wizard();
    const checking = flow.link();
    await waitForCalls(confirmPartyChallenge);
    await flow.changeParty();
    expect(confirmPartyChallenge.mock.calls[0]?.[2]?.signal?.aborted).toBe(true);
    expect(flow.getSnapshot()).toMatchObject({ phase: 'wallet', intent: 'existing', submitted: false, partyId: '' });
    response.resolve({ ...request, pendingPartyChallenge: null, verifiedPartyId: partyA });
    await checking;
    await flow.connect('cip103');
    expect(flow.getSnapshot()).toMatchObject({ phase: 'party', partyId: '', submitted: false });
    expect(provider.approvePing).not.toHaveBeenCalled();
    expect(onChanged).toHaveBeenCalledOnce();
  });

  it('respects a dismissed party after reload and ignores its stale onboarding while replacing it', async () => {
    const { unconfirmedPing, wizard, request, provider, accounts, confirmPartyChallenge, challengeParty } = setup();
    const first = await unconfirmedPing(partyA, 'Connection lost');
    const stale = { ...request };
    await first.changeParty();
    first.dispose();

    Object.assign(request, stale);
    const next = wizard();
    await Promise.resolve();
    expect(confirmPartyChallenge).not.toHaveBeenCalled();
    expect(next.getSnapshot()).toMatchObject({ phase: 'wallet', submitted: false });
    accounts.mockResolvedValue(onlyPartyB);
    await next.connect('cip103');
    next.selectParty(partyB);
    const replacement = delayNext(challengeParty);
    const link = next.link();
    next.syncRequest({ ...stale, pendingPartyChallenge: null });
    next.syncRequest(stale);
    expect(next.getSnapshot()).toMatchObject({ phase: 'party', partyId: partyB, submitted: false });
    expect(confirmPartyChallenge).not.toHaveBeenCalled();
    request.pendingPartyChallenge = challengeFor(partyB);
    replacement.resolve({ ...challenge, partyId: partyB });
    await link;
    expect(next.getSnapshot()).toMatchObject({ phase: 'confirmed', partyId: partyB });
    expect(confirmPartyChallenge.mock.calls.map(([, input]) => input.preparationId)).toEqual([
      preparationIdFor(partyB),
    ]);
    expect(provider.approvePing).toHaveBeenCalledTimes(2);
  });

  it('asks for a new proof if the trader explicitly links the discarded party again', async () => {
    const { unconfirmedPing, provider, confirmPartyChallenge, challengeParty } = setup(onlyPartyB);
    const flow = await unconfirmedPing(partyB, 'Connection lost');
    await flow.changeParty();
    flow.selectParty(partyB);
    expect(confirmPartyChallenge).not.toHaveBeenCalled();
    await flow.link();
    expect(flow.getSnapshot()).toMatchObject({ phase: 'confirmed', partyId: partyB });
    expect(challengeParty).toHaveBeenCalledTimes(2);
    expect(provider.approvePing).toHaveBeenCalledTimes(2);
    expect(confirmPartyChallenge.mock.calls.map(([, input]) => input.preparationId)).toEqual([
      preparationIdFor(partyB, 2),
    ]);
  });

  it('shows the verified party when confirmation wins before the discard', async () => {
    const { unconfirmedPing, request, discardPartyChallenge, onChanged } = setup();
    const flow = await unconfirmedPing(partyA, 'Connection lost');
    discardPartyChallenge.mockResolvedValueOnce({ ...request, pendingPartyChallenge: null, verifiedPartyId: partyA });

    await flow.changeParty();

    expect(discardPartyChallenge.mock.calls[0]?.slice(0, 2)).toEqual([
      request.id,
      { preparationId: preparationIdFor(partyA) },
    ]);
    expect(flow.getSnapshot()).toMatchObject({ phase: 'confirmed', partyId: partyA, discarding: false });
    expect(onChanged).toHaveBeenCalledOnce();
  });

  it('reconciles a lost discard response with the current onboarding', async () => {
    const { unconfirmedPing, request, discardPartyChallenge, getOnboarding } = setup();
    const flow = await unconfirmedPing(partyA, 'Connection lost');
    discardPartyChallenge.mockRejectedValueOnce(new DexClientError('network', 'Lost discard response'));
    getOnboarding.mockResolvedValueOnce({ ...request, pendingPartyChallenge: null });

    await flow.changeParty();

    expect(getOnboarding.mock.calls[0]?.[0]).toBe(request.id);
    expect(flow.getSnapshot()).toMatchObject({ phase: 'party', partyId: '', submitted: false, error: null });
  });

  it('closes a wallet prompt in progress when changing party and ignores its late approval', async () => {
    const { existing, provider, confirmPartyChallenge, onChanged } = setup();
    provider.requiresPrimary = false;
    const flow = await existing(partyA);
    const approval = delayNext(provider.approvePing);
    const first = flow.link();
    await waitForCalls(provider.approvePing);
    expect(flow.getSnapshot()).toMatchObject({ submitted: true, busy: true });
    await flow.changeParty();
    expect(provider.dispose).toHaveBeenCalledOnce();
    expect(flow.getSnapshot()).toMatchObject({ phase: 'wallet', intent: 'existing', partyId: '', busy: false });

    await flow.connect('cip103');
    flow.selectParty(partyB);
    approval.resolve(undefined);
    await first;
    expect(confirmPartyChallenge).not.toHaveBeenCalled();
    expect(onChanged).toHaveBeenCalledOnce();
    expect(flow.getSnapshot()).toMatchObject({ phase: 'party', partyId: partyB, canLink: true });
    await flow.link();
    expect(confirmPartyChallenge.mock.calls.map(([, input]) => input.preparationId)).toEqual([
      preparationIdFor(partyB),
    ]);
  });

  it('shares a background Canton check with a manual check without locking the wizard or submitting again', async () => {
    vi.useFakeTimers();
    const { unconfirmedPing, confirmPartyChallenge, provider, challengeParty, request, onChanged } = setup(onlyPartyB);
    const flow = await unconfirmedPing(partyB, 'Connection lost');
    const response = delayNext(confirmPartyChallenge);
    await vi.advanceTimersToNextTimerAsync();
    expect(flow.getSnapshot()).toMatchObject({ phase: 'party', busy: false, checkingProof: true });
    let finished = false;
    const manual = flow.link().then(() => {
      finished = true;
    });
    await vi.advanceTimersByTimeAsync(5000);
    expect(finished).toBe(false);
    expect(confirmPartyChallenge).toHaveBeenCalledOnce();
    expect(flow.getSnapshot().busy).toBe(false);
    response.resolve({ ...request, pendingPartyChallenge: null, verifiedPartyId: partyB });
    await manual;
    expect(flow.getSnapshot()).toMatchObject({ phase: 'confirmed', checkingProof: false });
    expect(challengeParty).toHaveBeenCalledOnce();
    expect(provider.approvePing).toHaveBeenCalledOnce();
    expect(onChanged).toHaveBeenCalledOnce();
  });

  it('shows the confirmed party while waiting for refreshed onboarding data, even if a stale snapshot arrives', async () => {
    const { existing, request, provider, challengeParty, confirmPartyChallenge, onChanged } = setup(onlyPartyB);
    const flow = await existing(partyB);
    const stale = { ...request, pendingPartyChallenge: challengeFor(partyB) };
    await flow.link();
    expect(flow.getSnapshot()).toMatchObject({ phase: 'confirmed', partyId: partyB, canLink: false, busy: false });
    expect(onChanged).toHaveBeenCalledOnce();
    flow.syncRequest(stale);
    flow.selectParty(partyA);
    await flow.link();
    await flow.authorizeAgain();
    expect(flow.getSnapshot()).toMatchObject({ phase: 'confirmed', partyId: partyB, checkingProof: false });
    expect(challengeParty).toHaveBeenCalledOnce();
    expect(provider.approvePing).toHaveBeenCalledOnce();
    expect(confirmPartyChallenge).toHaveBeenCalledOnce();
  });

  it('stops before the first confirmation check if the submitted wizard unmounts', async () => {
    const { existing, confirmPartyChallenge, provider, onChanged } = setup(onlyPartyB);
    const flow = await existing(partyB);
    flow.subscribe(() => {
      const { submitted, busy } = flow.getSnapshot();
      if (submitted && !busy) flow.dispose();
    });
    await flow.link();
    expect(provider.approvePing).toHaveBeenCalledOnce();
    expect(confirmPartyChallenge).not.toHaveBeenCalled();
    expect(onChanged).not.toHaveBeenCalled();
  });

  it.each(['back', 'dispose'] as const)(
    'aborts a pending proof check on %s and ignores its late response',
    async (leave) => {
      vi.useFakeTimers();
      const { unconfirmedPing, request, confirmPartyChallenge, onChanged, provider } = setup(onlyPartyB);
      const flow = await unconfirmedPing(partyB, 'Connection lost');
      const response = delayNext(confirmPartyChallenge);
      const check = flow.link();
      await waitForCalls(confirmPartyChallenge);
      flow[leave]();
      expect(confirmPartyChallenge.mock.calls[0]?.[2]?.signal?.aborted).toBe(true);
      response.resolve({ ...request, pendingPartyChallenge: null, verifiedPartyId: partyB });
      await check;
      await vi.advanceTimersByTimeAsync(5000);
      expect(onChanged).not.toHaveBeenCalled();
      expect(confirmPartyChallenge).toHaveBeenCalledOnce();
      expect(provider.approvePing).toHaveBeenCalledOnce();
    },
  );
});
