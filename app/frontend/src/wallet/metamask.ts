import satisfies from 'semver/functions/satisfies.js';
import { SNAP_ID, MIN_SNAP_VERSION, SNAP_VERSION_RANGE, snapPublicKey, snapSignature, topologyHex } from './snap';
import { isKeyIndex, MAX_KEY_INDEX, WalletError, type CantonWallet } from './types';

const FLASK_RDNS = 'io.metamask.flask';
const USER_REJECTED = 4001;
const OTHER_WALLET_FLAGS = ['isBraveWallet', 'isPhantom', 'isRabby', 'isCoinbaseWallet'] as const;
const WALLET_EVENTS = ['accountsChanged', 'chainChanged', 'disconnect'] as const;
const NESTED_FIELDS = ['data', 'cause', 'originalError', 'error'] as const;
const MAX_NESTING = 4;

type RequestArgs = { method: string; params?: unknown };

interface Eip1193Provider {
  request(args: RequestArgs): Promise<unknown>;
  on?(event: string, listener: () => void): unknown;
  removeListener?(event: string, listener: () => void): unknown;
  isMetaMask?: boolean;
  providers?: Eip1193Provider[];
  readonly [flag: string]: unknown;
}

interface AnnouncedProvider {
  info?: { rdns?: string };
  provider?: Eip1193Provider;
}

interface SnapEntry {
  readonly error?: unknown;
  readonly id?: string;
  readonly version?: string;
  readonly blocked?: boolean;
  readonly enabled?: boolean;
}

function announcedFlask(scope: Window): Eip1193Provider | undefined {
  let flask: Eip1193Provider | undefined;
  const collect = (event: Event) => {
    const detail = (event as CustomEvent<AnnouncedProvider | undefined>).detail;
    if (detail?.info?.rdns === FLASK_RDNS) flask ??= detail.provider;
  };
  scope.addEventListener('eip6963:announceProvider', collect);
  scope.dispatchEvent(new Event('eip6963:requestProvider'));
  scope.removeEventListener('eip6963:announceProvider', collect);
  return flask;
}

export function injectedMetaMask(scope: Window): Eip1193Provider | null {
  const injected = (scope as Window & { ethereum?: Eip1193Provider }).ethereum;
  if (!injected) return null;
  return (injected.providers ?? [injected]).find((one) =>
    one.isMetaMask === true && !OTHER_WALLET_FLAGS.some((flag) => one[flag] === true)) ?? null;
}

/** A provider can throw synchronously or reject; either failure means it is not Flask. */
async function reportsFlask(provider: Eip1193Provider): Promise<boolean> {
  try {
    const version = await provider.request({ method: 'web3_clientVersion' });
    return typeof version === 'string' && version.toLowerCase().includes('flask');
  } catch {
    return false;
  }
}

/** Finds MetaMask Flask by its EIP-6963 announcement, then as a genuine injected MetaMask. */
async function requireFlask(scope: Window): Promise<Eip1193Provider> {
  const announced = announcedFlask(scope);
  if (announced) return announced;
  const injected = injectedMetaMask(scope);
  if (injected && (await reportsFlask(injected))) return injected;
  throw new WalletError('missing', 'MetaMask Flask was not found in this browser. Install it, then reload this page.');
}

function messagesIn(cause: unknown, depth = 0): string[] {
  if (depth > MAX_NESTING) return [];
  if (typeof cause === 'string') return [cause];
  if (typeof cause !== 'object' || cause === null) return [];
  const source = cause as Record<string, unknown>;
  const own = typeof source.message === 'string' ? [source.message] : [];
  return own.concat(...NESTED_FIELDS.map((field) => messagesIn(source[field], depth + 1)));
}

/** Joins up to three distinct messages from an error and its nested causes. */
export function describeFailure(cause: unknown): string {
  let found: string[] = [];
  for (const message of messagesIn(cause)) {
    const text = message.trim();
    if (found.length >= 3) break;
    if (!text || found.some((seen) => seen.includes(text))) continue;
    // A longer message replaces the shorter messages that it contains.
    found = [...found.filter((seen) => !text.includes(seen)), text];
  }
  if (found.length > 0) return found.join(' ');
  const text = String(cause);
  return text === '[object Object]' ? 'no reason given' : text;
}

