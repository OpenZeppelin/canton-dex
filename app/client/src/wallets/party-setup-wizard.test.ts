import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DexClientError } from '../client.js';
import { createClientWith, createFakeSnapWallet, createFakeCip103Wallet } from '../test-support.js';
import { isPreparationExpired, PING_TEMPLATE_ID, type Onboarding, type PartyChallenge } from '@canton-dex/shared';
import { createPartySetupWizard } from './party-setup-wizard.js';
import { createGatewayWallet } from './gateway-wallet.js';
import { createExtensionWallet } from './extension-wallet.js';
import { pickCip103Wallet } from './cip103-picker.js';
import { createWalletConnection, type WalletConnection } from './wallet-connection.js';
import type { PartyAccount } from './cip103-wallet.js';

vi.mock('./gateway-wallet.js', () => ({ createGatewayWallet: vi.fn() }));
vi.mock('./extension-wallet.js', () => ({ createExtensionWallet: vi.fn() }));
vi.mock('./cip103-picker.js', async (original) => ({
  ...(await original<typeof import('./cip103-picker.js')>()),
  pickCip103Wallet: vi.fn(),
}));
const partyA = ' Sam:Ops::namespace';
const partyB = ' Sam:Ops::namespace ';
const primaryRequired = 'Set this party as primary in your wallet before linking it.';
const onlyPartyB = [{ partyId: partyB, primary: true }];
const gateway = 'https://gateway.example/api/v0/dapp';
const closePickerWindow = vi.fn();
const pickerWindow = { close: closePickerWindow } as unknown as Window;
const createGatewayChoice = (url: string) => ({ kind: 'gateway' as const, url, pickerWindow });
const openWizards = new Set<ReturnType<typeof createPartySetupWizard>>();
const getPreparationIdFor = (partyId: string, version = 1) =>
  `00000000-0000-4000-800${partyId === partyA ? '1' : '2'}-${String(version).padStart(12, '0')}`;
const challenge: PartyChallenge = {
  preparationId: getPreparationIdFor(partyB),
  templateId: PING_TEMPLATE_ID,
  partyId: partyB,
  operator: 'venue::operator',
  challenge: 'Link sam for trader A (nonce)',
  synchronizerId: 'sync',
  expiresAt: '2099-01-01T00:00:00Z',
};
const challengeFor = (partyId: string) => ({ ...challenge, partyId, preparationId: getPreparationIdFor(partyId) });

