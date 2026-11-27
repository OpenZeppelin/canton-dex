import { DexClientError, type DexClient } from '../client.js';
import { isPartyId, isPreparationExpired, type Onboarding, type PartyChallengeRequest } from '@canton-dex/shared';
import { createWalletConnection, type WalletConnection } from './connection.js';
import { gatewayWallet } from './gateway.js';
import { selectCantonWallet } from './picker.js';
import {
  pingCommands,
  readWalletSession,
  writeWalletSession,
  type PartyAccount,
  type PartyWallet,
} from './party-wallet.js';
import { createSnapRegistration } from './snap-registration.js';
import { isUserRejection } from './wallet.js';

type Intent = 'create' | 'existing';
type Phase = 'intent' | 'wallet' | 'create' | 'party' | 'snap' | 'confirmed';
type ProofCheck = 'pending' | 'confirmed' | 'stopped' | 'stale';
type PendingProof = { partyId: string };
interface WalletOption {
  readonly id: 'snap' | 'cip103';
  readonly label: string;
  readonly disabledReason?: string | undefined;
}

interface Config {
  request: Onboarding;
  onboarding: DexClient['onboarding'];
  gatewayUrl?: string | undefined;
  onChanged: () => void;
  snapConnection?: WalletConnection | undefined;
}

const confirmationInterval = 2500;
const maxRetryInterval = 10_000;

function options(intent: Intent | null, status: Onboarding['status']): readonly WalletOption[] {
  return [
    {
      id: 'snap',
      label: 'MetaMask + Canton Snap',
      disabledReason:
        status === 'PARTY_CONFLICT'
          ? 'This registration conflicts with another party. Choose a CIP-0103 wallet to continue.'
          : intent === 'existing'
            ? 'The Canton Snap registers new parties. Choose a CIP-0103 wallet to link an existing party.'
            : undefined,
    },
    { id: 'cip103', label: 'Canton wallet (CIP-0103)' },
  ];
}

const emptySession = {
  accounts: [] as readonly string[],
  partyId: '',
  partyIdIssue: null as string | null,
  submitted: false,
  checkingProof: false,
  canLink: false,
  creationInstructions: null as string | null,
  canReopenCreation: false,
  offerManualCreation: false,
  busy: false,
  error: null as string | null,
};

const manualCreation = 'Create the party in your wallet, return here and refresh your accounts.';

