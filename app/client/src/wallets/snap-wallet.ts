import {
  formatAmounts,
  type DepositPreparation,
  type DepositQuote,
  type FaucetPreparation,
  type PartyTopology,
  type SnapSwapPreparation,
  type SwapRecoveryPreparation,
  type SwapRequest,
  type SwapSnapPrepare,
  type TokenAmount,
  type WithdrawalPreparation,
  type WithdrawalQuote,
} from '@canton-dex/shared';
import { bytesToHex } from '@canton-dex/shared/bytes';
import satisfies from 'semver/functions/satisfies.js';
import {
  isKeyIndex,
  MAX_KEY_INDEX,
  MIN_SNAP_VERSION,
  toMultiHashHex,
  parseSnapPublicKey,
  parseSnapSignature,
  SNAP_ID,
  type WalletKey,
} from './snap-protocol.js';
import { isRecord } from './helpers.js';
import { isUserRejection, WalletError } from './wallet-errors.js';

const FLASK_RDNS = 'io.metamask.flask';
const EIP6963_ANNOUNCE_PROVIDER_EVENT = 'eip6963:announceProvider';
const EIP6963_REQUEST_PROVIDER_EVENT = 'eip6963:requestProvider';
const OTHER_WALLET_FLAGS = ['isBraveWallet', 'isPhantom', 'isRabby', 'isCoinbaseWallet'];
const WALLET_EVENTS = ['accountsChanged', 'chainChanged', 'disconnect'];
const MAX_CAUSE_DEPTH = 4;
const MAX_FAILURE_MESSAGES = 3;
export const SNAP_VERSION_RANGE = `>=${MIN_SNAP_VERSION}`;

interface RequestArgs {
  method: string;
  params?: unknown;
}

interface Eip1193Provider {
  request(args: RequestArgs): Promise<unknown>;
  on(event: string, listener: () => void): unknown;
  removeListener(event: string, listener: () => void): unknown;
}

function isFlaskProvider(candidate: unknown): candidate is Eip1193Provider {
  return (
    isRecord(candidate) &&
    typeof candidate.request === 'function' &&
    typeof candidate.on === 'function' &&
    typeof candidate.removeListener === 'function' &&
    (candidate.isMetaMask === undefined || candidate.isMetaMask === true) &&
    !OTHER_WALLET_FLAGS.some((flag) => candidate[flag] === true)
  );
}

/** Finds Flask by its EIP-6963 identifier, so another wallet's injected provider is never used. */
function requireFlask(page: Window): Eip1193Provider {
  let flask: Eip1193Provider | undefined;
  const collect = (event: Event) => {
    const detail: unknown = event instanceof CustomEvent ? event.detail : undefined;
    if (
      isRecord(detail) &&
      isRecord(detail.info) &&
      detail.info.rdns === FLASK_RDNS &&
      isFlaskProvider(detail.provider)
    ) {
      flask ??= detail.provider;
    }
  };
  page.addEventListener(EIP6963_ANNOUNCE_PROVIDER_EVENT, collect);
  page.dispatchEvent(new Event(EIP6963_REQUEST_PROVIDER_EVENT));
  page.removeEventListener(EIP6963_ANNOUNCE_PROVIDER_EVENT, collect);
  if (!flask)
    throw new WalletError(
      'missing',
      'MetaMask Flask was not found in this browser. Install it, then reload this page.',
    );
  return flask;
}

/** Collects the messages of an error and of the causes MetaMask nests inside it. */
function collectFailureMessages(cause: unknown, depth = 0): string[] {
  if (typeof cause === 'string') return [cause];
  if (!isRecord(cause) || depth > MAX_CAUSE_DEPTH) return [];
  return (typeof cause.message === 'string' ? [cause.message] : []).concat(
    ...['data', 'cause', 'originalError', 'error'].map((field) => collectFailureMessages(cause[field], depth + 1)),
  );
}

function describeFailure(messages: readonly string[]): string {
  const distinct = [...new Set(messages.map((message) => message.trim()).filter(Boolean))];
  return distinct.slice(0, MAX_FAILURE_MESSAGES).join(' ') || 'no reason given';
}