async function requestObject(provider: Eip1193Provider, args: RequestArgs, action: string): Promise<Record<string, unknown>> {
  let answer: unknown;
  try {
    answer = await provider.request(args);
  } catch (cause) {
    if (cause instanceof WalletError) throw cause;
    if ((cause as { code?: unknown } | null)?.code === USER_REJECTED ||
      messagesIn(cause).some((message) => /(?:^|: )User rejected (?:public key export|topology signing)$/.test(message))) {
      throw new WalletError('rejected', 'You dismissed the MetaMask prompt.', { cause });
    }
    throw new WalletError('snap', `MetaMask could not ${action}: ${describeFailure(cause)}`, { cause });
  }
  if (typeof answer !== 'object' || answer === null || Array.isArray(answer)) {
    throw new WalletError('response', `The Canton Snap gave no answer to ${args.method}.`);
  }
  return answer as Record<string, unknown>;
}

async function requestSnap(provider: Eip1193Provider, args: RequestArgs, action: string): Promise<SnapEntry | null> {
  const answer = await requestObject(provider, args, action);
  const entry = answer[SNAP_ID];
  if (entry === undefined) return null;
  if (typeof entry === 'object' && entry !== null) return entry;
  throw new WalletError('response', 'MetaMask described the Canton Snap in a form this app could not read.');
}

function listSnaps(provider: Eip1193Provider): Promise<SnapEntry | null> {
  return requestSnap(provider, { method: 'wallet_getSnaps' }, 'list the Snaps it has');
}

/** Tells why this app cannot use the Snap entry, or returns undefined when it can. */
function snapProblem(entry: SnapEntry): string | undefined {
  if (entry.error) return `MetaMask refused the Canton Snap: ${describeFailure(entry.error)}`;
  if (entry.id !== SNAP_ID) {
    return `MetaMask answered for ${entry.id ?? 'no Snap this app can name'}, and this app asked for ${SNAP_ID}.`;
  }
  if (typeof entry.version !== 'string' || !satisfies(entry.version, SNAP_VERSION_RANGE)) {
    const found = entry.version ?? 'of an unnamed version';
    return `MetaMask has Canton Snap ${found} installed, and this app needs ${MIN_SNAP_VERSION} or later.`;
  }
  if (entry.blocked === true) return 'MetaMask has blocked this Snap, so it cannot be used.';
  if (entry.blocked !== false) return 'MetaMask did not say whether this Snap is blocked, so this app will not use it.';
  if (entry.enabled === false) return 'The Canton Snap is installed but turned off. Turn it on in MetaMask, then try again.';
  if (entry.enabled !== true) return 'MetaMask did not say whether this Snap is turned on, so this app will not use it.';
  return undefined;
}

export function createMetaMaskWallet(scope: Window = window): CantonWallet {
  async function invoke(method: string, keyIndex: number, hash?: string) {
    if (!isKeyIndex(keyIndex)) throw new WalletError('response', `Choose a key index between 0 and ${String(MAX_KEY_INDEX)}.`);
    const provider = await requireFlask(scope);
    const params = hash === undefined ? { keyIndex } : { keyIndex, hash };
    return requestObject(provider, {
      method: 'wallet_invokeSnap', params: { snapId: SNAP_ID, request: { method, params } },
    }, `run ${method}`);
  }

  return {
    async status() {
      let provider: Eip1193Provider;
      try {
        provider = await requireFlask(scope);
      } catch {
        return 'missing';
      }
      try {
        const connected = await listSnaps(provider);
        return connected && !snapProblem(connected) ? 'connected' : 'disconnected';
      } catch {
        return 'disconnected';
      }
    },

    async connect() {
      const provider = await requireFlask(scope);
      // Reuse the site's connected Snap without another installation prompt.
      const entry = await listSnaps(provider) ?? await requestSnap(provider, {
        method: 'wallet_requestSnaps',
        params: { [SNAP_ID]: { version: SNAP_VERSION_RANGE } },
      }, 'install the Canton Snap');
      // MetaMask can return a per-Snap error instead of throwing.
      const problem = entry ? snapProblem(entry) : 'MetaMask did not install the Canton Snap.';
      if (problem) throw new WalletError('snap', problem);
    },

    async subscribe(onChange) {
      const provider = await requireFlask(scope);
      if (!provider.on || !provider.removeListener) {
        throw new WalletError('response', 'MetaMask cannot report wallet changes. Reload and try again.');
      }
      for (const event of WALLET_EVENTS) provider.on(event, onChange);
      return () => {
        for (const event of WALLET_EVENTS) provider.removeListener?.(event, onChange);
      };
    },

    async publicKey(keyIndex) {
      return snapPublicKey(await invoke('canton_getPublicKey', keyIndex));
    },

    async signTopology(multiHashBase64, keyIndex) {
      const hash = topologyHex(multiHashBase64);
      if (!hash) throw new WalletError('response', 'The venue sent an invalid topology hash.');
      return snapSignature(await invoke('canton_signTopology', keyIndex, `0x${hash}`));
    },
  };
}
