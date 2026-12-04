import type {
  CantonWallet,
  createPartyWizard,
  PartyWallet,
  WalletConnection,
  WalletConnectionState,
} from '@canton-dex/client/wallets';
import { vi } from 'vitest';

type Wizard = ReturnType<typeof createPartyWizard>;
type WizardState = ReturnType<Wizard['getSnapshot']>;

export const snapOption = { id: 'snap', label: 'MetaMask + Canton Snap' } as const;
export const cantonWalletOption = { id: 'cip103', label: 'Canton wallet (CIP-0103)' } as const;

/** A connected Canton Snap. Its prompts are mocks without an answer: pass the ones the test drives. */
export function cantonWalletForTest<T extends Partial<CantonWallet> = object>(overrides: T = {} as T) {
  const wallet = {
    status: vi.fn<CantonWallet['status']>().mockResolvedValue('connected'),
    connect: vi.fn<CantonWallet['connect']>().mockResolvedValue(undefined),
    subscribe: vi.fn<CantonWallet['subscribe']>().mockResolvedValue(() => {}),
    publicKey: vi.fn<CantonWallet['publicKey']>(),
    signClaim: vi.fn<CantonWallet['signClaim']>(),
    signTopology: vi.fn<CantonWallet['signTopology']>(),
  };
  return Object.assign(wallet, overrides) satisfies CantonWallet;
}

/** A connected CIP-0103 wallet that approves every request. Pass the accounts it exposes. */
export function partyWalletForTest<T extends Partial<PartyWallet> = object>(overrides: T = {} as T) {
  const wallet = {
    requiresPrimary: true as boolean,
    connect: vi.fn<PartyWallet['connect']>().mockResolvedValue(undefined),
    accounts: vi.fn<PartyWallet['accounts']>().mockResolvedValue([]),
    approvePing: vi.fn<PartyWallet['approvePing']>().mockResolvedValue(undefined),
    approveTransaction: vi.fn<PartyWallet['approveTransaction']>().mockResolvedValue(undefined),
    subscribe: vi.fn<PartyWallet['subscribe']>(() => () => {}),
    dispose: vi.fn<PartyWallet['dispose']>(),
  };
  return Object.assign(wallet, overrides) satisfies PartyWallet;
}

function snapshotSource<T>(initial: T) {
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

export function walletConnectionForTest(identity: string | null = null) {
  const source = snapshotSource<WalletConnectionState>({
    identity,
    session: null,
    partyWallet: null,
    connecting: false,
    error: null,
  });
  return {
    ...source,
    setIdentity: vi.fn<WalletConnection['setIdentity']>((next) => {
      source.setSnapshot({ identity: next });
    }),
    connect: vi.fn<WalletConnection['connect']>().mockResolvedValue(undefined),
    connectCanton: vi.fn<WalletConnection['connectCanton']>().mockResolvedValue(undefined),
    usePartyWallet: vi.fn<WalletConnection['usePartyWallet']>(),
    disconnect: vi.fn<WalletConnection['disconnect']>(),
    dispose: vi.fn<WalletConnection['dispose']>(),
  } satisfies WalletConnection;
}

export function partyWizardForTest(initial: Partial<WizardState> = {}) {
  const source = snapshotSource<WizardState>({
    phase: 'intent',
    intent: null,
    options: [snapOption, cantonWalletOption],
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
    selectParty: vi.fn<Wizard['selectParty']>(),
    refreshAccounts: vi.fn<Wizard['refreshAccounts']>().mockResolvedValue(undefined),
    link: vi.fn<Wizard['link']>().mockResolvedValue(undefined),
    authorizeAgain: vi.fn<Wizard['authorizeAgain']>().mockResolvedValue(undefined),
    changeParty: vi.fn<Wizard['changeParty']>().mockResolvedValue(undefined),
    syncRequest: vi.fn<Wizard['syncRequest']>(),
    back: vi.fn<Wizard['back']>(),
    dispose: vi.fn<Wizard['dispose']>(),
  } satisfies Wizard;
}