async function requestRecord(
  provider: Eip1193Provider,
  args: RequestArgs,
  action: string,
): Promise<Record<string, unknown>> {
  let answer: unknown;
  try {
    answer = await provider.request(args);
  } catch (cause) {
    if (cause instanceof WalletError) throw cause;
    const messages = collectFailureMessages(cause);
    if (
      isUserRejection(cause) ||
      messages.some((message) => /(?:^|: )User rejected (?:public key export|topology signing|signing)$/.test(message))
    ) {
      throw new WalletError('rejected', 'You dismissed the MetaMask prompt.', { cause });
    }
    throw new WalletError('snap', `MetaMask could not ${action}: ${describeFailure(messages)}`, { cause });
  }
  if (!isRecord(answer)) throw new WalletError('response', `The Canton Snap gave no answer to ${args.method}.`);
  return answer;
}

/** Returns MetaMask's entry for the Canton Snap, or null when the answer does not mention it. */
async function loadCantonSnapEntry(
  provider: Eip1193Provider,
  args: RequestArgs,
  action: string,
): Promise<Record<string, unknown> | null> {
  const entry = (await requestRecord(provider, args, action))[SNAP_ID];
  if (entry === undefined) return null;
  if (isRecord(entry)) return entry;
  throw new WalletError('response', 'MetaMask described the Canton Snap in a form this app could not read.');
}

function loadInstalledCantonSnap(provider: Eip1193Provider) {
  return loadCantonSnapEntry(provider, { method: 'wallet_getSnaps' }, 'list the Snaps it has');
}

/** Tells why this app cannot use the Snap, or returns undefined when it can. Unknown states are refused. */
function getSnapProblem({ error, id, version, blocked, enabled }: Record<string, unknown>): string | undefined {
  if (error) return `MetaMask refused the Canton Snap: ${describeFailure(collectFailureMessages(error))}`;
  if (id !== SNAP_ID) {
    return `MetaMask answered for ${typeof id === 'string' ? id : 'no Snap this app can name'}, and this app asked for ${SNAP_ID}.`;
  }
  if (typeof version !== 'string' || !satisfies(version, SNAP_VERSION_RANGE)) {
    const installed = typeof version === 'string' ? version : 'of an unnamed version';
    return `MetaMask has Canton Snap ${installed} installed, and this app needs ${MIN_SNAP_VERSION} or later.`;
  }
  if (blocked === true) return 'MetaMask has blocked this Snap, so it cannot be used.';
  if (blocked !== false) return 'MetaMask did not say whether this Snap is blocked, so this app will not use it.';
  if (enabled === false) return 'The Canton Snap is installed but turned off. Turn it on in MetaMask, then try again.';
  if (enabled !== true) return 'MetaMask did not say whether this Snap is turned on, so this app will not use it.';
  return undefined;
}

/** The prepared topology and the party name the operator approved for it. */
export interface TopologyRegistration
  extends Pick<PartyTopology, 'partyId' | 'participantId' | 'topologyTransactions' | 'multiHash'> {
  partyHint: string;
}

