import type {
  SnapWallet,
  createPartySetupWizard,
  Cip103Wallet,
  WalletConnection,
  WalletConnectionState,
} from '@canton-dex/client/wallets';
import { vi } from 'vitest';

type Wizard = ReturnType<typeof createPartySetupWizard>;
type WizardState = ReturnType<Wizard['getSnapshot']>;

export const snapOption = { id: 'snap', label: 'MetaMask + Canton Snap' } as const;
export const cip103Option = { id: 'cip103', label: 'CIP-0103 wallet' } as const;

export const createUserRejection = () =>
  Object.assign(new Error('You rejected the request in your wallet.'), { code: 4001 });

/** A connected Canton Snap. Its prompts are mocks without an answer: pass the ones the test drives. */
export function createSnapWalletForTest<T extends Partial<SnapWallet> = object>(overrides: T = {} as T) {
  const wallet = {
    loadStatus: vi.fn<SnapWallet['loadStatus']>().mockResolvedValue('connected'),
    connect: vi.fn<SnapWallet['connect']>().mockResolvedValue(undefined),
    subscribe: vi.fn<SnapWallet['subscribe']>().mockResolvedValue(() => {}),
    loadPublicKey: vi.fn<SnapWallet['loadPublicKey']>(),
    signClaim: vi.fn<SnapWallet['signClaim']>(),
    signDeposit: vi.fn<SnapWallet['signDeposit']>(),
    signWithdrawal: vi.fn<SnapWallet['signWithdrawal']>(),
    signSwap: vi.fn<SnapWallet['signSwap']>(),
    signSwapRecovery: vi.fn<SnapWallet['signSwapRecovery']>(),
    signTopology: vi.fn<SnapWallet['signTopology']>(),
  };
  return Object.assign(wallet, overrides) satisfies SnapWallet;
}

/** A connected CIP-0103 wallet that approves every request. Pass the accounts it exposes. */
export function createCip103WalletForTest<T extends Partial<Cip103Wallet> = object>(overrides: T = {} as T) {
  const wallet = {
    requiresPrimary: true as boolean,
    connect: vi.fn<Cip103Wallet['connect']>().mockResolvedValue(undefined),
    listAccounts: vi.fn<Cip103Wallet['listAccounts']>().mockResolvedValue([]),
    loadContract: vi.fn<Cip103Wallet['loadContract']>(),
    listHoldings: vi.fn<Cip103Wallet['listHoldings']>().mockResolvedValue([]),
    approvePing: vi.fn<Cip103Wallet['approvePing']>().mockResolvedValue(undefined),
    approveTransaction: vi.fn<Cip103Wallet['approveTransaction']>().mockResolvedValue(undefined),
    watchRejection: vi.fn<NonNullable<Cip103Wallet['watchRejection']>>().mockReturnValue(vi.fn()),
    subscribe: vi.fn<Cip103Wallet['subscribe']>(() => () => {}),
    dispose: vi.fn<Cip103Wallet['dispose']>(),
  };
  return Object.assign(wallet, overrides) satisfies Cip103Wallet;
}

function createSnapshotSource<T>(initial: T) {
  let snapshot = initial;
  const listeners = new Set<() => void>();
  return {
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    setSnapshot(changes: Partial<T>) {
      snapshot = { ...snapshot, ...changes };
      for (const listener of listeners) listener();
    },
  };
}

export function createWalletConnectionForTest(identity: string | null = null) {
  const source = createSnapshotSource<WalletConnectionState>({
    identity,
    snapSession: null,
    cip103Wallet: null,
    connecting: false,
    error: null,
  });
  return {
    ...source,
    setIdentity: vi.fn<WalletConnection['setIdentity']>((next) => {
      source.setSnapshot({ identity: next });
    }),
    connectSnap: vi.fn<WalletConnection['connectSnap']>().mockResolvedValue(undefined),
    connectCip103: vi.fn<WalletConnection['connectCip103']>().mockResolvedValue(undefined),
    adoptCip103Wallet: vi.fn<WalletConnection['adoptCip103Wallet']>(),
    disconnect: vi.fn<WalletConnection['disconnect']>(),
    dispose: vi.fn<WalletConnection['dispose']>(),
  } satisfies WalletConnection;
}

export function createPartySetupWizardForTest(initial: Partial<WizardState> = {}) {
  const source = createSnapshotSource<WizardState>({
    phase: 'intent',
    intent: null,
    options: [snapOption, cip103Option],
    gatewayUrl: '',
    snapSession: null,
    accounts: [],
    partyId: '',
    partyIdIssue: null,
    submitted: false,
    checkingProof: false,
    discarding: false,
    canLink: false,
    creationInstructions: null,
    canReopenCreation: false,
    offerManualCreation: false,
    busy: false,
    error: null,
    ...initial,
  });
  return {
    ...source,
    chooseIntent: vi.fn<Wizard['chooseIntent']>(),
    connect: vi.fn<Wizard['connect']>().mockResolvedValue(undefined),
    startCreation: vi.fn<Wizard['startCreation']>().mockResolvedValue(undefined),
    reopenCreation: vi.fn<Wizard['reopenCreation']>().mockResolvedValue(undefined),
    chooseParty: vi.fn<Wizard['chooseParty']>(),
    refreshAccounts: vi.fn<Wizard['refreshAccounts']>().mockResolvedValue(undefined),
    link: vi.fn<Wizard['link']>().mockResolvedValue(undefined),
    authorizeAgain: vi.fn<Wizard['authorizeAgain']>().mockResolvedValue(undefined),
    changeParty: vi.fn<Wizard['changeParty']>().mockResolvedValue(undefined),
    syncOnboarding: vi.fn<Wizard['syncOnboarding']>(),
    goBack: vi.fn<Wizard['goBack']>(),
    dispose: vi.fn<Wizard['dispose']>(),
  } satisfies Wizard;
}