function createStorage() {
  const data = new Map<string, string>();
  return {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => data.set(key, value),
    removeItem: (key: string) => data.delete(key),
  };
}
function openNewTab() {
  vi.stubGlobal('window', Object.assign(new EventTarget(), { sessionStorage: createStorage() }));
}
function createProblem(code: string, message = code) {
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
  const { client } = createClientWith(null);
  const ensureWalletUser = vi
    .spyOn(client.onboarding, 'ensureWalletUser')
    .mockResolvedValue({ userId: 'trader-oidc-sub' });
  const onboarding: Onboarding = {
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
    const previous = onboarding.pendingPartyChallenge;
    if (previous?.partyId === partyId && !isPreparationExpired(previous.expiresAt)) return Promise.resolve(previous);
    const version = (versions.get(partyId) ?? 0) + 1;
    versions.set(partyId, version);
    const current = { ...challengeFor(partyId), preparationId: getPreparationIdFor(partyId, version) };
    Object.assign(onboarding, { status: 'AWAITING_PARTY', pendingPartyChallenge: current, verifiedPartyId: null });
    return Promise.resolve(current);
  });
  const confirmPartyChallenge = vi
    .spyOn(client.onboarding, 'confirmPartyChallenge')
    .mockImplementation((_id, { preparationId }) => {
      const current = onboarding.pendingPartyChallenge ?? confirmed;
      if (current?.preparationId !== preparationId) return Promise.reject(createProblem('PARTY_CHALLENGE_REPLACED'));
      confirmed = current;
      onboarding.pendingPartyChallenge = null;
      onboarding.verifiedPartyId = current.partyId;
      return Promise.resolve(onboarding);
    });
  const discardPartyChallenge = vi
    .spyOn(client.onboarding, 'discardPartyChallenge')
    .mockImplementation((_id, { preparationId }) => {
      if (onboarding.pendingPartyChallenge?.preparationId === preparationId) onboarding.pendingPartyChallenge = null;
      return Promise.resolve(onboarding);
    });
  const loadOnboarding = vi
    .spyOn(client.onboarding, 'loadOnboarding')
    .mockImplementation(() => Promise.resolve(onboarding));
  const onChanged = vi.fn();
  const listAccounts = vi.fn<() => Promise<PartyAccount[]>>().mockResolvedValue(initialAccounts);
  const provider = createFakeCip103Wallet({
    listAccounts,
    reserve: vi.fn(),
    release: vi.fn(),
    openCreation: vi.fn(),
  });
  const handlers = provider.notify;
  vi.mocked(createGatewayWallet).mockReturnValue(provider);
  vi.mocked(pickCip103Wallet).mockImplementation((url) => Promise.resolve(createGatewayChoice(url)));
  function createWizard(identity = 'trader', onboardingId = 'request', snapConnection?: WalletConnection) {
    const flow = createPartySetupWizard({
      onboarding:
        identity === onboarding.accountId && onboardingId === onboarding.id
          ? onboarding
          : {
              ...onboarding,
              id: onboardingId,
              accountId: identity,
              pendingPartyChallenge: null,
              verifiedPartyId: null,
            },
      gatewayUrl: gateway,
      api: client.onboarding,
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
  async function linkExisting(partyId: string) {
    const flow = createWizard();
    await chooseExistingParty(flow, partyId);
    return flow;
  }
  async function sendUnconfirmedPing(partyId: string, error: string) {
    const flow = await linkExisting(partyId);
    provider.approvePing.mockRejectedValueOnce(new Error(error));
    await flow.link();
    return flow;
  }
  return {
    createWizard,
    linkExisting,
    sendUnconfirmedPing,
    ensureWalletUser,
    onboarding,
    listAccounts,
    provider,
    handlers,
    challengeParty,
    confirmPartyChallenge,
    discardPartyChallenge,
    loadOnboarding,
    onChanged,
  };
}

async function chooseExistingParty(flow: ReturnType<typeof createPartySetupWizard>, partyId: string) {
  flow.chooseIntent('existing');
  await flow.connect('cip103');
  flow.chooseParty(partyId);
}

async function expectLinkBlocked(
  flow: ReturnType<typeof createPartySetupWizard>,
  challengeParty: ReturnType<typeof vi.fn>,
  reason: string,
) {
  expect(flow.getSnapshot()).toMatchObject({ canLink: false, partyIdIssue: reason });
  await flow.link();
  expect(flow.getSnapshot().error).toBe(flow.getSnapshot().partyIdIssue);
  expect(challengeParty).not.toHaveBeenCalled();
}

function createSnapConnection() {
  return createWalletConnection('trader', () => createFakeSnapWallet());
}

beforeEach(openNewTab);
afterEach(() => {
  for (const flow of openWizards) flow.dispose();
  openWizards.clear();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('party onboarding through a CIP-0103 wallet', () => {
  it('prepares the approved trader before opening the configured Gateway and lets the trader retry a failed setup', async () => {
    const { createWizard, provider, ensureWalletUser } = setup();
    const flow = createWizard();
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
    const { createWizard, provider, ensureWalletUser } = setup();
    const prepared = delayNext(ensureWalletUser);
    const flow = createWizard();
    flow.chooseIntent('create');
    const connecting = flow.connect('cip103');
    await waitForCalls(ensureWalletUser);
    const signal = ensureWalletUser.mock.calls[0]?.[0]?.signal;
    flow.goBack();
    expect(signal?.aborted).toBe(true);
    prepared.resolve({ userId: 'trader-oidc-sub' });
    await connecting;
    expect(provider.connect).not.toHaveBeenCalled();
  });

  it('connects only the extension picked by the trader and accepts a different wallet on the next attempt', async () => {
    const { createWizard, provider } = setup();
    const flow = createWizard();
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
    vi.mocked(createExtensionWallet).mockReturnValueOnce(provider);
    await flow.connect('cip103');
    expect(createExtensionWallet).toHaveBeenCalledExactlyOnceWith('second-target');
    expect(createGatewayWallet).not.toHaveBeenCalled();
    expect(flow.getSnapshot()).toMatchObject({ phase: 'party', accounts: [partyA, partyB] });
  });

  it('aborts the picker on Back and closes a late gateway selection without connecting it', async () => {
    const { createWizard, provider } = setup();
    const flow = createWizard();
    flow.chooseIntent('create');
    const picked = delayNext(vi.mocked(pickCip103Wallet));
    const pending = flow.connect('cip103');
    const signal = vi.mocked(pickCip103Wallet).mock.lastCall?.[1];
    flow.goBack();
    picked.resolve(createGatewayChoice(gateway));
    await pending;
    expect(signal?.aborted).toBe(true);
    expect(closePickerWindow).toHaveBeenCalled();
    expect(provider.connect).not.toHaveBeenCalled();
    expect(flow.getSnapshot().phase).toBe('wallet');
  });

  it('returns directly from the manual creation offer to link an explicitly selected party on the approved request', async () => {
    const { createWizard, provider, onboarding, confirmPartyChallenge, ensureWalletUser } = setup();
    const { openCreation, ...manual } = provider;
    vi.mocked(createGatewayWallet).mockReturnValue(manual);
    const flow = createWizard();
    flow.chooseIntent('create');
    vi.mocked(pickCip103Wallet).mockResolvedValueOnce(createGatewayChoice('https://another.example/api/v0/dapp'));
    await flow.connect('cip103');
    expect(flow.getSnapshot()).toMatchObject({ phase: 'wallet', offerManualCreation: true });
    expect(ensureWalletUser).not.toHaveBeenCalled();
    expect(openCreation).not.toHaveBeenCalled();
    flow.goBack();
    expect(flow.getSnapshot().phase).toBe('intent');
    flow.chooseIntent('existing');
    await flow.connect('snap');
    expect(flow.getSnapshot()).toMatchObject({ phase: 'wallet', error: null });
    await flow.connect('cip103');
    expect(flow.getSnapshot()).toMatchObject({ phase: 'party', accounts: [partyA, partyB], partyId: '' });
    expect(ensureWalletUser).not.toHaveBeenCalled();
    flow.chooseParty(partyA);
    await flow.link();
    expect(confirmPartyChallenge).toHaveBeenCalledExactlyOnceWith(
      onboarding.id,
      { preparationId: getPreparationIdFor(partyA) },
      expect.anything(),
    );
  });

  it('asks for a new intent after reloading a registration conflict and allows CIP-0103 creation', async () => {
    const { createWizard, onboarding, provider } = setup();
    const first = createWizard();
    first.chooseIntent('create');
    first.dispose();

    onboarding.status = 'PARTY_CONFLICT';
    const snap = createSnapConnection();
    const connectSnap = vi.spyOn(snap, 'connectSnap');
    const reloaded = createWizard('trader', 'request', snap);
    expect(reloaded.getSnapshot()).toMatchObject({ phase: 'intent', intent: null });
    reloaded.chooseIntent('create');
    expect(reloaded.getSnapshot().options.some((option) => option.id === 'snap' && !option.disabledReason)).toBe(false);
    await reloaded.connect('snap');
    expect(connectSnap).not.toHaveBeenCalled();
    await reloaded.connect('cip103');
    expect(reloaded.getSnapshot().phase).toBe('party');
    expect(provider.connect).toHaveBeenCalledExactlyOnceWith({ userId: 'trader-oidc-sub', openForm: true });
    expect(provider.openCreation).not.toHaveBeenCalled();
  });

  it('leaves Snap when a conflict arrives and lets the trader link an existing CIP-0103 party', async () => {
    const { createWizard, onboarding, confirmPartyChallenge } = setup();
    const snap = createSnapConnection();
    const connectSnap = vi.spyOn(snap, 'connectSnap');
    const flow = createWizard('trader', 'request', snap);
    flow.chooseIntent('create');
    await flow.connect('snap');
    expect(flow.getSnapshot().phase).toBe('snap');
    const conflict = { ...onboarding, status: 'PARTY_CONFLICT' as const };
    flow.syncOnboarding(conflict);
    expect(flow.getSnapshot()).toMatchObject({ phase: 'intent', intent: null });
    expect(snap.getSnapshot().snapSession).toBeNull();
    flow.chooseIntent('create');
    expect(flow.getSnapshot().options.some((option) => option.id === 'snap' && !option.disabledReason)).toBe(false);
    await flow.connect('snap');
    expect(connectSnap).toHaveBeenCalledOnce();
    flow.goBack();
    flow.chooseIntent('existing');
    flow.syncOnboarding({ ...conflict });
    expect(flow.getSnapshot()).toMatchObject({ phase: 'wallet', intent: 'existing' });
    await flow.connect('cip103');
    flow.chooseParty(partyA);
    await flow.link();
    expect(confirmPartyChallenge).toHaveBeenCalledExactlyOnceWith(
      onboarding.id,
      { preparationId: getPreparationIdFor(partyA) },
      expect.anything(),
    );
  });

  it('reopens creation only on request after reload, then validates the full Party ID and current primary', async () => {
    const { createWizard, provider, listAccounts, handlers, challengeParty } = setup();
    const first = createWizard();
    first.chooseIntent('create');
    await first.connect('cip103');
    await first.startCreation();
    await first.startCreation();
    handlers.changed();
    first.dispose();
    const flow = createWizard();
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
    expect(provider.openCreation).not.toHaveBeenCalled();
    await flow.reopenCreation();
    expect(provider.openCreation).toHaveBeenCalledOnce();
    flow.chooseParty('sam');
    await expectLinkBlocked(flow, challengeParty, 'Enter the full Party ID, including the namespace after ::.');
    flow.chooseParty(partyB);
    await expectLinkBlocked(flow, challengeParty, primaryRequired);
    listAccounts.mockResolvedValue([{ partyId: partyA }, { partyId: partyB, primary: true }]);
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
    const { linkExisting, provider, challengeParty } = setup([{ partyId: partyB, disabled: true }]);
    provider.requiresPrimary = false;
    const flow = await linkExisting(partyB);
    await expectLinkBlocked(flow, challengeParty, 'Your wallet has disabled this party.');
    flow.chooseParty(partyA);
    expect(flow.getSnapshot().canLink).toBe(true);
    const linking = flow.link();
    expect(flow.getSnapshot().canLink).toBe(false);
    await linking;
    expect(provider.approvePing).toHaveBeenCalledOnce();
  });

  it('recovers an uncertain send after reload without another wallet connection', async () => {
    const {
      createWizard,
      sendUnconfirmedPing,
      provider,
      confirmPartyChallenge,
      onboarding,
      onChanged,
      challengeParty,
    } = setup(onlyPartyB);
    const stored = vi.spyOn(window.sessionStorage, 'setItem');
    const first = await sendUnconfirmedPing(partyB, 'Wallet closed');
    expect(first.getSnapshot().submitted).toBe(true);
    expect(stored.mock.calls.some(([, value]) => value.includes(challenge.challenge))).toBe(false);
    first.dispose();

    confirmPartyChallenge.mockRejectedValueOnce(createProblem('PARTY_PROOF_PENDING'));
    const flow = createWizard();
    await vi.waitFor(() => {
      expect(confirmPartyChallenge).toHaveBeenCalledExactlyOnceWith(
        'request',
        { preparationId: getPreparationIdFor(partyB) },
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
    expect(onboarding.verifiedPartyId).toBe(partyB);
  });

  it('picks up the server candidate from an idle tab and confirms the delayed Ping without another gesture or wallet', async () => {
    const { createWizard, onboarding, confirmPartyChallenge, challengeParty, provider } = setup();
    confirmPartyChallenge.mockRejectedValueOnce(createProblem('PARTY_PROOF_PENDING'));
    const flow = createWizard();
    onboarding.pendingPartyChallenge = challengeFor(partyB);
    vi.useFakeTimers();
    flow.syncOnboarding({ ...onboarding, accountId: 'other-trader' });
    flow.syncOnboarding({ ...onboarding, id: 'another-request' });
    expect(flow.getSnapshot().phase).toBe('intent');
    flow.syncOnboarding(onboarding);
    flow.syncOnboarding(onboarding);
    await vi.waitFor(() => {
      expect(confirmPartyChallenge).toHaveBeenCalledExactlyOnceWith(
        'request',
        { preparationId: getPreparationIdFor(partyB) },
        expect.anything(),
      );
      expect(flow.getSnapshot()).toMatchObject({ phase: 'party', partyId: partyB, submitted: true, busy: false });
    });
    expect(onboarding.verifiedPartyId).toBeNull();
    expect(challengeParty).not.toHaveBeenCalled();
    expect(provider.connect).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2500);
    expect(onboarding.verifiedPartyId).toBe(partyB);
    expect(provider.approvePing).not.toHaveBeenCalled();
  });

  it('asks the venue before reauthorizing and skips the wallet if the original Ping arrived', async () => {
    const { sendUnconfirmedPing, provider, challengeParty, confirmPartyChallenge, onboarding } = setup(onlyPartyB);
    const flow = await sendUnconfirmedPing(partyB, 'Connection lost');
    await flow.authorizeAgain();
    expect(confirmPartyChallenge).toHaveBeenCalledExactlyOnceWith(
      'request',
      { preparationId: getPreparationIdFor(partyB) },
      expect.anything(),
    );
    expect(challengeParty).toHaveBeenCalledOnce();
    expect(provider.approvePing).toHaveBeenCalledOnce();
    expect(onboarding.verifiedPartyId).toBe(partyB);
  });

  it('keeps checking Canton after a slow reauthorization request fails', async () => {
    const { sendUnconfirmedPing, challengeParty, confirmPartyChallenge, provider, onboarding } = setup(onlyPartyB);
    const flow = await sendUnconfirmedPing(partyB, 'Connection lost');
    vi.useFakeTimers();
    confirmPartyChallenge.mockRejectedValueOnce(createProblem('PARTY_PROOF_PENDING'));
    const approval = delayNext(provider.approvePing);
    const retry = flow.authorizeAgain();
    await waitForCalls(provider.approvePing, 2);
    await vi.advanceTimersByTimeAsync(2500);
    approval.reject(new Error('Gateway unavailable'));
    await retry;
    await vi.advanceTimersByTimeAsync(2500);
    expect(onboarding.verifiedPartyId).toBe(partyB);
    expect(challengeParty).toHaveBeenCalledOnce();
    expect(provider.approvePing).toHaveBeenCalledTimes(2);
  });

  it('ignores a pending confirmation from the wallet session the trader just left', async () => {
    const { sendUnconfirmedPing, confirmPartyChallenge, challengeParty, provider } = setup(onlyPartyB);
    const flow = await sendUnconfirmedPing(partyB, 'Connection lost');
    const proof = delayNext(confirmPartyChallenge);
    const retry = flow.authorizeAgain();
    expect(provider.reserve).toHaveBeenCalledTimes(2);
    expect(provider.release).toHaveBeenCalledOnce();
    await waitForCalls(confirmPartyChallenge);
    flow.goBack();
    proof.reject(createProblem('PARTY_PROOF_PENDING'));
    await retry;
    expect(flow.getSnapshot()).toMatchObject({ phase: 'wallet', error: null });
    expect(provider.release).toHaveBeenCalledTimes(2);
    expect(challengeParty).toHaveBeenCalledOnce();
    expect(provider.approvePing).toHaveBeenCalledOnce();
  });

  it('reuses the original Ping command on an explicit reauthorization after an uncertain send', async () => {
    const { sendUnconfirmedPing, provider, confirmPartyChallenge, challengeParty } = setup(onlyPartyB);
    const flow = await sendUnconfirmedPing(partyB, 'Connection lost');
    confirmPartyChallenge.mockRejectedValueOnce(createProblem('PARTY_PROOF_PENDING'));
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
    const { createWizard, onboarding, provider, challengeParty, confirmPartyChallenge } = setup();
    onboarding.pendingPartyChallenge = challengeFor(partyA);
    confirmPartyChallenge.mockRejectedValue(createProblem('PARTY_PROOF_PENDING'));
    openNewTab();
    const flow = createWizard();
    await vi.waitFor(() => {
      expect(confirmPartyChallenge).toHaveBeenCalledExactlyOnceWith(
        'request',
        { preparationId: getPreparationIdFor(partyA) },
        expect.anything(),
      );
      expect(flow.getSnapshot()).toMatchObject({ phase: 'party', busy: false, submitted: true, partyId: partyA });
    });
    await flow.authorizeAgain();
    expect(flow.getSnapshot()).toMatchObject({ phase: 'wallet', intent: 'existing' });
    expect(provider.connect).not.toHaveBeenCalled();
    const otherUrl = 'https://another.example/api/v0/dapp';
    vi.mocked(pickCip103Wallet).mockResolvedValueOnce(createGatewayChoice(otherUrl));
    await flow.connect('cip103');
    expect(createGatewayWallet).toHaveBeenCalledWith(otherUrl, gateway, pickerWindow);
    expect(flow.getSnapshot()).toMatchObject({ phase: 'party', submitted: true, partyId: partyA });
    expect(challengeParty).not.toHaveBeenCalled();
    expect(provider.approvePing).not.toHaveBeenCalled();
    await flow.authorizeAgain();
    expect(challengeParty).not.toHaveBeenCalled();
    expect(provider.approvePing).toHaveBeenCalledOnce();
    expect(onboarding.verifiedPartyId).toBeNull();
    flow.dispose();
    expect(createWizard().getSnapshot().gatewayUrl).toBe(otherUrl);
  });

  it('releases a replaced candidate when another tab has challenged a different full Party ID', async () => {
    const { sendUnconfirmedPing, onboarding, provider } = setup();
    const first = await sendUnconfirmedPing(partyA, 'Wallet closed');
    onboarding.pendingPartyChallenge = challengeFor(partyB);
    await first.link();
    expect(first.getSnapshot().submitted).toBe(false);
    expect(onboarding.verifiedPartyId).toBeNull();
    expect(onboarding.pendingPartyChallenge.partyId).toBe(partyB);
    expect(provider.approvePing).toHaveBeenCalledOnce();
    first.chooseParty(partyB);
    expect(first.getSnapshot().partyId).toBe(partyB);
  });

  it('allows retry after explicit wallet cancellation, then releases a spent challenge when the venue confirms expiry', async () => {
    vi.useFakeTimers();
    const { linkExisting, provider, confirmPartyChallenge, onboarding } = setup(onlyPartyB);
    const flow = await linkExisting(partyB);
    provider.approvePing.mockRejectedValueOnce(Object.assign(new Error('Cancelled'), { code: 4001 }));
    await flow.link();
    expect(flow.getSnapshot()).toMatchObject({ submitted: false, error: 'Cancelled' });
    await vi.advanceTimersByTimeAsync(5000);
    expect(confirmPartyChallenge).not.toHaveBeenCalled();
    expect(provider.approvePing).toHaveBeenCalledOnce();
    confirmPartyChallenge.mockImplementationOnce(() => {
      onboarding.pendingPartyChallenge = null;
      return Promise.reject(createProblem('PARTY_CHALLENGE_EXPIRED', 'expired'));
    });
    await flow.link();
    expect(flow.getSnapshot()).toMatchObject({ submitted: false, error: 'expired' });
    await flow.link();
    const submissions = provider.approvePing.mock.calls.map(([params]) => params.preparationId);
    expect(submissions).toHaveLength(3);
    expect(submissions[2]).not.toBe(submissions[1]);
    expect(onboarding.verifiedPartyId).toBe(partyB);
    expect(flow.getSnapshot().submitted).toBe(false);
  });

  it('reconnects and renews an expired venue challenge only after the trader chooses Link', async () => {
    const { createWizard, onboarding, confirmPartyChallenge, challengeParty, provider } = setup(onlyPartyB);
    onboarding.pendingPartyChallenge = challengeFor(partyB);
    confirmPartyChallenge.mockImplementationOnce(() => {
      onboarding.pendingPartyChallenge = null;
      return Promise.reject(createProblem('PARTY_CHALLENGE_EXPIRED'));
    });
    const flow = createWizard();
    await expect.poll(flow.getSnapshot).toMatchObject({ submitted: false, busy: false });
    expect(challengeParty).not.toHaveBeenCalled();
    expect(provider.approvePing).not.toHaveBeenCalled();
    await chooseExistingParty(flow, partyB);
    expect(onboarding.verifiedPartyId).toBeNull();
    await flow.link();
    expect(challengeParty).toHaveBeenCalledExactlyOnceWith('request', { partyId: partyB });
    expect(onboarding.verifiedPartyId).toBe(partyB);
  });

  it('unlocks the full ID when another trader already linked this party', async () => {
    const { linkExisting, provider, confirmPartyChallenge } = setup(onlyPartyB);
    const flow = await linkExisting(partyB);
    confirmPartyChallenge.mockRejectedValueOnce(createProblem('PARTY_ALREADY_LINKED'));
    await flow.link();
    expect(flow.getSnapshot().submitted).toBe(false);
    flow.chooseParty(partyA);
    expect(flow.getSnapshot().partyId).toBe(partyA);
    expect(provider.approvePing).toHaveBeenCalledOnce();
  });

  it('reconciles an uncertain authorization for the same party across an explicit change of gateway and intent', async () => {
    const { createWizard, provider, confirmPartyChallenge } = setup(onlyPartyB);
    const flow = createWizard();
    flow.chooseIntent('create');
    await flow.connect('cip103');
    await flow.startCreation();
    flow.chooseParty(partyB);
    provider.approvePing.mockRejectedValueOnce(new Error('Connection lost'));
    await flow.link();
    flow.goBack();
    flow.goBack();
    flow.chooseIntent('existing');
    vi.mocked(pickCip103Wallet).mockResolvedValueOnce(createGatewayChoice('https://another.example/api/v0/dapp'));
    await flow.connect('cip103');
    flow.chooseParty(partyB);
    await flow.link();
    expect(confirmPartyChallenge).toHaveBeenCalledWith(
      'request',
      { preparationId: getPreparationIdFor(partyB) },
      expect.anything(),
    );
    expect(provider.approvePing).toHaveBeenCalledOnce();
  });

  it('links a remote party through the existing proof flow without creating or provisioning a party', async () => {
    const {
      linkExisting,
      onboarding,
      provider,
      listAccounts,
      challengeParty,
      confirmPartyChallenge,
      ensureWalletUser,
    } = setup();
    const flow = await linkExisting(partyA);
    const detail = 'Ask your node operator to vet the missing packages. Then link the party again.';
    challengeParty.mockRejectedValueOnce(createProblem('PARTY_PACKAGES_MISSING', detail));
    await flow.link();
    expect(flow.getSnapshot()).toMatchObject({ phase: 'party', submitted: false, error: detail });
    expect(provider.approvePing).not.toHaveBeenCalled();
    expect(confirmPartyChallenge).not.toHaveBeenCalled();
    listAccounts.mockResolvedValue(onlyPartyB);
    await flow.refreshAccounts();
    flow.chooseParty(partyB);
    await flow.link();
    expect(challengeParty).toHaveBeenLastCalledWith(onboarding.id, { partyId: partyB });
    expect(provider.approvePing).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ partyId: partyB }),
      expect.any(Function),
      undefined,
    );
    expect(onboarding.verifiedPartyId).toBe(partyB);
    expect(provider.connect).toHaveBeenCalledExactlyOnceWith();
    expect(ensureWalletUser).not.toHaveBeenCalled();
    expect(provider.openCreation).not.toHaveBeenCalled();
  });

  it.each([
    ['a different candidate, even when the names match', { partyId: partyB }, 'another party'],
    ['another template', { templateId: 'b'.repeat(64) + ':Canton.Internal.Ping:Ping' }, 'another template'],
  ])('never submits a challenge for %s', async (_name, change, error) => {
    const { linkExisting, onboarding, provider, challengeParty, confirmPartyChallenge } = setup();
    challengeParty.mockResolvedValueOnce({ ...challengeFor(partyA), ...change });
    const flow = await linkExisting(partyA);
    await flow.link();
    expect(flow.getSnapshot().error).toContain(error);
    expect(provider.approvePing).not.toHaveBeenCalled();
    expect(confirmPartyChallenge).not.toHaveBeenCalled();
    expect(onboarding.verifiedPartyId).toBeNull();
  });

  it('does not reauthorize a challenge replaced in another tab for the same party', async () => {
    const { sendUnconfirmedPing, onboarding, provider, challengeParty, confirmPartyChallenge } = setup();
    const flow = await sendUnconfirmedPing(partyA, 'Wallet closed');
    const replacement = { ...challengeFor(partyA), preparationId: getPreparationIdFor(partyA, 2) };
    onboarding.pendingPartyChallenge = replacement;
    await flow.authorizeAgain();
    expect(confirmPartyChallenge).toHaveBeenCalledExactlyOnceWith(
      'request',
      { preparationId: getPreparationIdFor(partyA) },
      expect.anything(),
    );
    expect(challengeParty).toHaveBeenCalledExactlyOnceWith('request', { partyId: partyA });
    expect(provider.approvePing).toHaveBeenCalledOnce();
    expect(onboarding.pendingPartyChallenge).toBe(replacement);
    expect(onboarding.verifiedPartyId).toBeNull();
  });

  it('rereads the signer after the venue returns the challenge', async () => {
    const { linkExisting, provider, listAccounts, challengeParty } = setup(onlyPartyB);
    const flow = await linkExisting(partyB);
    challengeParty.mockImplementation(() => {
      listAccounts.mockResolvedValue([{ partyId: partyA, primary: true }, { partyId: partyB }]);
      return Promise.resolve(challenge);
    });
    await flow.link();
    expect(flow.getSnapshot()).toMatchObject({ canLink: false, partyIdIssue: primaryRequired });
    expect(provider.approvePing).not.toHaveBeenCalled();
  });

  it('asks for a fresh challenge before signing if the current one expired during the wallet account read', async () => {
    vi.useFakeTimers();
    const { linkExisting, listAccounts, provider, challengeParty, confirmPartyChallenge } = setup(onlyPartyB);
    const flow = await linkExisting(partyB);
    const expiresAt = new Date(Date.now() + 5000);
    challengeParty.mockResolvedValueOnce({ ...challenge, expiresAt: expiresAt.toISOString() });
    listAccounts.mockImplementationOnce(() => {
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
    expect(flow.getSnapshot().phase).toBe('verified');
  });

  it('keeps a connected wallet when the initial account read fails after a newer wallet report', async () => {
    const { createWizard, listAccounts, handlers, provider } = setup(onlyPartyB);
    const firstRead = delayNext(listAccounts);
    const flow = createWizard();
    flow.chooseIntent('existing');
    const connecting = flow.connect('cip103');
    await waitForCalls(listAccounts);
    handlers.changed();
    await expect.poll(() => flow.getSnapshot().accounts).toEqual([partyB]);
    firstRead.reject(new Error('An older wallet request timed out'));
    await connecting;
    expect(flow.getSnapshot()).toMatchObject({ phase: 'party', accounts: [partyB], error: null });
    expect(provider.dispose).not.toHaveBeenCalled();
    listAccounts.mockRejectedValueOnce(new Error('The current wallet read failed'));
    await flow.refreshAccounts();
    expect(flow.getSnapshot().error).toBe('The current wallet read failed');
  });

  it('never submits with a stale primary when a newer wallet report wins the race', async () => {
    const { linkExisting, listAccounts, handlers, provider } = setup(onlyPartyB);
    const flow = await linkExisting(partyB);
    const stale = delayNext(listAccounts);
    const linking = flow.link();
    await waitForCalls(listAccounts, 2);
    listAccounts.mockResolvedValue([{ partyId: partyA, primary: true }, { partyId: partyB }]);
    handlers.changed();
    await expect.poll(flow.getSnapshot).toMatchObject({ canLink: false, partyIdIssue: primaryRequired });
    stale.resolve(onlyPartyB);
    await linking;
    expect(provider.approvePing).not.toHaveBeenCalled();
    expect(flow.getSnapshot().error).toContain('Wallet accounts changed');
  });

  it('waits for review when a wallet event starts another account read just before signing', async () => {
    const { linkExisting, listAccounts, handlers, provider } = setup(onlyPartyB);
    const flow = await linkExisting(partyB);
    listAccounts.mockResolvedValueOnce(onlyPartyB);
    const walletReport = delayNext(listAccounts);
    const stop = flow.subscribe(() => {
      if (listAccounts.mock.calls.length !== 2) return;
      stop();
      handlers.changed();
    });
    await flow.link();
    expect(listAccounts).toHaveBeenCalledTimes(3);
    expect(provider.approvePing).not.toHaveBeenCalled();
    expect(flow.getSnapshot().error).toContain('Wallet accounts changed');
    walletReport.resolve([{ partyId: partyA, primary: true }]);
    await expect.poll(flow.getSnapshot).toMatchObject({ canLink: false, partyIdIssue: primaryRequired });
  });

  it('disconnects the shared MetaMask session when leaving Snap to select CIP-0103', async () => {
    const { createWizard } = setup();
    const snap = createSnapConnection();
    const flow = createWizard('trader', 'request', snap);
    flow.chooseIntent('create');
    await flow.connect('snap');
    const session = flow.getSnapshot().snapSession;
    expect(session?.isCurrent()).toBe(true);
    flow.goBack();
    await flow.connect('cip103');
    expect(session?.isCurrent()).toBe(false);
    expect(snap.getSnapshot().snapSession).toBeNull();
  });

  it('releases a declined proof and ignores a stale rejection from the previous approval', async () => {
    vi.useFakeTimers();
    const { linkExisting, provider, confirmPartyChallenge, onChanged, onboarding } = setup(onlyPartyB);
    confirmPartyChallenge.mockRejectedValue(createProblem('PARTY_PROOF_PENDING', 'pending'));
    const flow = await linkExisting(partyB);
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
    confirmPartyChallenge.mockResolvedValueOnce(onboarding);
    await flow.link();
    expect(onChanged).toHaveBeenCalledOnce();
    expect(provider.approvePing).toHaveBeenCalledTimes(2);
  });

  it('confirms a Ping in the same tab after an uncertain wallet send without another signature', async () => {
    vi.useFakeTimers();
    const { sendUnconfirmedPing, provider, onboarding, confirmPartyChallenge, onChanged } = setup(onlyPartyB);
    confirmPartyChallenge.mockRejectedValueOnce(createProblem('PARTY_PROOF_PENDING'));
    const flow = await sendUnconfirmedPing(partyB, 'Connection lost');
    await vi.advanceTimersToNextTimerAsync();
    expect(confirmPartyChallenge).toHaveBeenCalledExactlyOnceWith(
      onboarding.id,
      { preparationId: getPreparationIdFor(partyB) },
      expect.anything(),
    );
    expect(flow.getSnapshot()).toMatchObject({ submitted: true, error: 'Connection lost' });
    await vi.advanceTimersToNextTimerAsync();
    expect(onboarding.verifiedPartyId).toBe(partyB);
    expect(onChanged).toHaveBeenCalledOnce();
    expect(provider.approvePing).toHaveBeenCalledOnce();
  });

  it('confirms the Ping even if the wallet never reports that approval finished', async () => {
    vi.useFakeTimers();
    const { linkExisting, confirmPartyChallenge, onChanged, provider } = setup(onlyPartyB);
    const flow = await linkExisting(partyB);
    const approval = delayNext(provider.approvePing);
    const action = flow.link();
    await waitForCalls(provider.approvePing);
    expect(flow.getSnapshot()).toMatchObject({ submitted: true, busy: true });

    await vi.advanceTimersByTimeAsync(2500);

    expect(flow.getSnapshot()).toMatchObject({ phase: 'verified', partyId: partyB, busy: false });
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
    const { createWizard, provider } = setup(onlyPartyB);
    const shared = createSnapConnection();
    const flow = createWizard('trader', 'request', shared);
    await chooseExistingParty(flow, partyB);
    await flow.link();

    expect(flow.getSnapshot()).toMatchObject({ phase: 'verified', partyId: partyB });
    expect(shared.getSnapshot().cip103Wallet).toBe(provider);
    expect(provider.dispose).not.toHaveBeenCalled();
    shared.dispose();
  });

  it('closes a wallet that still owes its Ping reply instead of handing it to the shared connection', async () => {
    vi.useFakeTimers();
    const { createWizard, provider } = setup(onlyPartyB);
    const shared = createSnapConnection();
    const flow = createWizard('trader', 'request', shared);
    await chooseExistingParty(flow, partyB);
    const approval = delayNext(provider.approvePing);
    const action = flow.link();
    await waitForCalls(provider.approvePing);

    // The venue confirms the Ping before the wallet reports that the approval finished.
    await vi.advanceTimersByTimeAsync(2500);
    expect(flow.getSnapshot()).toMatchObject({ phase: 'verified', partyId: partyB });
    expect(shared.getSnapshot().cip103Wallet).toBeNull();
    expect(provider.dispose).toHaveBeenCalledOnce();

    approval.resolve(undefined);
    await action;
    expect(shared.getSnapshot().cip103Wallet).toBeNull();
    shared.dispose();
  });

  it('recovers from network and HTTP outages by retrying only the same proof check', async () => {
    vi.useFakeTimers();
    const { linkExisting, confirmPartyChallenge, challengeParty, provider, onboarding } = setup(onlyPartyB);
    const flow = await linkExisting(partyB);
    confirmPartyChallenge
      .mockRejectedValueOnce(createProblem('PARTY_PROOF_PENDING'))
      .mockRejectedValueOnce(new DexClientError('network', 'Network unavailable'))
      .mockRejectedValueOnce(new DexClientError('http', 'Canton unavailable', { status: 503 }))
      .mockRejectedValueOnce(createProblem('PARTY_PROOF_PENDING'));
    await flow.link();
    await vi.advanceTimersToNextTimerAsync();
    expect(flow.getSnapshot()).toMatchObject({ busy: false, submitted: true, error: 'Network unavailable' });
    await vi.advanceTimersToNextTimerAsync();
    expect(flow.getSnapshot().error).toBe('Canton unavailable');
    await vi.advanceTimersToNextTimerAsync();
    expect(flow.getSnapshot()).toMatchObject({ busy: false, submitted: true, error: null });
    await vi.advanceTimersToNextTimerAsync();
    expect(flow.getSnapshot()).toMatchObject({ phase: 'verified', partyId: partyB });
    expect(confirmPartyChallenge.mock.calls.map(([id, input]) => [id, input.preparationId])).toEqual(
      Array.from({ length: 5 }, () => [onboarding.id, getPreparationIdFor(partyB)]),
    );
    expect(challengeParty).toHaveBeenCalledOnce();
    expect(provider.approvePing).toHaveBeenCalledOnce();
  });

  it('keeps checking across a prolonged HTTP outage at a capped interval without opening the wallet again', async () => {
    vi.useFakeTimers();
    const { linkExisting, confirmPartyChallenge, provider, onboarding } = setup(onlyPartyB);
    const flow = await linkExisting(partyB);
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
    confirmPartyChallenge.mockResolvedValueOnce({
      ...onboarding,
      pendingPartyChallenge: null,
      verifiedPartyId: partyB,
    });
    await vi.advanceTimersToNextTimerAsync();
    expect(flow.getSnapshot().phase).toBe('verified');
    expect(provider.approvePing).toHaveBeenCalledOnce();
  });

  it('shows a permanent HTTP error and leaves confirmation available without automatic retries', async () => {
    vi.useFakeTimers();
    const { linkExisting, confirmPartyChallenge, provider, onboarding } = setup(onlyPartyB);
    const flow = await linkExisting(partyB);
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
    confirmPartyChallenge.mockResolvedValueOnce({
      ...onboarding,
      pendingPartyChallenge: null,
      verifiedPartyId: partyB,
    });
    await flow.link();
    expect(flow.getSnapshot().phase).toBe('verified');
    expect(provider.approvePing).toHaveBeenCalledOnce();
  });

  it('invalidates a challenge on disconnect before it reaches a wallet', async () => {
    const { linkExisting, provider, handlers, challengeParty } = setup(onlyPartyB);
    const flow = await linkExisting(partyB);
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
  });

  it.each([
    ['a different trader', 'other', 'request'],
    ['a different request', 'trader', 'other-request'],
  ] as const)('keeps an invalidated challenge from %s', async (_case, identity, onboarding) => {
    const { createWizard, linkExisting, handlers, challengeParty } = setup(onlyPartyB);
    const flow = await linkExisting(partyB);
    const answer = Promise.withResolvers<PartyChallenge>();
    challengeParty.mockReturnValue(answer.promise);
    const linking = flow.link();
    await waitForCalls(challengeParty);
    handlers.disconnected();
    answer.resolve(challenge);
    await linking;
    flow.dispose();
    const fresh = createWizard(identity, onboarding);
    expect(fresh.getSnapshot().phase).toBe('intent');
    fresh.chooseIntent('existing');
    await fresh.connect('cip103');
    expect(fresh.getSnapshot().partyId).toBe('');
  });

  it('shows the reason the wallet gives for ending the session and a default one otherwise', async () => {
    const { linkExisting, handlers } = setup(onlyPartyB);
    const flow = await linkExisting(partyB);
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
    const { sendUnconfirmedPing, confirmPartyChallenge, provider, onboarding, onChanged } = setup();
    provider.requiresPrimary = false;
    const flow = await sendUnconfirmedPing(partyA, 'Connection lost');
    const oldProof = delayNext(confirmPartyChallenge);
    const newProof = delayNext(confirmPartyChallenge);
    const oldCheck = flow.link();
    await waitForCalls(confirmPartyChallenge);
    const oldSignal = confirmPartyChallenge.mock.calls[0]?.[2]?.signal;
    await flow.changeParty();
    expect(oldSignal?.aborted).toBe(true);
    expect(flow.getSnapshot()).toMatchObject({ phase: 'party', partyId: '', submitted: false, checkingProof: false });
    expect(provider.dispose).not.toHaveBeenCalled();

    flow.chooseParty(partyB);
    const newCheck = flow.link();
    await waitForCalls(confirmPartyChallenge, 2);
    expect(confirmPartyChallenge.mock.calls.map(([, input]) => input.preparationId)).toEqual([
      getPreparationIdFor(partyA),
      getPreparationIdFor(partyB),
    ]);
    oldProof.resolve({ ...onboarding, pendingPartyChallenge: null, verifiedPartyId: partyA });
    await oldCheck;
    expect(onChanged).toHaveBeenCalledOnce();
    expect(flow.getSnapshot()).toMatchObject({ phase: 'party', partyId: partyB, submitted: true, checkingProof: true });
    newProof.resolve({ ...onboarding, pendingPartyChallenge: null, verifiedPartyId: partyB });
    await newCheck;
    expect(flow.getSnapshot()).toMatchObject({ phase: 'verified', partyId: partyB });
    expect(onChanged).toHaveBeenCalledTimes(2);
    expect(provider.connect).toHaveBeenCalledOnce();
  });

  it('returns to the existing-wallet selector when abandoning a recovered party without a wallet', async () => {
    const { createWizard, onboarding, confirmPartyChallenge, provider, onChanged } = setup();
    onboarding.pendingPartyChallenge = challengeFor(partyA);
    const response = delayNext(confirmPartyChallenge);
    const flow = createWizard();
    const checking = flow.link();
    await waitForCalls(confirmPartyChallenge);
    await flow.changeParty();
    expect(confirmPartyChallenge.mock.calls[0]?.[2]?.signal?.aborted).toBe(true);
    expect(flow.getSnapshot()).toMatchObject({ phase: 'wallet', intent: 'existing', submitted: false, partyId: '' });
    response.resolve({ ...onboarding, pendingPartyChallenge: null, verifiedPartyId: partyA });
    await checking;
    await flow.connect('cip103');
    expect(flow.getSnapshot()).toMatchObject({ phase: 'party', partyId: '', submitted: false });
    expect(provider.approvePing).not.toHaveBeenCalled();
    expect(onChanged).toHaveBeenCalledOnce();
  });

  it('respects a dismissed party after reload and ignores its stale onboarding while replacing it', async () => {
    const {
      sendUnconfirmedPing,
      createWizard,
      onboarding,
      provider,
      listAccounts,
      confirmPartyChallenge,
      challengeParty,
    } = setup();
    const first = await sendUnconfirmedPing(partyA, 'Connection lost');
    const stale = { ...onboarding };
    await first.changeParty();
    first.dispose();

    Object.assign(onboarding, stale);
    const next = createWizard();
    await Promise.resolve();
    expect(confirmPartyChallenge).not.toHaveBeenCalled();
    expect(next.getSnapshot()).toMatchObject({ phase: 'wallet', submitted: false });
    listAccounts.mockResolvedValue(onlyPartyB);
    await next.connect('cip103');
    next.chooseParty(partyB);
    const replacement = delayNext(challengeParty);
    const link = next.link();
    next.syncOnboarding({ ...stale, pendingPartyChallenge: null });
    next.syncOnboarding(stale);
    expect(next.getSnapshot()).toMatchObject({ phase: 'party', partyId: partyB, submitted: false });
    expect(confirmPartyChallenge).not.toHaveBeenCalled();
    onboarding.pendingPartyChallenge = challengeFor(partyB);
    replacement.resolve({ ...challenge, partyId: partyB });
    await link;
    expect(next.getSnapshot()).toMatchObject({ phase: 'verified', partyId: partyB });
    expect(confirmPartyChallenge.mock.calls.map(([, input]) => input.preparationId)).toEqual([
      getPreparationIdFor(partyB),
    ]);
    expect(provider.approvePing).toHaveBeenCalledTimes(2);
  });

  it('asks for a new proof if the trader explicitly links the discarded party again', async () => {
    const { sendUnconfirmedPing, provider, confirmPartyChallenge, challengeParty } = setup(onlyPartyB);
    const flow = await sendUnconfirmedPing(partyB, 'Connection lost');
    await flow.changeParty();
    flow.chooseParty(partyB);
    expect(confirmPartyChallenge).not.toHaveBeenCalled();
    await flow.link();
    expect(flow.getSnapshot()).toMatchObject({ phase: 'verified', partyId: partyB });
    expect(challengeParty).toHaveBeenCalledTimes(2);
    expect(provider.approvePing).toHaveBeenCalledTimes(2);
    expect(confirmPartyChallenge.mock.calls.map(([, input]) => input.preparationId)).toEqual([
      getPreparationIdFor(partyB, 2),
    ]);
  });

  it('shows the verified party when confirmation wins before the discard', async () => {
    const { sendUnconfirmedPing, onboarding, discardPartyChallenge, onChanged } = setup();
    const flow = await sendUnconfirmedPing(partyA, 'Connection lost');
    discardPartyChallenge.mockResolvedValueOnce({
      ...onboarding,
      pendingPartyChallenge: null,
      verifiedPartyId: partyA,
    });

    await flow.changeParty();

    expect(discardPartyChallenge.mock.calls[0]?.slice(0, 2)).toEqual([
      onboarding.id,
      { preparationId: getPreparationIdFor(partyA) },
    ]);
    expect(flow.getSnapshot()).toMatchObject({ phase: 'verified', partyId: partyA, discarding: false });
    expect(onChanged).toHaveBeenCalledOnce();
  });

  it('reconciles a lost discard response with the current onboarding', async () => {
    const { sendUnconfirmedPing, onboarding, discardPartyChallenge, loadOnboarding } = setup();
    const flow = await sendUnconfirmedPing(partyA, 'Connection lost');
    discardPartyChallenge.mockRejectedValueOnce(new DexClientError('network', 'Lost discard response'));
    loadOnboarding.mockResolvedValueOnce({ ...onboarding, pendingPartyChallenge: null });

    await flow.changeParty();

    expect(loadOnboarding.mock.calls[0]?.[0]).toBe(onboarding.id);
    expect(flow.getSnapshot()).toMatchObject({ phase: 'party', partyId: '', submitted: false, error: null });
  });

  it('closes a wallet prompt in progress when changing party and ignores its late approval', async () => {
    const { linkExisting, provider, confirmPartyChallenge, onChanged } = setup();
    provider.requiresPrimary = false;
    const flow = await linkExisting(partyA);
    const approval = delayNext(provider.approvePing);
    const first = flow.link();
    await waitForCalls(provider.approvePing);
    expect(flow.getSnapshot()).toMatchObject({ submitted: true, busy: true });
    await flow.changeParty();
    expect(provider.dispose).toHaveBeenCalledOnce();
    expect(flow.getSnapshot()).toMatchObject({ phase: 'wallet', intent: 'existing', partyId: '', busy: false });

    await flow.connect('cip103');
    flow.chooseParty(partyB);
    approval.resolve(undefined);
    await first;
    expect(confirmPartyChallenge).not.toHaveBeenCalled();
    expect(onChanged).toHaveBeenCalledOnce();
    expect(flow.getSnapshot()).toMatchObject({ phase: 'party', partyId: partyB, canLink: true });
    await flow.link();
    expect(confirmPartyChallenge.mock.calls.map(([, input]) => input.preparationId)).toEqual([
      getPreparationIdFor(partyB),
    ]);
  });

  it('shares a background Canton check with a manual check without locking the wizard or submitting again', async () => {
    vi.useFakeTimers();
    const { sendUnconfirmedPing, confirmPartyChallenge, provider, challengeParty, onboarding, onChanged } =
      setup(onlyPartyB);
    const flow = await sendUnconfirmedPing(partyB, 'Connection lost');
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
    response.resolve({ ...onboarding, pendingPartyChallenge: null, verifiedPartyId: partyB });
    await manual;
    expect(flow.getSnapshot()).toMatchObject({ phase: 'verified', checkingProof: false });
    expect(challengeParty).toHaveBeenCalledOnce();
    expect(provider.approvePing).toHaveBeenCalledOnce();
    expect(onChanged).toHaveBeenCalledOnce();
  });

  it('shows the confirmed party while waiting for refreshed onboarding data, even if a stale snapshot arrives', async () => {
    const { linkExisting, onboarding, provider, challengeParty, confirmPartyChallenge, onChanged } = setup(onlyPartyB);
    const flow = await linkExisting(partyB);
    const stale = { ...onboarding, pendingPartyChallenge: challengeFor(partyB) };
    await flow.link();
    expect(flow.getSnapshot()).toMatchObject({ phase: 'verified', partyId: partyB, canLink: false, busy: false });
    expect(onChanged).toHaveBeenCalledOnce();
    flow.syncOnboarding(stale);
    flow.chooseParty(partyA);
    await flow.link();
    await flow.authorizeAgain();
    expect(flow.getSnapshot()).toMatchObject({ phase: 'verified', partyId: partyB, checkingProof: false });
    expect(challengeParty).toHaveBeenCalledOnce();
    expect(provider.approvePing).toHaveBeenCalledOnce();
    expect(confirmPartyChallenge).toHaveBeenCalledOnce();
  });

  it('stops before the first confirmation check if the submitted wizard unmounts', async () => {
    const { linkExisting, confirmPartyChallenge, provider, onChanged } = setup(onlyPartyB);
    const flow = await linkExisting(partyB);
    flow.subscribe(() => {
      const { submitted, busy } = flow.getSnapshot();
      if (submitted && !busy) flow.dispose();
    });
    await flow.link();
    expect(provider.approvePing).toHaveBeenCalledOnce();
    expect(confirmPartyChallenge).not.toHaveBeenCalled();
    expect(onChanged).not.toHaveBeenCalled();
  });

  it.each(['goBack', 'dispose'] as const)(
    'aborts a pending proof check on %s and ignores its late response',
    async (leave) => {
      vi.useFakeTimers();
      const { sendUnconfirmedPing, onboarding, confirmPartyChallenge, onChanged, provider } = setup(onlyPartyB);
      const flow = await sendUnconfirmedPing(partyB, 'Connection lost');
      const response = delayNext(confirmPartyChallenge);
      const check = flow.link();
      await waitForCalls(confirmPartyChallenge);
      flow[leave]();
      expect(confirmPartyChallenge.mock.calls[0]?.[2]?.signal?.aborted).toBe(true);
      response.resolve({ ...onboarding, pendingPartyChallenge: null, verifiedPartyId: partyB });
      await check;
      await vi.advanceTimersByTimeAsync(5000);
      expect(onChanged).not.toHaveBeenCalled();
      expect(confirmPartyChallenge).toHaveBeenCalledOnce();
      expect(provider.approvePing).toHaveBeenCalledOnce();
    },
  );
});