export interface SnapWallet {
  /** Reads the current connection without prompting the user. */
  loadStatus(): Promise<'missing' | 'disconnected' | 'connected'>;
  /** Connects the Canton Snap, asking MetaMask to install it if needed. */
  connect(): Promise<void>;
  /** Reports account, network and disconnect events until the returned function is called. */
  subscribe(onChange: () => void): Promise<() => void>;
  loadPublicKey(keyIndex: number): Promise<WalletKey>;
  signSwap(
    preparation: SnapSwapPreparation,
    reviewed: SwapSnapPrepare,
    partyId: string,
    keyIndex: number,
    onBeforeSignature?: () => void,
    getVenueTimeMs?: () => number,
  ): Promise<{ signature: string; fingerprint: string }>;
  signSwapRecovery(
    preparation: SwapRecoveryPreparation,
    reviewed: SwapRequest,
    leg: SwapRecoveryPreparation['leg'],
    partyId: string,
    keyIndex: number,
  ): Promise<{ signature: string; fingerprint: string }>;
  signDeposit(
    preparation: DepositPreparation,
    reviewed: DepositQuote,
    partyId: string,
    keyIndex: number,
  ): Promise<{ signature: string; fingerprint: string }>;
  /** Checks that the prepared transaction is this party's reviewed withdrawal, then asks the Snap to sign its hash. */
  signWithdrawal(
    preparation: WithdrawalPreparation,
    reviewed: WithdrawalQuote,
    partyId: string,
    keyIndex: number,
  ): Promise<{ signature: string; fingerprint: string }>;
  /** Checks that the prepared transaction is this party's claim and that the hash is its own, then asks the Snap to sign. */
  signClaim(
    preparation: FaucetPreparation,
    partyId: string,
    keyIndex: number,
  ): Promise<{ signature: string; fingerprint: string }>;
  /** Checks the registration against the approved party name and wallet key, then asks the Snap to sign. */
  signTopology(
    registration: TopologyRegistration,
    key: WalletKey,
    keyIndex: number,
  ): Promise<{ signature: string; fingerprint: string }>;
}

