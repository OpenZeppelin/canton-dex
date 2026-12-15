import { DexClientError, type DexClient } from '../client.js';
import {
  isPartyId,
  isPreparationExpired,
  PING_TEMPLATE_ID,
  type Onboarding,
  type PartyChallenge,
} from '@canton-dex/shared';
import { createWalletConnection, walletLabels, type WalletConnection, type SnapSession } from './wallet-connection.js';
import { pickCip103Wallet, createCip103Wallet } from './cip103-picker.js';
import {
  walletChangedMessage,
  walletWindowClosedMessage,
  type PartyAccount,
  type Cip103Wallet,
} from './cip103-wallet.js';

import { isUserRejection } from './wallet-errors.js';
import { loadWalletSession, saveWalletSession } from './helpers.js';

type Intent = 'create' | 'existing';
type Phase = 'intent' | 'wallet' | 'party' | 'snap' | 'verified';
/** How one check of the proof ended. `skipped` means the chosen party has no proof to check. */
type ProofCheck = 'verified' | 'pending' | 'failed' | 'cancelled' | 'skipped';
interface WalletOption {
  readonly id: 'snap' | 'cip103';
  readonly label: string;
  readonly disabledReason?: string | undefined;
}

interface Config {
  onboarding: Onboarding;
  api: DexClient['onboarding'];
  gatewayUrl?: string | undefined;
  onChanged: () => void;
  snapConnection?: WalletConnection | undefined;
}

const confirmationIntervalMs = 2500;
const maxRetryIntervalMs = 10_000;
const requestTimeoutMs = 30_000;
const retryableStatuses = [408, 429, 500, 502, 503, 504];

function getWalletOptions(intent: Intent | null, status: Onboarding['status']): readonly WalletOption[] {
  return [
    {
      id: 'snap',
      label: walletLabels.snap,
      disabledReason:
        status === 'PARTY_CONFLICT'
          ? 'This registration conflicts with another party. Choose a CIP-0103 wallet to continue.'
          : intent === 'existing'
            ? 'Choose a CIP-0103 wallet to link an existing party. In this wizard, Canton Snap is for creating a new party.'
            : undefined,
    },
    { id: 'cip103', label: walletLabels.cip103 },
  ];
}

const emptySession = {
  snapSession: null as SnapSession | null,
  accounts: [] as readonly string[],
  partyId: '',
  partyIdIssue: null as string | null,
  submitted: false,
  checkingProof: false,
  discarding: false,
  canLink: false,
  creationInstructions: null as string | null,
  canReopenCreation: false,
  offerManualCreation: false,
  busy: false,
  error: null as string | null,
};

const manualCreationMessage = 'Create the party in your wallet, return here and refresh your accounts.';
const requestFailedMessage = 'The wallet request failed.';
const gatewayCreationMessage =
  'Set your new party as primary in Wallet Gateway, then return here and choose it to link.';