/** Owns wallet selection, authorization and resumption for one trader's approved request. */
export function createPartyWizard(config: Config) {
  const { onboarding, onChanged } = config;
  let request = config.request;
  const { accountId, id: requestId } = request;
  const storageKeyPrefix = 'canton-dex:party:' + JSON.stringify([accountId, requestId]);
  const dismissedKey = storageKeyPrefix + ':dismissed';
  let dismissedParty = readWalletSession(dismissedKey);
  let observedParty = request.pendingPartyId;
  let proof: PendingProof | null = null;
  const lastIntent = request.status === 'PARTY_CONFLICT' ? null : readWalletSession(storageKeyPrefix + ':intent');
  const intent: Intent | null = lastIntent === 'create' || lastIntent === 'existing' ? lastIntent : null;
  const phase: Phase = intent ? 'wallet' : 'intent';
  let state = {
    ...emptySession,
    intent,
    phase: phase as Phase,
    options: options(intent, request.status),
    gatewayUrl: readWalletSession(storageKeyPrefix + ':gateway') ?? config.gatewayUrl ?? '',
  };
  const listeners = new Set<() => void>();
  const snapConnection = config.snapConnection ?? createWalletConnection(accountId);
  let snapRegistration: ReturnType<typeof createSnapRegistration> | undefined;
  let picker: AbortController | undefined;
  let wallet: PartyWallet | undefined;
  let accounts: readonly PartyAccount[] = [];
  let attemptKey = '';
  let generation = 0;
  let latestAccountReadId = 0;
  let unsubscribe: (() => void) | undefined;
  let checkTimer: ReturnType<typeof setTimeout> | undefined;

  let confirmation: { controller: AbortController; result: Promise<ProofCheck> } | undefined;
  let retryInterval = confirmationInterval;

  function update(changes: Partial<typeof state>) {
    const next = { ...state, ...changes };
    const { partyId } = next;
    const submitted = !!partyId && proof?.partyId === partyId;
    const issue = next.phase === 'party' && partyId && !submitted ? partyIdIssue(partyId) : null;
    const checkingProof = confirmation !== undefined;
    const canLink =
      next.phase === 'party' && !next.busy && !checkingProof && (submitted || (!!wallet && !!partyId && !issue));
    state = { ...next, submitted, checkingProof, partyIdIssue: issue, canLink };
    for (const listener of listeners) listener();
  }
  function resetSession(leaveSnap = state.phase === 'snap' || snapConnection.getSnapshot().connecting) {
    ++generation;
    stopChecking();
    picker?.abort();
    picker = undefined;
    unsubscribe?.();
    unsubscribe = undefined;
    wallet?.dispose();
    wallet = undefined;
    if (leaveSnap) snapConnection.disconnect();
    snapRegistration?.dispose();
    snapRegistration = undefined;
    accounts = [];
  }
  function chooseIntent(intent: Intent | null, error: string | null = null) {
    if (state.phase === 'confirmed') return;
    resetSession();
    writeWalletSession(storageKeyPrefix + ':intent', intent);
    update({
      ...emptySession,
      intent,
      phase: intent ? 'wallet' : 'intent',
      options: options(intent, request.status),
      error,
      partyId: intent ? (proof?.partyId ?? '') : '',
    });
  }
  function disconnected() {
    chooseIntent(state.intent, 'The wallet account or network changed. Connect again.');
  }
  async function run(work: (current: () => boolean) => unknown) {
    if (state.busy) return;
    const startingGeneration = generation;
    const current = () => generation === startingGeneration;
    update({ busy: true, error: null });
    try {
      await work(current);
    } catch (cause) {
      if (!current()) return;
      showError(cause);
    } finally {
      if (current()) update({ busy: false });
    }
  }
  function showError(cause: unknown) {
    const invalidProof =
      state.phase === 'party' &&
      proof &&
      cause instanceof DexClientError &&
      cause.hasCode('PARTY_CHALLENGE_EXPIRED', 'PARTY_CHALLENGE_REPLACED', 'PARTY_ALREADY_LINKED');
    if (invalidProof) setProof(null);
    const error = cause instanceof Error ? cause.message : 'The wallet request failed.';
    if (state.phase === 'wallet' || (invalidProof && !wallet)) chooseIntent(state.intent, error);
    else update({ error });
  }
  function partyIdIssue(partyId: string) {
    if (!isPartyId(partyId)) return 'Enter the complete Party ID, including its namespace.';
    if (accounts.some((account) => account.partyId === partyId && account.disabled))
      return 'Your wallet has disabled this party.';
    if (wallet?.requiresPrimary && !accounts.some((account) => account.partyId === partyId && account.primary))
      return 'Set this party as primary in your wallet before linking it.';
    return null;
  }
  function checkParty(partyId: string) {
    const issue = partyIdIssue(partyId);
    if (issue) throw new Error(issue);
  }
  async function refreshAccounts() {
    const activeWallet = wallet;
    if (!activeWallet) return;
    const readId = ++latestAccountReadId;
    const isCurrentRead = () => activeWallet === wallet && readId === latestAccountReadId;
    const latest = await activeWallet.accounts().catch((cause: unknown) => {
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
  function setProof(next: PendingProof | null) {
    stopChecking();
    retryInterval = confirmationInterval;
    proof = next;
  }
  function rememberDismissal(partyId: string | null) {
    if (partyId !== dismissedParty) writeWalletSession(dismissedKey, partyId);
    dismissedParty = partyId;
  }
  function scheduleConfirmation(delay = confirmationInterval) {
    clearTimeout(checkTimer);
    checkTimer = setTimeout(() => {
      if (!proof || state.phase !== 'party') return;
      if (state.busy) scheduleConfirmation();
      else void checkProof();
    }, delay);
  }
  function checkProof(manual = false): Promise<ProofCheck> {
    const pending = proof;
    if (!pending || pending.partyId !== state.partyId) return Promise.resolve('stale');
    if (confirmation) return confirmation.result;
    if (manual) retryInterval = confirmationInterval;
    clearTimeout(checkTimer);
    const controller = new AbortController();
    const cancelled = () => controller.signal.aborted;
    const result = Promise.resolve().then(async (): Promise<ProofCheck> => {
      if (cancelled()) return 'stale';
      const timeout = AbortSignal.timeout(30_000);
      const signal = AbortSignal.any([controller.signal, timeout]);
      try {
        await onboarding.confirmPartyProof(requestId, pending, { signal });
        if (cancelled()) return 'stale';
        if (attemptKey) writeWalletSession(attemptKey + ':party', null);
        writeWalletSession(storageKeyPrefix + ':intent', null);
        rememberDismissal(null);
        setProof(null);
        resetSession();
        update({ ...emptySession, phase: 'confirmed', partyId: pending.partyId });
        onChanged();
        return 'confirmed';
      } catch (error) {
        if (cancelled()) return 'stale';
        if (error instanceof DexClientError && error.hasCode('PARTY_PROOF_PENDING')) {
          retryInterval = confirmationInterval;
          scheduleConfirmation();
          return 'pending';
        }
        const transient =
          timeout.aborted ||
          (error instanceof DexClientError &&
            (error.kind === 'network' || [408, 429, 500, 502, 503, 504].includes(error.status ?? 0)));
        showError(error);
        if (transient && !cancelled()) {
          scheduleConfirmation(retryInterval);
          retryInterval = Math.min(retryInterval * 2, maxRetryInterval);
        }
        return 'stopped';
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
  function openCreation() {
    if (state.phase !== 'create' && !(state.phase === 'wallet' && state.offerManualCreation)) return;
    return run(() => {
      wallet?.create?.();
      writeWalletSession(attemptKey + ':opened', 'yes');
      update({
        phase: 'party',
        offerManualCreation: false,
        creationInstructions: state.offerManualCreation ? manualCreation : state.creationInstructions,
      });
    });
  }
  async function submitProof(activeWallet: PartyWallet, input: PartyChallengeRequest, current: () => boolean) {
    const { partyId } = input;
    const challenge = await onboarding.challengeParty(requestId, input);
    if (!current()) return;
    if (challenge.partyId !== partyId) throw new Error('The venue returned a challenge for another party.');
    const commands = await pingCommands(challenge);
    if (!current()) return;
    const accountReadId = await refreshAccounts();
    if (!current()) return;
    if (accountReadId !== latestAccountReadId)
      throw new Error('Wallet accounts changed. Review the Party ID and try again.');
    checkParty(partyId);
    if (isPreparationExpired(challenge.expiresAt))
      throw new Error(
        'The challenge expired before wallet approval. ' +
          (input.resume ? 'Check confirmation.' : 'Link the party again.'),
      );
    const submitted = { partyId };
    rememberDismissal(null);
    setProof(submitted);
    update({});
    if (!current() || proof !== submitted) return;
    const onFailure = (cause: unknown) => {
      if (!current() || proof !== submitted) return;
      const declined = isUserRejection(cause);
      if (declined) setProof(null);
      update({
        error:
          cause instanceof Error
            ? cause.message
            : declined
              ? 'The wallet declined the transaction.'
              : 'The wallet request failed.',
      });
    };
    try {
      await activeWallet.submit(commands, onFailure, input.resume);
      return submitted;
    } catch (cause) {
      onFailure(cause);
      if (current() && proof === submitted) scheduleConfirmation();
    }
  }
  async function withApproval(
    activeWallet: PartyWallet | undefined,
    action: (current: () => boolean) => Promise<PendingProof | undefined>,
  ) {
    let submitted: PendingProof | undefined;
    await run(async (current) => {
      activeWallet?.reserve?.();
      try {
        const result = await action(current);
        if (current()) submitted = result;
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
    const activeWallet = wallet;
    if (!activeWallet) return;
    const { partyId } = state;
    const issue = partyIdIssue(partyId);
    if (issue) {
      update({ error: issue });
      return;
    }
    if (dismissedParty === partyId) {
      rememberDismissal(null);
      await resume(partyId);
      return;
    }
    await withApproval(activeWallet, (current) => submitProof(activeWallet, { partyId }, current));
  }
  async function authorizeAgain() {
    const pending = proof;
    if (state.phase !== 'party' || state.busy || !pending) return;
    const activeWallet = wallet;
    await withApproval(activeWallet, async (current) => {
      if ((await checkProof(true)) !== 'pending' || !current() || pending !== proof) return;
      if (!activeWallet) {
        chooseIntent('existing');
        return;
      }
      return submitProof(activeWallet, { partyId: pending.partyId, resume: true }, current);
    });
  }
  function resume(partyId: string) {
    if (partyId === dismissedParty) return;
    rememberDismissal(null);
    setProof({ partyId });
    update({ phase: 'party', intent: state.intent ?? 'existing', partyId });
    return checkProof();
  }
  async function connectSnap(current: () => boolean) {
    await snapConnection.connect();
    if (!current()) return;
    const { session, error } = snapConnection.getSnapshot();
    if (!session) throw error ?? new Error('Connect MetaMask to continue.');
    const snap = { wallet: session.wallet, isCurrent: () => current() && session.isCurrent() };
    snapRegistration = createSnapRegistration(
      onboarding,
      snap,
      () => {
        update({});
        onChanged();
      },
      request,
    );
    unsubscribe = snapConnection.subscribe(() => {
      if (!snap.isCurrent()) disconnected();
    });
    update({ phase: 'snap' });
  }
  async function connectCip103(current: () => boolean, resumingParty: string) {
    const controller = new AbortController();
    picker = controller;
    const choice = await selectCantonWallet(state.gatewayUrl, controller.signal);
    if (picker === controller) picker = undefined;
    if (!choice) return;
    if (!current()) {
      if (choice.kind === 'gateway') choice.pickerWindow.close();
      return;
    }
    if (choice.kind === 'gateway') {
      wallet = gatewayWallet(choice.url, config.gatewayUrl, choice.pickerWindow);
      update({ gatewayUrl: choice.url });
      writeWalletSession(storageKeyPrefix + ':gateway', choice.url);
    } else {
      const { extensionWallet } = await import('./extensions.js');
      if (!current()) return;
      wallet = extensionWallet(choice.target);
    }
    const activeWallet = wallet;
    attemptKey =
      storageKeyPrefix +
      ':' +
      JSON.stringify([state.intent, choice.kind, choice.kind === 'gateway' ? new URL(choice.url).href : choice.id]);
    await activeWallet.connect();
    if (!current()) return;
    unsubscribe = activeWallet.subscribe(
      () => {
        void refreshAccounts().catch(() => {
          if (current()) update({ error: 'Could not refresh your wallet accounts. Try again.' });
        });
      },
      () => {
        if (current()) disconnected();
      },
    );
    await refreshAccounts();
    if (!current()) return;
    const partyId = resumingParty || readWalletSession(attemptKey + ':party') || '';
    const creating = state.intent === 'create' && !readWalletSession(attemptKey + ':opened');
    if (creating && !activeWallet.create && !activeWallet.creationInstructions) {
      update({
        offerManualCreation: true,
        error:
          'This wallet has no integrated party creation form. If you can create a party in your wallet, continue there, or choose another wallet.',
      });
      return;
    }
    update({
      phase: creating && activeWallet.create ? 'create' : 'party',
      partyId,
      canReopenCreation: state.intent === 'create' && !!activeWallet.create,
      offerManualCreation: false,
      creationInstructions:
        state.intent === 'create'
          ? (activeWallet.creationInstructions ?? (activeWallet.create ? null : manualCreation))
          : null,
    });
    if (state.submitted) void checkProof();
  }
  if (observedParty) void resume(observedParty);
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
      return run((current) => (selected.id === 'snap' ? connectSnap(current) : connectCip103(current, resumingParty)));
    },
    startCreation: openCreation,
    reopenCreation() {
      if (state.phase === 'party' && state.canReopenCreation && !state.submitted)
        return run(() => {
          wallet?.create?.();
        });
    },
    selectParty(partyId: string) {
      if (state.phase !== 'party' || state.busy || state.submitted) return;
      writeWalletSession(attemptKey + ':party', partyId);
      update({ partyId, error: null });
    },
    refreshAccounts: () =>
      run(async () => {
        await refreshAccounts();
      }),
    link,
    authorizeAgain,
    changeParty() {
      if (!proof || state.phase !== 'party') return;
      rememberDismissal(proof.partyId);
      setProof(null);
      if (attemptKey) writeWalletSession(attemptKey + ':party', null);
      if (!wallet || state.busy) chooseIntent('existing');
      else update({ partyId: '', error: null });
    },
    snapView: (index: string) => snapRegistration?.view(index),
    changeSnapKeyIndex() {
      snapRegistration?.changeKeyIndex();
      update({ error: null });
    },
    submitSnap: (index: string) => run(() => snapRegistration?.submit(index)),
    syncRequest(next: Onboarding) {
      if (state.phase === 'confirmed' || next.id !== requestId || next.accountId !== accountId) return;
      const enteredConflict = request.status !== 'PARTY_CONFLICT' && next.status === 'PARTY_CONFLICT';
      request = next;
      if (enteredConflict) {
        setProof(null);
        chooseIntent(null);
      }
      const candidate = request.pendingPartyId;
      if (candidate !== observedParty) {
        observedParty = candidate;
        if (candidate && state.phase === 'intent' && !state.busy && !proof) void resume(candidate);
      }
      if (snapRegistration) {
        snapRegistration.syncRequest(request);
        update({});
      }
    },
    back() {
      chooseIntent(state.phase === 'wallet' && !state.busy ? null : state.intent);
    },
    dispose() {
      resetSession(snapConnection.getSnapshot().connecting);
      listeners.clear();
      if (!config.snapConnection) snapConnection.dispose();
    },
  };
}
