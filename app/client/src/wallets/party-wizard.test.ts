import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DexClientError } from '../client.js';
import { clientWith } from '../test-support.js';
import type { Onboarding, PartyChallenge } from '@canton-dex/shared';
import { createPartyWizard } from './party-wizard.js';
import { gatewayWallet } from './gateway.js';
import { extensionWallet } from './extensions.js';
import { selectCantonWallet } from './picker.js';
import { createWalletConnection, type WalletConnection } from './connection.js';
import { connectLinkedWallet, resumeTransaction } from './index.js';
import * as metamask from './metamask.js';
import type { PartyAccount, PartyWallet } from './party-wallet.js';

vi.mock('./gateway.js', () => ({ gatewayWallet: vi.fn() }));
vi.mock('./extensions.js', () => ({ extensionWallet: vi.fn() }));
vi.mock('./picker.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./picker.js')>()),
  selectCantonWallet: vi.fn(),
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
const challenge: PartyChallenge = {
  templateId: 'a'.repeat(64) + ':Canton.Internal.Ping:Ping',
  partyId: partyB,
  operator: 'venue::operator',
  challenge: 'Link sam for trader A (nonce)',
  synchronizerId: 'sync',
  expiresAt: '2099-01-01T00:00:00Z',
};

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
    pendingPartyId: null,
    verifiedPartyId: null,
  };
  let serial = 0;
  let current: PartyChallenge | null = null;
  const challengeParty = vi
    .spyOn(client.onboarding, 'challengeParty')
    .mockImplementation((_id, { partyId, resume }) => {
      if (resume && request.pendingPartyId !== partyId) return Promise.reject(problem('PARTY_CHALLENGE_REPLACED'));
      if (!current || request.pendingPartyId !== partyId) {
        current = {
          ...challenge,
          partyId,
          challenge: ++serial === 1 ? challenge.challenge : 'renewed challenge ' + String(serial),
        };
        Object.assign(request, { status: 'AWAITING_PARTY', pendingPartyId: partyId, verifiedPartyId: null });
      }
      return Promise.resolve(current);
    });
  const confirmPartyProof = vi.spyOn(client.onboarding, 'confirmPartyProof').mockImplementation((_id, { partyId }) => {
    if (partyId !== request.pendingPartyId && partyId !== request.verifiedPartyId) {
      return Promise.reject(problem('PARTY_CHALLENGE_REPLACED'));
    }
    request.pendingPartyId = null;
    request.verifiedPartyId = partyId;
    return Promise.resolve(request);
  });
  const onChanged = vi.fn();
  const handlers = { accounts: () => {}, disconnected: () => {} };
  const accounts = vi.fn<() => Promise<PartyAccount[]>>().mockResolvedValue(initialAccounts);
  const provider = {
    requiresPrimary: true,
    accounts,
    reserve: vi.fn(),
    release: vi.fn(),
    create: vi.fn(),
    submit: vi.fn<PartyWallet['submit']>().mockResolvedValue(undefined),
    connect: vi.fn(),
    dispose: vi.fn(),
    subscribe: (changed: () => void, disconnected: () => void) => {
      handlers.accounts = changed;
      handlers.disconnected = disconnected;
      return () => {};
    },
  };
  vi.mocked(gatewayWallet).mockReturnValue(provider);
  vi.mocked(selectCantonWallet).mockImplementation((url) => Promise.resolve(gatewayChoice(url)));
  function wizard(identity = 'trader', requestId = 'request', snapConnection?: WalletConnection) {
    const flow = createPartyWizard({
      request:
        identity === request.accountId && requestId === request.id
          ? request
          : { ...request, id: requestId, accountId: identity, pendingPartyId: null, verifiedPartyId: null },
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
    provider.submit.mockRejectedValueOnce(new Error(error));
    await flow.link();
    return flow;
  }
  return {
    client,
    wizard,
    existing,
    unconfirmedPing,
    ensureWalletUser,
    request,
    accounts,
    provider,
    handlers,
    challengeParty,
    confirmPartyProof,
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
  return createWalletConnection('trader', () => ({
    connect: vi.fn(),
    status: () => Promise.resolve('connected'),
    subscribe: () => Promise.resolve(() => {}),
    publicKey: vi.fn(),
    signTopology: vi.fn(),
  }));
}

beforeEach(newTab);
afterEach(() => {
  for (const flow of openWizards) flow.dispose();
  openWizards.clear();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('reconnecting a linked wallet', () => {
  const intent = {
    partyId: partyB,
    synchronizerId: 'sync',
    commandId: 'disposable-ping',
    commands: [{ CreateCommand: { templateId: challenge.templateId, createArguments: { id: 'disposable-ping' } } }],
  };
  function linked(accounts = onlyPartyB, partyId = partyB) {
    const fixture = setup(accounts);
    const profile = { accountId: 'trader', displayName: 'Sam', role: 'TRADER' as const, partyId };
    vi.spyOn(fixture.client, 'me').mockResolvedValue(profile);
    const local = storage();
    Object.assign(window, { localStorage: local });
    vi.stubGlobal('localStorage', local);
    vi.stubGlobal('navigator', { locks: { request: (_key: string, run: () => unknown) => run() } });
    const connect = () => connectLinkedWallet(fixture.client, { kind: 'cip103', partyId: partyB, gatewayUrl: gateway });
    return { ...fixture, connect };
  }

  it('requires the linked primary account before sending', async () => {
    const { connect, provider } = linked([{ partyId: partyA, primary: true }]);
    await expect(connect()).rejects.toThrow();
    expect(provider.submit).not.toHaveBeenCalled();
  });

  const ledgerReceipt = { updateId: 'wallet-update', completionOffset: 15 };
  it.each([undefined, ledgerReceipt])('resumes a CIP submission with wallet receipt %j', async (walletReceipt) => {
    const { client, connect, provider, ensureWalletUser } = linked();
    provider.submit.mockResolvedValue(walletReceipt);
    const session = await connect();
    expect(await session?.executeTransaction(intent)).toMatchObject({ status: 'submitted' });
    session?.dispose();
    const reopened = await connect();
    await reopened?.executeTransaction(intent);
    expect(provider.submit).toHaveBeenCalledTimes(1);
    const verify = vi.fn((hint?: typeof ledgerReceipt) =>
      Promise.resolve(hint?.updateId === ledgerReceipt.updateId ? ledgerReceipt : null),
    );
    expect(await resumeTransaction(client, intent, verify)).toEqual(
      walletReceipt ? { status: 'executed', ...walletReceipt } : { status: 'submitted' },
    );
    expect(verify).toHaveBeenCalledExactlyOnceWith(walletReceipt);
    expect(await resumeTransaction(client, intent, () => Promise.resolve(ledgerReceipt))).toEqual({
      status: 'executed',
      ...ledgerReceipt,
    });
    const other = { CreateCommand: { templateId: challenge.templateId, createArguments: { id: 'another-ping' } } };
    await expect(reopened?.executeTransaction({ ...intent, commands: [other] })).rejects.toThrow(/different/);
    expect(ensureWalletUser).not.toHaveBeenCalled();
    reopened?.dispose();
  });

  it('recovers a lost Snap execution response by the signed hash without a second signature', async () => {
    const partyId = 'trader::key';
    const { client } = linked([], partyId);
    const snap = {
      connect: vi.fn(),
      status: () => Promise.resolve('connected' as const),
      subscribe: () => Promise.resolve(() => {}),
      publicKey: () => Promise.resolve({ publicKey: 'public', fingerprint: 'key' }),
      signTopology: vi.fn(),
      signTransaction: vi.fn().mockResolvedValue({ signature: 'signed', fingerprint: 'key' }),
    };
    vi.spyOn(metamask, 'createMetaMaskWallet').mockReturnValue(snap);
    vi.spyOn(client.transactions, 'prepare').mockResolvedValue({
      preparedTransaction: 'bytes',
      preparedTransactionHash: 'hash',
      hashingSchemeVersion: 'HASHING_SCHEME_VERSION_V2',
    });
    const execute = vi.spyOn(client.transactions, 'execute').mockRejectedValue(new Error('Response lost'));
    const receipt = { updateId: 'actual-update', completionOffset: 42 };
    const completion = vi
      .spyOn(client.transactions, 'completion')
      .mockResolvedValue({ status: 'confirmed', ...receipt });
    const session = await connectLinkedWallet(client, { kind: 'snap', partyId, keyIndex: 3 });
    const command = { ...intent, partyId };
    await expect(session?.executeTransaction(command)).rejects.toThrow('Response lost');
    session?.dispose();
    expect(await resumeTransaction(client, command)).toMatchObject({ status: 'executed', ...receipt });
    expect(completion).toHaveBeenCalledWith(
      expect.objectContaining({
        partyId,
        preparedTransactionHash: 'hash',
        submissionId: execute.mock.calls[0]?.[0].submissionId,
      }),
    );
    expect(snap.signTransaction).toHaveBeenCalledTimes(1);
    expect(execute).toHaveBeenCalledTimes(1);
  });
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
    vi.mocked(selectCantonWallet).mockResolvedValueOnce(undefined);
    await flow.connect('cip103');
    expect(flow.getSnapshot()).toMatchObject({ phase: 'wallet', busy: false, error: null });
    expect(provider.connect).not.toHaveBeenCalled();
    vi.mocked(selectCantonWallet).mockResolvedValueOnce({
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
    const picked = delayNext(vi.mocked(selectCantonWallet));
    const pending = flow.connect('cip103');
    const signal = vi.mocked(selectCantonWallet).mock.lastCall?.[1];
    flow.back();
    picked.resolve(gatewayChoice(gateway));
    await pending;
    expect(signal?.aborted).toBe(true);
    expect(closePickerWindow).toHaveBeenCalled();
    expect(provider.connect).not.toHaveBeenCalled();
    expect(flow.getSnapshot().phase).toBe('wallet');
  });

  it('returns directly from the manual creation offer to link an explicitly selected party on the approved request', async () => {
    const { wizard, provider, request, confirmPartyProof, ensureWalletUser } = setup();
    const { create, ...manual } = provider;
    vi.mocked(gatewayWallet).mockReturnValue(manual);
    const flow = wizard();
    flow.chooseIntent('create');
    vi.mocked(selectCantonWallet).mockResolvedValueOnce(gatewayChoice('https://another.example/api/v0/dapp'));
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
    expect(confirmPartyProof).toHaveBeenCalledExactlyOnceWith(request.id, { partyId: partyA }, expect.anything());
  });

  it('asks for a new intent after reloading a registration conflict and allows CIP-0103 creation', async () => {
    const { wizard, request, provider } = setup();
    const first = wizard();
    first.chooseIntent('create');
    first.dispose();

    request.status = 'PARTY_CONFLICT';
    const snap = snapConnection();
    const connectSnap = vi.spyOn(snap, 'connect');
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
    const { wizard, request, confirmPartyProof } = setup();
    const snap = snapConnection();
    const connectSnap = vi.spyOn(snap, 'connect');
    const flow = wizard('trader', 'request', snap);
    flow.chooseIntent('create');
    await flow.connect('snap');
    expect(flow.getSnapshot().phase).toBe('snap');
    const conflict = { ...request, status: 'PARTY_CONFLICT' as const };
    flow.syncRequest(conflict);
    expect(flow.getSnapshot()).toMatchObject({ phase: 'intent', intent: null });
    expect(snap.getSnapshot().session).toBeNull();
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
    expect(confirmPartyProof).toHaveBeenCalledExactlyOnceWith(request.id, { partyId: partyA }, expect.anything());
  });

  it('reopens creation only on request after reload, then validates the full Party ID and current primary', async () => {
    const { wizard, provider, accounts, handlers, challengeParty } = setup();
    const first = wizard();
    first.chooseIntent('create');
    await first.connect('cip103');
    await first.startCreation();
    await first.startCreation();
    handlers.accounts();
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
    await expectLinkBlocked(flow, challengeParty, 'Enter the complete Party ID, including its namespace.');
    flow.selectParty(partyB);
    await expectLinkBlocked(flow, challengeParty, primaryRequired);
    accounts.mockResolvedValue([{ partyId: partyA }, { partyId: partyB, primary: true }]);
    await flow.refreshAccounts();
    expect(flow.getSnapshot()).toMatchObject({ canLink: true, partyIdIssue: null });
    await flow.link();
    expect(provider.submit).toHaveBeenCalledWith(
      expect.objectContaining({
        actAs: [partyB],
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
    expect(provider.submit).toHaveBeenCalledOnce();
  });

  it('recovers an uncertain send after reload without another wallet connection', async () => {
    const { wizard, unconfirmedPing, provider, confirmPartyProof, request, onChanged, challengeParty } =
      setup(onlyPartyB);
    const stored = vi.spyOn(window.sessionStorage, 'setItem');
    const first = await unconfirmedPing(partyB, 'Wallet closed');
    expect(first.getSnapshot().submitted).toBe(true);
    expect(stored.mock.calls.some(([, value]) => value.includes(challenge.challenge))).toBe(false);
    first.dispose();

    confirmPartyProof.mockRejectedValueOnce(problem('PARTY_PROOF_PENDING'));
    const flow = wizard();
    await vi.waitFor(() => {
      expect(confirmPartyProof).toHaveBeenCalledExactlyOnceWith('request', { partyId: partyB }, expect.anything());
      expect(flow.getSnapshot()).toMatchObject({
        phase: 'party',
        submitted: true,
        partyId: partyB,
        canLink: true,
        partyIdIssue: null,
      });
    });
    await flow.link();
    expect(confirmPartyProof).toHaveBeenCalledTimes(2);
    expect(provider.connect).toHaveBeenCalledOnce();
    expect(provider.submit).toHaveBeenCalledOnce();
    expect(challengeParty).toHaveBeenCalledOnce();
    expect(onChanged).toHaveBeenCalledOnce();
    expect(request.verifiedPartyId).toBe(partyB);
  });

  it('picks up the server candidate from an idle tab and confirms the delayed Ping without another gesture or wallet', async () => {
    const { wizard, request, confirmPartyProof, challengeParty, provider } = setup();
    confirmPartyProof.mockRejectedValueOnce(problem('PARTY_PROOF_PENDING'));
    const flow = wizard();
    request.pendingPartyId = partyB;
    vi.useFakeTimers();
    flow.syncRequest({ ...request, accountId: 'other-trader' });
    flow.syncRequest({ ...request, id: 'another-request' });
    expect(flow.getSnapshot().phase).toBe('intent');
    flow.syncRequest(request);
    flow.syncRequest(request);
    await vi.waitFor(() => {
      expect(confirmPartyProof).toHaveBeenCalledExactlyOnceWith('request', { partyId: partyB }, expect.anything());
      expect(flow.getSnapshot()).toMatchObject({ phase: 'party', partyId: partyB, submitted: true, busy: false });
    });
    expect(request.verifiedPartyId).toBeNull();
    expect(challengeParty).not.toHaveBeenCalled();
    expect(provider.connect).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2500);
    expect(request.verifiedPartyId).toBe(partyB);
    expect(provider.submit).not.toHaveBeenCalled();
  });

  it('asks the venue before reauthorizing and skips the wallet if the original Ping arrived', async () => {
    const { unconfirmedPing, provider, challengeParty, confirmPartyProof, request } = setup(onlyPartyB);
    const flow = await unconfirmedPing(partyB, 'Connection lost');
    await flow.authorizeAgain();
    expect(confirmPartyProof).toHaveBeenCalledExactlyOnceWith('request', { partyId: partyB }, expect.anything());
    expect(challengeParty).toHaveBeenCalledOnce();
    expect(provider.submit).toHaveBeenCalledOnce();
    expect(request.verifiedPartyId).toBe(partyB);
  });

  it('keeps checking Canton after a slow reauthorization request fails', async () => {
    const { unconfirmedPing, challengeParty, confirmPartyProof, provider, request } = setup(onlyPartyB);
    const flow = await unconfirmedPing(partyB, 'Connection lost');
    vi.useFakeTimers();
    confirmPartyProof.mockRejectedValueOnce(problem('PARTY_PROOF_PENDING'));
    const challengeReply = delayNext(challengeParty);
    const retry = flow.authorizeAgain();
    await waitForCalls(challengeParty, 2);
    await vi.advanceTimersByTimeAsync(2500);
    challengeReply.reject(new Error('Gateway unavailable'));
    await retry;
    await vi.advanceTimersByTimeAsync(2500);
    expect(request.verifiedPartyId).toBe(partyB);
    expect(provider.submit).toHaveBeenCalledOnce();
  });

  it('ignores a pending confirmation from the wallet session the trader just left', async () => {
    const { unconfirmedPing, confirmPartyProof, challengeParty, provider } = setup(onlyPartyB);
    const flow = await unconfirmedPing(partyB, 'Connection lost');
    const proof = delayNext(confirmPartyProof);
    const retry = flow.authorizeAgain();
    expect(provider.reserve).toHaveBeenCalledTimes(2);
    expect(provider.release).toHaveBeenCalledOnce();
    await waitForCalls(confirmPartyProof);
    flow.back();
    proof.reject(problem('PARTY_PROOF_PENDING'));
    await retry;
    expect(flow.getSnapshot()).toMatchObject({ phase: 'wallet', error: null });
    expect(provider.release).toHaveBeenCalledTimes(2);
    expect(challengeParty).toHaveBeenCalledOnce();
    expect(provider.submit).toHaveBeenCalledOnce();
  });

  it('reuses the original Ping command on an explicit reauthorization after an uncertain send', async () => {
    const { unconfirmedPing, provider, confirmPartyProof, challengeParty } = setup(onlyPartyB);
    const flow = await unconfirmedPing(partyB, 'Connection lost');
    confirmPartyProof.mockRejectedValueOnce(problem('PARTY_PROOF_PENDING'));
    await flow.authorizeAgain();
    expect(provider.submit).toHaveBeenCalledTimes(2);
    const [first, retry] = provider.submit.mock.calls;
    expect(retry?.[0]).toEqual(first?.[0]);
    expect(first?.[0].commandId).toBeTruthy();
    expect(first?.[2]).toBeUndefined();
    expect(retry?.[2]).toBe(true);
    expect(challengeParty.mock.calls.map(([, input]) => input)).toEqual([
      { partyId: partyB },
      { partyId: partyB, resume: true },
    ]);
  });

  it('retains the server candidate when reconnecting from a new tab and waits for a new authorization gesture', async () => {
    const { wizard, request, provider, challengeParty, confirmPartyProof } = setup();
    request.pendingPartyId = partyA;
    confirmPartyProof.mockRejectedValue(problem('PARTY_PROOF_PENDING'));
    newTab();
    const flow = wizard();
    await vi.waitFor(() => {
      expect(confirmPartyProof).toHaveBeenCalledExactlyOnceWith('request', { partyId: partyA }, expect.anything());
      expect(flow.getSnapshot()).toMatchObject({ phase: 'party', busy: false, submitted: true, partyId: partyA });
    });
    await flow.authorizeAgain();
    expect(flow.getSnapshot()).toMatchObject({ phase: 'wallet', intent: 'existing' });
    expect(provider.connect).not.toHaveBeenCalled();
    const otherUrl = 'https://another.example/api/v0/dapp';
    vi.mocked(selectCantonWallet).mockResolvedValueOnce(gatewayChoice(otherUrl));
    await flow.connect('cip103');
    expect(gatewayWallet).toHaveBeenCalledWith(otherUrl, gateway, pickerWindow);
    expect(flow.getSnapshot()).toMatchObject({ phase: 'party', submitted: true, partyId: partyA });
    expect(challengeParty).not.toHaveBeenCalled();
    expect(provider.submit).not.toHaveBeenCalled();
    await flow.authorizeAgain();
    expect(challengeParty).toHaveBeenCalledExactlyOnceWith('request', { partyId: partyA, resume: true });
    expect(provider.submit).toHaveBeenCalledOnce();
    expect(request.verifiedPartyId).toBeNull();
    flow.dispose();
    expect(wizard().getSnapshot().gatewayUrl).toBe(otherUrl);
  });

  it('releases a replaced candidate when another tab has challenged a different full Party ID', async () => {
    const { unconfirmedPing, request, provider } = setup();
    const first = await unconfirmedPing(partyA, 'Wallet closed');
    request.pendingPartyId = partyB;
    await first.link();
    expect(first.getSnapshot().submitted).toBe(false);
    expect(request.verifiedPartyId).toBeNull();
    expect(request.pendingPartyId).toBe(partyB);
    expect(provider.submit).toHaveBeenCalledOnce();
    first.selectParty(partyB);
    expect(first.getSnapshot().partyId).toBe(partyB);
  });

  it('allows retry after explicit wallet cancellation, then releases a spent challenge when the venue confirms expiry', async () => {
    vi.useFakeTimers();
    const { existing, provider, confirmPartyProof, request } = setup(onlyPartyB);
    const flow = await existing(partyB);
    provider.submit.mockRejectedValueOnce(Object.assign(new Error('Cancelled'), { code: 4001 }));
    await flow.link();
    expect(flow.getSnapshot()).toMatchObject({ submitted: false, error: 'Cancelled' });
    await vi.advanceTimersByTimeAsync(5000);
    expect(confirmPartyProof).not.toHaveBeenCalled();
    expect(provider.submit).toHaveBeenCalledOnce();
    confirmPartyProof.mockImplementationOnce(() => {
      request.pendingPartyId = null;
      return Promise.reject(problem('PARTY_CHALLENGE_EXPIRED', 'expired'));
    });
    await flow.link();
    expect(flow.getSnapshot()).toMatchObject({ submitted: false, error: 'expired' });
    await flow.link();
    const submissions = provider.submit.mock.calls.map(([params]) => params.commandId);
    expect(submissions).toHaveLength(3);
    expect(submissions[2]).not.toBe(submissions[1]);
    expect(request.verifiedPartyId).toBe(partyB);
    expect(flow.getSnapshot().submitted).toBe(false);
  });

  it('reconnects and renews an expired venue challenge only after the trader chooses Link', async () => {
    const { wizard, request, confirmPartyProof, challengeParty, provider } = setup(onlyPartyB);
    request.pendingPartyId = partyB;
    confirmPartyProof.mockImplementationOnce(() => {
      request.pendingPartyId = null;
      return Promise.reject(problem('PARTY_CHALLENGE_EXPIRED'));
    });
    const flow = wizard();
    await expect.poll(flow.getSnapshot).toMatchObject({ submitted: false, busy: false });
    expect(challengeParty).not.toHaveBeenCalled();
    expect(provider.submit).not.toHaveBeenCalled();
    await chooseExistingParty(flow, partyB);
    expect(request.verifiedPartyId).toBeNull();
    await flow.link();
    expect(challengeParty).toHaveBeenCalledExactlyOnceWith('request', { partyId: partyB });
    expect(request.verifiedPartyId).toBe(partyB);
  });

  it('unlocks the full ID when another trader already linked this party', async () => {
    const { existing, provider, confirmPartyProof } = setup(onlyPartyB);
    const flow = await existing(partyB);
    confirmPartyProof.mockRejectedValueOnce(problem('PARTY_ALREADY_LINKED'));
    await flow.link();
    expect(flow.getSnapshot().submitted).toBe(false);
    flow.selectParty(partyA);
    expect(flow.getSnapshot().partyId).toBe(partyA);
    expect(provider.submit).toHaveBeenCalledOnce();
  });

  it('reconciles an uncertain authorization for the same party across an explicit change of gateway and intent', async () => {
    const { wizard, provider, confirmPartyProof } = setup(onlyPartyB);
    const flow = wizard();
    flow.chooseIntent('create');
    await flow.connect('cip103');
    await flow.startCreation();
    flow.selectParty(partyB);
    provider.submit.mockRejectedValueOnce(new Error('Connection lost'));
    await flow.link();
    flow.back();
    flow.back();
    flow.chooseIntent('existing');
    vi.mocked(selectCantonWallet).mockResolvedValueOnce(gatewayChoice('https://another.example/api/v0/dapp'));
    await flow.connect('cip103');
    flow.selectParty(partyB);
    await flow.link();
    expect(confirmPartyProof).toHaveBeenCalledWith('request', { partyId: partyB }, expect.anything());
    expect(provider.submit).toHaveBeenCalledOnce();
  });

  it('lets the trader select a local party when the venue declines the first candidate before signing', async () => {
    const { existing, request, provider, accounts, challengeParty, confirmPartyProof } = setup();
    challengeParty.mockRejectedValueOnce(problem('PARTY_NOT_LOCAL', 'Choose a party hosted on the venue participant.'));
    const flow = await existing(partyA);
    await flow.link();
    expect(flow.getSnapshot()).toMatchObject({
      phase: 'party',
      submitted: false,
      error: 'Choose a party hosted on the venue participant.',
    });
    expect(provider.submit).not.toHaveBeenCalled();
    expect(confirmPartyProof).not.toHaveBeenCalled();
    accounts.mockResolvedValue(onlyPartyB);
    await flow.refreshAccounts();
    flow.selectParty(partyB);
    await flow.link();
    expect(provider.submit).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ actAs: [partyB] }),
      expect.any(Function),
      undefined,
    );
    expect(request.verifiedPartyId).toBe(partyB);
  });

  it('never submits a challenge for a different candidate, even when the names match', async () => {
    const { existing, request, provider, challengeParty, confirmPartyProof } = setup();
    challengeParty.mockResolvedValueOnce({ ...challenge, partyId: partyB });
    const flow = await existing(partyA);
    await flow.link();
    expect(flow.getSnapshot().error).toContain('another party');
    expect(provider.submit).not.toHaveBeenCalled();
    expect(confirmPartyProof).not.toHaveBeenCalled();
    expect(request.verifiedPartyId).toBeNull();
  });

  it('does not replace a different tab’s candidate if it changes just before reauthorization', async () => {
    const { unconfirmedPing, request, provider, challengeParty, confirmPartyProof } = setup();
    const flow = await unconfirmedPing(partyA, 'Wallet closed');
    confirmPartyProof.mockImplementationOnce(() => {
      request.pendingPartyId = partyB;
      return Promise.reject(problem('PARTY_PROOF_PENDING'));
    });
    await flow.authorizeAgain();
    expect(challengeParty).toHaveBeenLastCalledWith('request', { partyId: partyA, resume: true });
    expect(provider.submit).toHaveBeenCalledOnce();
    expect(request.pendingPartyId).toBe(partyB);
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
    expect(provider.submit).not.toHaveBeenCalled();
  });

  it('asks for a fresh challenge before signing if the current one expired during the wallet account read', async () => {
    vi.useFakeTimers();
    const { existing, accounts, provider, challengeParty, confirmPartyProof } = setup(onlyPartyB);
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
    expect(provider.submit).not.toHaveBeenCalled();
    expect(confirmPartyProof).not.toHaveBeenCalled();
    await flow.link();
    expect(challengeParty).toHaveBeenCalledTimes(2);
    expect(provider.submit).toHaveBeenCalledOnce();
    expect(flow.getSnapshot().phase).toBe('confirmed');
  });

  it('keeps a connected wallet when the initial account read fails after a newer wallet report', async () => {
    const { wizard, accounts, handlers, provider } = setup(onlyPartyB);
    const firstRead = delayNext(accounts);
    const flow = wizard();
    flow.chooseIntent('existing');
    const connecting = flow.connect('cip103');
    await waitForCalls(accounts);
    handlers.accounts();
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
    handlers.accounts();
    await expect.poll(flow.getSnapshot).toMatchObject({ canLink: false, partyIdIssue: primaryRequired });
    stale.resolve(onlyPartyB);
    await linking;
    expect(provider.submit).not.toHaveBeenCalled();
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
      handlers.accounts();
    });
    await flow.link();
    expect(accounts).toHaveBeenCalledTimes(3);
    expect(provider.submit).not.toHaveBeenCalled();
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
    expect(snap.getSnapshot().session).toBeNull();
  });

  it('releases a declined proof and retains an uncertain wallet failure for Canton to confirm', async () => {
    vi.useFakeTimers();
    const { existing, provider, confirmPartyProof, onChanged, request } = setup(onlyPartyB);
    confirmPartyProof.mockRejectedValue(problem('PARTY_PROOF_PENDING', 'pending'));
    const flow = await existing(partyB);
    await flow.link();
    const firstFailure = provider.submit.mock.calls[0]?.[1];
    const declined = Object.assign(new Error('Declined in wallet'), { code: 4001 });
    firstFailure?.(declined);
    expect(flow.getSnapshot()).toMatchObject({ submitted: false, error: 'Declined in wallet' });
    await flow.link();
    firstFailure?.(declined);
    expect(flow.getSnapshot()).toMatchObject({ submitted: true, error: null });
    const retryFailure = provider.submit.mock.calls[1]?.[1];
    retryFailure?.(new Error('The wallet lost its connection'));
    await vi.advanceTimersByTimeAsync(2500);
    expect(flow.getSnapshot()).toMatchObject({ submitted: true, error: 'The wallet lost its connection' });
    confirmPartyProof.mockResolvedValueOnce(request);
    await flow.link();
    expect(onChanged).toHaveBeenCalledOnce();
    expect(provider.submit).toHaveBeenCalledTimes(2);
  });

  it('confirms a Ping in the same tab after an uncertain wallet send without another signature', async () => {
    vi.useFakeTimers();
    const { unconfirmedPing, provider, request, confirmPartyProof, onChanged } = setup(onlyPartyB);
    confirmPartyProof.mockRejectedValueOnce(problem('PARTY_PROOF_PENDING'));
    const flow = await unconfirmedPing(partyB, 'Connection lost');
    await vi.advanceTimersToNextTimerAsync();
    expect(confirmPartyProof).toHaveBeenCalledExactlyOnceWith(request.id, { partyId: partyB }, expect.anything());
    expect(flow.getSnapshot()).toMatchObject({ submitted: true, error: 'Connection lost' });
    await vi.advanceTimersToNextTimerAsync();
    expect(request.verifiedPartyId).toBe(partyB);
    expect(onChanged).toHaveBeenCalledOnce();
    expect(provider.submit).toHaveBeenCalledOnce();
  });

  it('recovers from network and HTTP outages by retrying only the same proof check', async () => {
    vi.useFakeTimers();
    const { existing, confirmPartyProof, challengeParty, provider, request } = setup(onlyPartyB);
    const flow = await existing(partyB);
    confirmPartyProof
      .mockRejectedValueOnce(problem('PARTY_PROOF_PENDING'))
      .mockRejectedValueOnce(new DexClientError('network', 'Network unavailable'))
      .mockRejectedValueOnce(new DexClientError('http', 'Canton unavailable', { status: 503 }));
    await flow.link();
    await vi.advanceTimersToNextTimerAsync();
    expect(flow.getSnapshot()).toMatchObject({ busy: false, submitted: true, error: 'Network unavailable' });
    await vi.advanceTimersToNextTimerAsync();
    expect(flow.getSnapshot().error).toBe('Canton unavailable');
    await vi.advanceTimersToNextTimerAsync();
    expect(flow.getSnapshot()).toMatchObject({ phase: 'confirmed', partyId: partyB });
    expect(confirmPartyProof.mock.calls.map(([id, input]) => [id, input.partyId])).toEqual(
      Array.from({ length: 4 }, () => [request.id, partyB]),
    );
    expect(challengeParty).toHaveBeenCalledOnce();
    expect(provider.submit).toHaveBeenCalledOnce();
  });

  it('keeps checking across a prolonged HTTP outage at a capped interval without opening the wallet again', async () => {
    vi.useFakeTimers();
    const { existing, confirmPartyProof, provider, request } = setup(onlyPartyB);
    const flow = await existing(partyB);
    const startedAt = Date.now();
    const elapsed: number[] = [];
    confirmPartyProof.mockImplementation(() => {
      elapsed.push(Date.now() - startedAt);
      return Promise.reject(new DexClientError('http', 'Canton unavailable', { status: 503 }));
    });
    await flow.link();
    await vi.advanceTimersByTimeAsync(68_000);
    expect(elapsed).toEqual([0, 2500, 7500, 17500, 27500, 37500, 47500, 57500, 67500]);
    expect(flow.getSnapshot()).toMatchObject({ submitted: true, busy: false, canLink: true });
    confirmPartyProof.mockResolvedValueOnce({ ...request, pendingPartyId: null, verifiedPartyId: partyB });
    await vi.advanceTimersToNextTimerAsync();
    expect(flow.getSnapshot().phase).toBe('confirmed');
    expect(provider.submit).toHaveBeenCalledOnce();
  });

  it('shows a permanent HTTP error and leaves confirmation available without automatic retries', async () => {
    vi.useFakeTimers();
    const { existing, confirmPartyProof, provider, request } = setup(onlyPartyB);
    const flow = await existing(partyB);
    confirmPartyProof.mockRejectedValue(new DexClientError('http', 'Unable to check the proof', { status: 403 }));
    await flow.link();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(confirmPartyProof).toHaveBeenCalledOnce();
    expect(flow.getSnapshot()).toMatchObject({
      submitted: true,
      busy: false,
      canLink: true,
      error: 'Unable to check the proof',
    });
    confirmPartyProof.mockResolvedValueOnce({ ...request, pendingPartyId: null, verifiedPartyId: partyB });
    await flow.link();
    expect(flow.getSnapshot().phase).toBe('confirmed');
    expect(provider.submit).toHaveBeenCalledOnce();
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
    expect(provider.submit).not.toHaveBeenCalled();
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

  it('changes party without reconnecting and ignores a late confirmation for the abandoned party', async () => {
    const { unconfirmedPing, confirmPartyProof, provider, request, onChanged } = setup();
    provider.requiresPrimary = false;
    const flow = await unconfirmedPing(partyA, 'Connection lost');
    const oldProof = delayNext(confirmPartyProof);
    const newProof = delayNext(confirmPartyProof);
    const oldCheck = flow.link();
    await waitForCalls(confirmPartyProof);
    const oldSignal = confirmPartyProof.mock.calls[0]?.[2]?.signal;
    flow.changeParty();
    expect(oldSignal?.aborted).toBe(true);
    expect(flow.getSnapshot()).toMatchObject({ phase: 'party', partyId: '', submitted: false, checkingProof: false });
    expect(provider.dispose).not.toHaveBeenCalled();

    flow.selectParty(partyB);
    const newCheck = flow.link();
    await waitForCalls(confirmPartyProof, 2);
    expect(confirmPartyProof.mock.calls.map(([, input]) => input.partyId)).toEqual([partyA, partyB]);
    oldProof.resolve({ ...request, pendingPartyId: null, verifiedPartyId: partyA });
    await oldCheck;
    expect(onChanged).not.toHaveBeenCalled();
    expect(flow.getSnapshot()).toMatchObject({ phase: 'party', partyId: partyB, submitted: true, checkingProof: true });
    newProof.resolve({ ...request, pendingPartyId: null, verifiedPartyId: partyB });
    await newCheck;
    expect(flow.getSnapshot()).toMatchObject({ phase: 'confirmed', partyId: partyB });
    expect(onChanged).toHaveBeenCalledOnce();
    expect(provider.connect).toHaveBeenCalledOnce();
  });

  it('returns to the existing-wallet selector when abandoning a recovered party without a wallet', async () => {
    const { wizard, request, confirmPartyProof, provider, onChanged } = setup();
    request.pendingPartyId = partyA;
    const response = delayNext(confirmPartyProof);
    const flow = wizard();
    const checking = flow.link();
    await waitForCalls(confirmPartyProof);
    flow.changeParty();
    expect(confirmPartyProof.mock.calls[0]?.[2]?.signal?.aborted).toBe(true);
    expect(flow.getSnapshot()).toMatchObject({ phase: 'wallet', intent: 'existing', submitted: false, partyId: '' });
    response.resolve({ ...request, pendingPartyId: null, verifiedPartyId: partyA });
    await checking;
    await flow.connect('cip103');
    expect(flow.getSnapshot()).toMatchObject({ phase: 'party', partyId: '', submitted: false });
    expect(provider.submit).not.toHaveBeenCalled();
    expect(onChanged).not.toHaveBeenCalled();
  });

  it('respects a dismissed party after reload and ignores its stale onboarding while replacing it', async () => {
    const { unconfirmedPing, wizard, request, provider, accounts, confirmPartyProof, challengeParty } = setup();
    const first = await unconfirmedPing(partyA, 'Connection lost');
    const stale = { ...request };
    first.changeParty();
    first.dispose();

    const next = wizard();
    await Promise.resolve();
    expect(confirmPartyProof).not.toHaveBeenCalled();
    expect(next.getSnapshot()).toMatchObject({ phase: 'wallet', submitted: false });
    accounts.mockResolvedValue(onlyPartyB);
    await next.connect('cip103');
    next.selectParty(partyB);
    const replacement = delayNext(challengeParty);
    const link = next.link();
    next.syncRequest({ ...stale, pendingPartyId: null });
    next.syncRequest(stale);
    expect(next.getSnapshot()).toMatchObject({ phase: 'party', partyId: partyB, submitted: false });
    expect(confirmPartyProof).not.toHaveBeenCalled();
    request.pendingPartyId = partyB;
    replacement.resolve({ ...challenge, partyId: partyB });
    await link;
    expect(next.getSnapshot()).toMatchObject({ phase: 'confirmed', partyId: partyB });
    expect(confirmPartyProof.mock.calls.map(([, input]) => input.partyId)).toEqual([partyB]);
    expect(provider.submit).toHaveBeenCalledTimes(2);
  });

  it('checks the original proof if the trader explicitly links the dismissed party again', async () => {
    const { unconfirmedPing, provider, confirmPartyProof, challengeParty } = setup(onlyPartyB);
    const flow = await unconfirmedPing(partyB, 'Connection lost');
    flow.changeParty();
    flow.selectParty(partyB);
    expect(confirmPartyProof).not.toHaveBeenCalled();
    await flow.link();
    expect(flow.getSnapshot()).toMatchObject({ phase: 'confirmed', partyId: partyB });
    expect(challengeParty).toHaveBeenCalledOnce();
    expect(provider.submit).toHaveBeenCalledOnce();
  });

  it('closes a wallet prompt in progress when changing party and ignores its late approval', async () => {
    const { existing, provider, confirmPartyProof, onChanged } = setup();
    provider.requiresPrimary = false;
    const flow = await existing(partyA);
    const approval = delayNext(provider.submit);
    const first = flow.link();
    await waitForCalls(provider.submit);
    expect(flow.getSnapshot()).toMatchObject({ submitted: true, busy: true });
    flow.changeParty();
    expect(provider.dispose).toHaveBeenCalledOnce();
    expect(flow.getSnapshot()).toMatchObject({ phase: 'wallet', intent: 'existing', partyId: '', busy: false });

    await flow.connect('cip103');
    flow.selectParty(partyB);
    approval.resolve(undefined);
    await first;
    expect(confirmPartyProof).not.toHaveBeenCalled();
    expect(onChanged).not.toHaveBeenCalled();
    expect(flow.getSnapshot()).toMatchObject({ phase: 'party', partyId: partyB, canLink: true });
    await flow.link();
    expect(confirmPartyProof.mock.calls.map(([, input]) => input.partyId)).toEqual([partyB]);
  });

  it('shares a background Canton check with a manual check without locking the wizard or submitting again', async () => {
    vi.useFakeTimers();
    const { unconfirmedPing, confirmPartyProof, provider, challengeParty, request, onChanged } = setup(onlyPartyB);
    const flow = await unconfirmedPing(partyB, 'Connection lost');
    const response = delayNext(confirmPartyProof);
    await vi.advanceTimersToNextTimerAsync();
    expect(flow.getSnapshot()).toMatchObject({ phase: 'party', busy: false, checkingProof: true });
    let finished = false;
    const manual = flow.link().then(() => {
      finished = true;
    });
    await vi.advanceTimersByTimeAsync(5000);
    expect(finished).toBe(false);
    expect(confirmPartyProof).toHaveBeenCalledOnce();
    expect(flow.getSnapshot().busy).toBe(false);
    response.resolve({ ...request, pendingPartyId: null, verifiedPartyId: partyB });
    await manual;
    expect(flow.getSnapshot()).toMatchObject({ phase: 'confirmed', checkingProof: false });
    expect(challengeParty).toHaveBeenCalledOnce();
    expect(provider.submit).toHaveBeenCalledOnce();
    expect(onChanged).toHaveBeenCalledOnce();
  });

  it('shows the confirmed party while waiting for refreshed onboarding data, even if a stale snapshot arrives', async () => {
    const { existing, request, provider, challengeParty, confirmPartyProof, onChanged } = setup(onlyPartyB);
    const flow = await existing(partyB);
    const stale = { ...request, pendingPartyId: partyB };
    await flow.link();
    expect(flow.getSnapshot()).toMatchObject({ phase: 'confirmed', partyId: partyB, canLink: false, busy: false });
    expect(onChanged).toHaveBeenCalledOnce();
    flow.syncRequest(stale);
    flow.selectParty(partyA);
    await flow.link();
    await flow.authorizeAgain();
    expect(flow.getSnapshot()).toMatchObject({ phase: 'confirmed', partyId: partyB, checkingProof: false });
    expect(challengeParty).toHaveBeenCalledOnce();
    expect(provider.submit).toHaveBeenCalledOnce();
    expect(confirmPartyProof).toHaveBeenCalledOnce();
  });

  it('stops before the first confirmation check if the submitted wizard unmounts', async () => {
    const { existing, confirmPartyProof, provider, onChanged } = setup(onlyPartyB);
    const flow = await existing(partyB);
    flow.subscribe(() => {
      const { submitted, busy } = flow.getSnapshot();
      if (submitted && !busy) flow.dispose();
    });
    await flow.link();
    expect(provider.submit).toHaveBeenCalledOnce();
    expect(confirmPartyProof).not.toHaveBeenCalled();
    expect(onChanged).not.toHaveBeenCalled();
  });

  it.each(['back', 'dispose'] as const)(
    'aborts a pending proof check on %s and ignores its late response',
    async (leave) => {
      vi.useFakeTimers();
      const { unconfirmedPing, request, confirmPartyProof, onChanged, provider } = setup(onlyPartyB);
      const flow = await unconfirmedPing(partyB, 'Connection lost');
      const response = delayNext(confirmPartyProof);
      const check = flow.link();
      await waitForCalls(confirmPartyProof);
      flow[leave]();
      expect(confirmPartyProof.mock.calls[0]?.[2]?.signal?.aborted).toBe(true);
      response.resolve({ ...request, pendingPartyId: null, verifiedPartyId: partyB });
      await check;
      await vi.advanceTimersByTimeAsync(5000);
      expect(onChanged).not.toHaveBeenCalled();
      expect(confirmPartyProof).toHaveBeenCalledOnce();
      expect(provider.submit).toHaveBeenCalledOnce();
    },
  );
});