/** Owns wallet selection, authorization and resumption for one trader's approved onboarding. */
export function createPartySetupWizard(config: Config) {
  const { api, onChanged } = config;
  const { accountId, id: onboardingId } = config.onboarding;
  let { status, pendingPartyChallenge } = config.onboarding;
  const storageKeyPrefix = 'canton-dex:party:' + JSON.stringify([accountId, onboardingId]);
  const dismissedKey = storageKeyPrefix + ':dismissed';
  let proof: PartyChallenge | null = null;
  const lastIntent = status === 'PARTY_CONFLICT' ? null : loadWalletSession(storageKeyPrefix + ':intent');
  const intent: Intent | null = lastIntent === 'create' || lastIntent === 'existing' ? lastIntent : null;
  let state = {
    ...emptySession,
    intent,
    phase: (intent ? 'wallet' : 'intent') as Phase,
    options: getWalletOptions(intent, status),
    gatewayUrl: loadWalletSession(storageKeyPrefix + ':gateway') ?? config.gatewayUrl ?? '',
  };
  const listeners = new Set<() => void>();
  const snapConnection = config.snapConnection ?? createWalletConnection(accountId);
  let lifetime = new AbortController();
  let wallet: Cip103Wallet | undefined;
  let accounts: readonly PartyAccount[] = [];
  let attemptKey = '';
  let latestAccountReadId = 0;
  let unsubscribe: (() => void) | undefined;
  /** True while the wallet still owes a reply to the Ping approval. */
  let approving = false;
  let checkTimer: ReturnType<typeof setTimeout> | undefined;

  let confirmation: { controller: AbortController; result: Promise<ProofCheck> } | undefined;
  let retryIntervalMs = confirmationIntervalMs;
  let showingConfirmationError = false;

  function update(changes: Partial<typeof state>, errorSource?: 'confirmation') {
    if ('error' in changes) showingConfirmationError = errorSource === 'confirmation';
    const next = { ...state, ...changes };
    const { partyId } = next;
    const submitted = !!partyId && proof?.partyId === partyId;
    const issue = next.phase === 'party' && partyId && !submitted ? getPartyIdIssue(partyId) : null;
    const checkingProof = confirmation !== undefined;
    const canLink =
      next.phase === 'party' && !next.busy && !checkingProof && (submitted || (!!wallet && !!partyId && !issue));
    state = { ...next, submitted, checkingProof, partyIdIssue: issue, canLink };
    for (const listener of listeners) listener();
  }
  function resetSession(leaveSnap = state.phase === 'snap' || snapConnection.getSnapshot().connecting) {
    lifetime.abort();
    lifetime = new AbortController();
    stopChecking();
    unsubscribe?.();
    unsubscribe = undefined;
    wallet?.dispose();
    wallet = undefined;
    if (leaveSnap) snapConnection.disconnect();
    accounts = [];
  }
  function chooseIntent(intent: Intent | null, error: string | null = null) {
    if (state.phase === 'verified') return;
    resetSession();
    saveWalletSession(storageKeyPrefix + ':intent', intent);
    update({
      ...emptySession,
      intent,
      phase: intent ? 'wallet' : 'intent',
      options: getWalletOptions(intent, status),
      error,
      partyId: intent ? (proof?.partyId ?? '') : '',
    });
  }
  function onDisconnected(reason = walletChangedMessage) {
    chooseIntent(state.intent, reason);
  }
  async function run<T>(work: (signal: AbortSignal) => T) {
    if (state.busy) return;
    const { signal } = lifetime;
    update({ busy: true, error: null });
    try {
      signal.throwIfAborted();
      const result = await work(signal);
      if (!signal.aborted) return result;
    } catch (cause) {
      if (!signal.aborted) showError(cause);
    } finally {
      if (!signal.aborted) update({ busy: false });
    }
  }
  function showError(cause: unknown, source?: 'confirmation') {
    const invalidProof =
      state.phase === 'party' &&
      proof &&
      cause instanceof DexClientError &&
      cause.hasCode('PARTY_CHALLENGE_EXPIRED', 'PARTY_CHALLENGE_REPLACED', 'PARTY_ALREADY_LINKED');
    if (invalidProof) setProof(null);
    const error = cause instanceof Error ? cause.message : requestFailedMessage;
    if (state.phase === 'wallet' || (invalidProof && !wallet)) chooseIntent(state.intent, error);
    else update({ error }, source);
  }
  function getPartyIdIssue(partyId: string) {
    if (!isPartyId(partyId)) return 'Enter the full Party ID, including the namespace after ::.';
    if (accounts.some((account) => account.partyId === partyId && account.disabled))
      return 'Your wallet has disabled this party.';
    if (wallet?.requiresPrimary && !accounts.some((account) => account.partyId === partyId && account.primary))
      return 'Set this party as primary in your wallet before linking it.';
    return null;
  }
  async function refreshAccounts() {
    const activeWallet = wallet;
    if (!activeWallet) return;
    const readId = ++latestAccountReadId;
    const isCurrentRead = () => activeWallet === wallet && readId === latestAccountReadId;
    const latest = await activeWallet.listAccounts().catch((cause: unknown) => {
      if (isCurrentRead()) throw cause;
    });
    if (!latest || !isCurrentRead()) return;
    accounts = latest;
    update({ accounts: [...new Set(latest.filter((account) => !account.disabled).map((account) => account.partyId))] });
    return readId;
  }
  function stopChecking() {
    clearTimeout(checkTimer);
    confirmation?.controller.abort();
    confirmation = undefined;
  }
  function setProof(next: PartyChallenge | null) {
    stopChecking();
    retryIntervalMs = confirmationIntervalMs;
    proof = next;
  }
  function markVerified(partyId: string) {
    if (attemptKey) saveWalletSession(attemptKey + ':party', null);
    saveWalletSession(storageKeyPrefix + ':intent', null);
    saveWalletSession(dismissedKey, null);
    proof = null;
    // A wallet that still owes its Ping reply would refuse the next approval, so it is closed below instead.
    if (wallet && config.snapConnection && !approving) {
      unsubscribe?.();
      unsubscribe = undefined;
      config.snapConnection.adoptCip103Wallet(wallet);
      wallet = undefined;
    }
    resetSession();
    update({ ...emptySession, phase: 'verified', partyId });
    onChanged();
  }
  function scheduleConfirmation(delay = confirmationIntervalMs) {
    clearTimeout(checkTimer);
    checkTimer = setTimeout(() => {
      if (proof && state.phase === 'party') void checkProof();
    }, delay);
  }
  function checkProof(manual = false): Promise<ProofCheck> {
    const pending = proof;
    if (!pending || pending.partyId !== state.partyId) return Promise.resolve('skipped');
    if (confirmation) return confirmation.result;
    if (manual) retryIntervalMs = confirmationIntervalMs;
    clearTimeout(checkTimer);
    const controller = new AbortController();
    const isCancelled = () => controller.signal.aborted;
    const result = Promise.resolve().then(async (): Promise<ProofCheck> => {
      if (isCancelled()) return 'cancelled';
      const timeout = AbortSignal.timeout(requestTimeoutMs);
      const signal = AbortSignal.any([controller.signal, timeout]);
      try {
        await api.confirmPartyChallenge(onboardingId, { preparationId: pending.preparationId }, { signal });
        if (isCancelled()) return 'cancelled';
        confirmation = undefined;
        markVerified(pending.partyId);
        return 'verified';
      } catch (error) {
        if (isCancelled()) return 'cancelled';
        if (error instanceof DexClientError && error.hasCode('PARTY_PROOF_PENDING')) {
          retryIntervalMs = confirmationIntervalMs;
          scheduleConfirmation();
          if (showingConfirmationError) update({ error: null });
          return 'pending';
        }
        const transient =
          timeout.aborted ||
          (error instanceof DexClientError &&
            (error.kind === 'network' || retryableStatuses.includes(error.status ?? 0)));
        showError(error, 'confirmation');
        if (transient && !isCancelled()) {
          scheduleConfirmation(retryIntervalMs);
          retryIntervalMs = Math.min(retryIntervalMs * 2, maxRetryIntervalMs);
        }
        return 'failed';
      } finally {
        if (confirmation?.controller === controller) {
          confirmation = undefined;
          update({});
        }
      }
    });
    confirmation = { controller, result };
    update({});
    return result;
  }
  async function submitProof(
    activeWallet: Cip103Wallet,
    partyId: string,
    pending: PartyChallenge | undefined,
    signal: AbortSignal,
  ) {
    const challenge = pending ?? (await api.challengeParty(onboardingId, { partyId }));
    signal.throwIfAborted();
    if (challenge.partyId !== partyId) throw new Error('The venue returned a challenge for another party.');
    if (challenge.templateId !== PING_TEMPLATE_ID)
      throw new Error('The venue returned a challenge for another template.');
    const accountReadId = await refreshAccounts();
    signal.throwIfAborted();
    if (accountReadId !== latestAccountReadId)
      throw new Error('Wallet accounts changed. Review the Party ID and try again.');
    const issue = getPartyIdIssue(partyId);
    if (issue) throw new Error(issue);
    if (isPreparationExpired(challenge.expiresAt))
      throw new Error(
        'The challenge expired before wallet approval. ' + (pending ? 'Check confirmation.' : 'Link the party again.'),
      );
    // A reopened approval can reuse the preparation while the old reply is still in flight.
    const submitted = { ...challenge };
    setProof(submitted);
    update({});
    const isStillSubmitted = () => !signal.aborted && proof === submitted;
    if (!isStillSubmitted()) return;
    const onFailure = (cause: unknown) => {
      if (!isStillSubmitted()) return;
      const declined = isUserRejection(cause);
      if (declined) setProof(null);
      const fallback = declined ? 'The wallet declined the transaction.' : requestFailedMessage;
      update({ error: cause instanceof Error ? cause.message : fallback });
    };
    try {
      scheduleConfirmation();
      approving = true;
      await activeWallet.approvePing(challenge, onFailure, pending ? true : undefined);
      return submitted;
    } catch (cause) {
      onFailure(cause);
    } finally {
      approving = false;
    }
  }
  async function authorizeLink(partyId: string, pending?: PartyChallenge) {
    const activeWallet = wallet;
    const submitted = await run(async (signal) => {
      activeWallet?.reserve?.();
      try {
        if (pending && ((await checkProof(true)) !== 'pending' || signal.aborted || proof !== pending)) return;
        if (!activeWallet) {
          chooseIntent('existing');
          return;
        }
        return await submitProof(activeWallet, partyId, pending, signal);
      } finally {
        activeWallet?.release?.();
      }
    });
    if (submitted && proof === submitted && state.phase === 'party') await checkProof();
  }
  async function link() {
    if (state.phase !== 'party' || state.busy) return;
    if (state.submitted) {
      await checkProof(true);
      return;
    }
    if (!wallet) return;
    const { partyId } = state;
    const issue = getPartyIdIssue(partyId);
    if (issue) {
      update({ error: issue });
      return;
    }
    await authorizeLink(partyId);
  }
  function resumeChallenge(challenge: PartyChallenge) {
    if (challenge.preparationId === loadWalletSession(dismissedKey)) return;
    setProof(challenge);
    update({ phase: 'party', intent: state.intent ?? 'existing', partyId: challenge.partyId });
    return checkProof();
  }
  async function connectSnap(signal: AbortSignal) {
    await snapConnection.connectSnap();
    if (signal.aborted) return;
    const { snapSession, error } = snapConnection.getSnapshot();
    if (!snapSession) throw error ?? new Error('Connect MetaMask to continue.');
    const snap = { wallet: snapSession.wallet, isCurrent: () => !signal.aborted && snapSession.isCurrent() };
    unsubscribe = snapConnection.subscribe(() => {
      if (!snap.isCurrent()) onDisconnected();
    });
    update({ phase: 'snap', snapSession: snap });
  }
  async function connectCip103(signal: AbortSignal, resumingParty: string) {
    const choice = await pickCip103Wallet(state.gatewayUrl, signal);
    if (!choice) return;
    if (signal.aborted) {
      if (choice.kind === 'gateway') choice.pickerWindow.close();
      return;
    }
    const selected = await createCip103Wallet(choice, config.gatewayUrl, signal);
    if (lifetime.signal !== signal || lifetime.signal.aborted) {
      selected.dispose();
      return;
    }
    wallet = selected;
    if (choice.kind === 'gateway') {
      update({ gatewayUrl: choice.url });
      saveWalletSession(storageKeyPrefix + ':gateway', choice.url);
    }
    const activeWallet = wallet;
    attemptKey =
      storageKeyPrefix +
      ':' +
      JSON.stringify([state.intent, choice.kind, choice.kind === 'gateway' ? new URL(choice.url).href : choice.id]);
    const partyId = resumingParty || loadWalletSession(attemptKey + ':party') || '';
    const create = state.intent === 'create';
    const creating = create && !partyId && !loadWalletSession(attemptKey + ':opened');
    if (create && choice.kind === 'gateway' && activeWallet.openCreation) {
      const user = await api.ensureWalletUser({
        signal: AbortSignal.any([signal, AbortSignal.timeout(requestTimeoutMs)]),
      });
      signal.throwIfAborted();
      if (choice.pickerWindow.closed) throw new Error(walletWindowClosedMessage);
      await activeWallet.connect({ userId: user.userId, openForm: creating });
      signal.throwIfAborted();
      if (creating) saveWalletSession(attemptKey + ':opened', 'yes');
    } else {
      await activeWallet.connect();
    }
    signal.throwIfAborted();
    unsubscribe = activeWallet.subscribe(
      () => {
        if (signal.aborted) return;
        void refreshAccounts().catch(() => {
          if (!signal.aborted) update({ error: 'Could not refresh your wallet accounts. Try again.' });
        });
      },
      (reason) => {
        if (!signal.aborted) onDisconnected(reason);
      },
    );
    await refreshAccounts();
    signal.throwIfAborted();
    if (creating && !activeWallet.openCreation && !activeWallet.creationInstructions) {
      update({
        offerManualCreation: true,
        error:
          'This wallet has no integrated party creation form. If you can create a party in your wallet, continue there, or choose another wallet.',
      });
      return;
    }
    const instructions =
      activeWallet.creationInstructions ?? (activeWallet.openCreation ? gatewayCreationMessage : manualCreationMessage);
    update({
      phase: 'party',
      partyId,
      canReopenCreation: create && !!activeWallet.openCreation,
      creationInstructions: create ? instructions : null,
    });
    if (state.submitted) void checkProof();
  }
  if (pendingPartyChallenge) void resumeChallenge(pendingPartyChallenge);
  return {
    getSnapshot: (): Readonly<typeof state> => state,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    chooseIntent,
    connect(id: string) {
      if (state.phase !== 'wallet' || !state.intent || state.busy) return Promise.resolve();
      const selected = state.options.find((option) => option.id === id);
      if (!selected || selected.disabledReason) return Promise.resolve();
      const resumingParty = state.submitted ? state.partyId : '';
      resetSession(selected.id !== 'snap');
      update({ ...emptySession, partyId: resumingParty });
      return run((signal) => (selected.id === 'snap' ? connectSnap(signal) : connectCip103(signal, resumingParty)));
    },
    startCreation() {
      if (state.phase !== 'wallet' || !state.offerManualCreation) return;
      return run(() => {
        saveWalletSession(attemptKey + ':opened', 'yes');
        update({ phase: 'party', offerManualCreation: false, creationInstructions: manualCreationMessage });
      });
    },
    reopenCreation() {
      if (state.phase === 'party' && state.canReopenCreation && !state.submitted)
        return run(() => {
          wallet?.openCreation?.();
        });
    },
    chooseParty(partyId: string) {
      if (state.phase !== 'party' || state.busy || state.submitted) return;
      saveWalletSession(attemptKey + ':party', partyId);
      update({ partyId, error: null });
    },
    refreshAccounts: () =>
      run(async () => {
        await refreshAccounts();
      }),
    link,
    async authorizeAgain() {
      if (state.phase === 'party' && !state.busy && proof) await authorizeLink(proof.partyId, proof);
    },
    async changeParty() {
      if (!proof || state.phase !== 'party' || state.discarding) return;
      const { preparationId } = proof;
      if (state.busy) {
        resetSession();
        update({ busy: false, accounts: [] });
      }
      stopChecking();
      await run(async (signal) => {
        update({ discarding: true });
        try {
          const timeout = AbortSignal.timeout(requestTimeoutMs);
          const current = await api
            .discardPartyChallenge(onboardingId, { preparationId }, { signal: AbortSignal.any([signal, timeout]) })
            .catch(async (error: unknown) => {
              if (
                signal.aborted ||
                (!timeout.aborted &&
                  !(error instanceof DexClientError && (error.kind === 'network' || error.kind === 'response')))
              ) {
                throw error;
              }
              const latest = await api
                .loadOnboarding(onboardingId, {
                  signal: AbortSignal.any([signal, AbortSignal.timeout(requestTimeoutMs)]),
                })
                .catch(() => null);
              if (!latest || latest.pendingPartyChallenge?.preparationId === preparationId) throw error;
              return latest;
            });
          signal.throwIfAborted();
          if (current.verifiedPartyId) {
            markVerified(current.verifiedPartyId);
            return;
          }
          saveWalletSession(dismissedKey, preparationId);
          setProof(null);
          if (attemptKey) saveWalletSession(attemptKey + ':party', null);
          if (!wallet) chooseIntent('existing');
          else update({ partyId: '' });
          onChanged();
        } finally {
          if (!signal.aborted) update({ discarding: false });
        }
      });
    },
    syncOnboarding(next: Onboarding) {
      if (state.phase === 'verified' || next.id !== onboardingId || next.accountId !== accountId) return;
      const enteredConflict = status !== 'PARTY_CONFLICT' && next.status === 'PARTY_CONFLICT';
      const newCandidate =
        next.pendingPartyChallenge?.preparationId !== pendingPartyChallenge?.preparationId &&
        next.pendingPartyChallenge;
      status = next.status;
      pendingPartyChallenge = next.pendingPartyChallenge;
      if (enteredConflict) {
        setProof(null);
        chooseIntent(null);
      }
      if (newCandidate && state.phase === 'intent' && !state.busy && !proof) void resumeChallenge(newCandidate);
    },
    goBack: () => {
      if (!state.discarding) chooseIntent(state.phase === 'wallet' && !state.busy ? null : state.intent);
    },
    dispose() {
      proof = null;
      resetSession(snapConnection.getSnapshot().connecting);
      listeners.clear();
      if (!config.snapConnection) snapConnection.dispose();
    },
  };
}