/** Keeps using the MetaMask provider that authorized this instance's Canton Snap connection. */
export function createSnapWallet(page: Window = window, lifetime?: AbortSignal): SnapWallet {
  let authorized: Promise<Eip1193Provider> | undefined;
  const loadProvider = async () => authorized ?? requireFlask(page);

  async function authorizeSnap() {
    const flask = requireFlask(page);
    let entry = await loadInstalledCantonSnap(flask);
    lifetime?.throwIfAborted();
    if (!entry)
      entry = await loadCantonSnapEntry(
        flask,
        {
          method: 'wallet_requestSnaps',
          params: { [SNAP_ID]: { version: SNAP_VERSION_RANGE } },
        },
        'install the Canton Snap',
      );
    const problem = entry ? getSnapProblem(entry) : 'MetaMask did not install the Canton Snap.';
    if (problem) throw new WalletError('snap', problem);
    return flask;
  }

  async function invokeSnap(
    method: string,
    keyIndex: number,
    hash?: string,
    metadata?: Record<string, string>,
    onBeforeInvoke?: () => void,
  ) {
    if (!isKeyIndex(keyIndex))
      throw new WalletError('response', `Choose a key index between 0 and ${String(MAX_KEY_INDEX)}.`);
    const flask = await loadProvider();
    lifetime?.throwIfAborted();
    onBeforeInvoke?.();
    return requestRecord(
      flask,
      {
        method: 'wallet_invokeSnap',
        params: {
          snapId: SNAP_ID,
          request: {
            method,
            params: hash === undefined ? { keyIndex } : { keyIndex, hash, ...(metadata ? { metadata } : {}) },
          },
        },
      },
      `run ${method}`,
    );
  }

  /** Signs the verified hash. The Snap shows the operation `describe` gives for the verified amounts. */
  async function signVerifiedAmounts<V extends { hash: Uint8Array; amounts: TokenAmount[] }>(
    keyIndex: number,
    recipient: string,
    verification: Promise<V>,
    kind: 'claim' | 'deposit' | 'withdrawal' | 'swap' | 'swap recovery',
    describe: (verified: V) => string,
    onBeforeSignature?: () => void,
  ) {
    const verified = await verification.catch((cause: unknown) => {
      throw new WalletError('response', `The prepared transaction does not match this ${kind}.`, { cause });
    });
    const { hash, amounts } = verified;
    const metadata = {
      operation: describe(verified),
      recipient,
      tokenSymbol: amounts.map(({ instrumentId }) => instrumentId).join(', '),
      amount: formatAmounts(amounts),
    };
    return parseSnapSignature(
      await invokeSnap('canton_signHash', keyIndex, '0x' + bytesToHex(hash), metadata, onBeforeSignature),
    );
  }

  return {
    async loadStatus() {
      try {
        const entry = await loadInstalledCantonSnap(await loadProvider());
        return entry && !getSnapProblem(entry) ? 'connected' : 'disconnected';
      } catch (cause) {
        return cause instanceof WalletError && cause.kind === 'missing' ? 'missing' : 'disconnected';
      }
    },

    async connect() {
      authorized ??= authorizeSnap().catch((cause: unknown) => {
        authorized = undefined;
        throw cause;
      });
      await authorized;
    },

    async subscribe(onChange) {
      const flask = await loadProvider();
      for (const event of WALLET_EVENTS) flask.on(event, onChange);
      return () => {
        for (const event of WALLET_EVENTS) flask.removeListener(event, onChange);
      };
    },

    async loadPublicKey(keyIndex) {
      return parseSnapPublicKey(await invokeSnap('canton_getPublicKey', keyIndex));
    },

    async signDeposit(preparation, reviewed, partyId, keyIndex) {
      const { verifyPreparedDeposit } = await import('@canton-dex/shared/prepared-request');
      const verification = verifyPreparedDeposit(preparation, reviewed, partyId);
      const operation = `Liquidity deposit (minimum ${reviewed.minLpOut} LP)`;
      return signVerifiedAmounts(keyIndex, reviewed.input.poolId, verification, 'deposit', () => operation);
    },

    async signSwap(preparation, reviewed, partyId, keyIndex, onBeforeSignature, getVenueTimeMs) {
      const { verifyPreparedSwap } = await import('@canton-dex/shared/prepared-request');
      const verification = verifyPreparedSwap(preparation, reviewed, partyId, getVenueTimeMs);
      const describe = ({ minimums }: { minimums: TokenAmount[] }) =>
        `Swap (receive at least ${formatAmounts(minimums)} by ${reviewed.terms.settlementDeadline})`;
      return signVerifiedAmounts(keyIndex, reviewed.poolId, verification, 'swap', describe, onBeforeSignature);
    },

    async signSwapRecovery(preparation, reviewed, leg, partyId, keyIndex) {
      const { verifyPreparedSwapRecovery } = await import('@canton-dex/shared/prepared-request');
      const verification = verifyPreparedSwapRecovery(preparation, reviewed, leg, partyId);
      const operation = leg === 'input' ? 'Withdraw swap input' : 'Release swap receipt permission';
      return signVerifiedAmounts(keyIndex, partyId, verification, 'swap recovery', () => operation);
    },

    async signWithdrawal(preparation, reviewed, partyId, keyIndex) {
      const { verifyPreparedWithdrawal } = await import('@canton-dex/shared/prepared-request');
      const verification = verifyPreparedWithdrawal(preparation, reviewed, partyId);
      const describe = ({ minimums }: { minimums: TokenAmount[] }) =>
        `Liquidity withdrawal (at least ${formatAmounts(minimums)})`;
      return signVerifiedAmounts(keyIndex, reviewed.input.poolId, verification, 'withdrawal', describe);
    },

    async signClaim(preparation, partyId, keyIndex) {
      // Loaded on demand: the protobuf codecs are large and only the wallet flow needs them.
      const { verifyPreparedClaim } = await import('@canton-dex/shared/prepared-claim');
      const verification = verifyPreparedClaim(preparation, partyId);
      return signVerifiedAmounts(keyIndex, partyId, verification, 'claim', () => 'Test token claim');
    },

    async signTopology(registration, key, keyIndex) {
      const hash = toMultiHashHex(registration.multiHash);
      if (!hash) throw new WalletError('response', 'The venue sent an invalid topology hash.');
      // Loaded on demand: the protobuf codecs are large and only the wallet flow needs them.
      const { formatExternalPartyId, verifyPreparedTopology } = await import('@canton-dex/shared/topology');
      try {
        if (registration.partyId !== formatExternalPartyId(registration.partyHint, key.fingerprint))
          throw new Error('The party is not named after this key');
        await verifyPreparedTopology({ ...registration, publicKey: key.publicKey }, 'SECP256K1');
      } catch (cause) {
        throw new WalletError('response', 'The topology does not match this party registration.', { cause });
      }
      return parseSnapSignature(await invokeSnap('canton_signTopology', keyIndex, `0x${hash}`));
    },
  };
}
