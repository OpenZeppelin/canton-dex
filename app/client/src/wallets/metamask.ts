import type { DamlTransaction_Node, Identifier } from '@canton-network/core-ledger-proto';
import {
  disclosuresMatchSynchronizer,
  matchesSynchronizerId,
  WalletHashingScheme,
  WalletTransaction,
  type PreparedWalletTransaction,
} from '@canton-dex/shared';
import { base64ToBytes, bytesToHex } from '@canton-dex/shared/bytes';
import { Value } from '@sinclair/typebox/value';
import satisfies from 'semver/functions/satisfies.js';
import {
  isKeyIndex,
  isUserRejection,
  MAX_KEY_INDEX,
  matchesLedgerValue,
  MIN_SNAP_VERSION,
  multiHashHex,
  parseSnapPublicKey,
  parseSnapSignature,
  SNAP_ID,
  WalletError,
  type CantonWallet,
  type WalletKey,
} from './wallet.js';

const FLASK_RDNS = 'io.metamask.flask';
const OTHER_WALLET_FLAGS = ['isBraveWallet', 'isPhantom', 'isRabby', 'isCoinbaseWallet'];
const WALLET_EVENTS = ['accountsChanged', 'chainChanged', 'disconnect'];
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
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
  page.addEventListener('eip6963:announceProvider', collect);
  page.dispatchEvent(new Event('eip6963:requestProvider'));
  page.removeEventListener('eip6963:announceProvider', collect);
  if (!flask)
    throw new WalletError(
      'missing',
      'MetaMask Flask was not found in this browser. Install it, then reload this page.',
    );
  return flask;
}

/** Collects the messages of an error and of the causes MetaMask nests inside it. */
function failureMessages(cause: unknown, depth = 0): string[] {
  if (typeof cause === 'string') return [cause];
  if (!isRecord(cause) || depth > 4) return [];
  return (typeof cause.message === 'string' ? [cause.message] : []).concat(
    ...['data', 'cause', 'originalError', 'error'].map((field) => failureMessages(cause[field], depth + 1)),
  );
}

function describeFailure(messages: readonly string[]): string {
  const distinct = [...new Set(messages.map((message) => message.trim()).filter(Boolean))];
  return distinct.slice(0, 3).join(' ') || 'no reason given';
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
    const messages = failureMessages(cause);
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
async function cantonSnapEntry(
  provider: Eip1193Provider,
  args: RequestArgs,
  action: string,
): Promise<Record<string, unknown> | null> {
  const entry = (await requestRecord(provider, args, action))[SNAP_ID];
  if (entry === undefined) return null;
  if (isRecord(entry)) return entry;
  throw new WalletError('response', 'MetaMask described the Canton Snap in a form this app could not read.');
}

function installedCantonSnap(provider: Eip1193Provider) {
  return cantonSnapEntry(provider, { method: 'wallet_getSnaps' }, 'list the Snaps it has');
}

/** Tells why this app cannot use the Snap, or returns undefined when it can. Unknown states are refused. */
function snapProblem({ error, id, version, blocked, enabled }: Record<string, unknown>): string | undefined {
  if (error) return `MetaMask refused the Canton Snap: ${describeFailure(failureMessages(error))}`;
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

/** Keeps using the MetaMask provider that authorized this instance's Canton Snap connection. */
export function createMetaMaskWallet(page: Window = window, lifetime?: AbortSignal): Required<CantonWallet> {
  let authorized: Promise<Eip1193Provider> | undefined;
  let exportedKey: (WalletKey & { index: number }) | undefined;
  const provider = async () => authorized ?? requireFlask(page);

  async function authorize() {
    const flask = requireFlask(page);
    let entry = await installedCantonSnap(flask);
    lifetime?.throwIfAborted();
    if (!entry)
      entry = await cantonSnapEntry(
        flask,
        {
          method: 'wallet_requestSnaps',
          params: { [SNAP_ID]: { version: SNAP_VERSION_RANGE } },
        },
        'install the Canton Snap',
      );
    const problem = entry ? snapProblem(entry) : 'MetaMask did not install the Canton Snap.';
    if (problem) throw new WalletError('snap', problem);
    return flask;
  }

  async function invokeSnap(method: string, keyIndex: number, hash?: string) {
    if (!isKeyIndex(keyIndex))
      throw new WalletError('response', `Choose a key index between 0 and ${String(MAX_KEY_INDEX)}.`);
    const flask = await provider();
    lifetime?.throwIfAborted();
    return requestRecord(
      flask,
      {
        method: 'wallet_invokeSnap',
        params: {
          snapId: SNAP_ID,
          request: { method, params: hash === undefined ? { keyIndex } : { keyIndex, hash } },
        },
      },
      `run ${method}`,
    );
  }

  async function publicKey(index: number) {
    const key = await parseSnapPublicKey(await invokeSnap('canton_getPublicKey', index));
    exportedKey = { ...key, index };
    return key;
  }

  return {
    async status() {
      try {
        const entry = await installedCantonSnap(await provider());
        return entry && !snapProblem(entry) ? 'connected' : 'disconnected';
      } catch (cause) {
        return cause instanceof WalletError && cause.kind === 'missing' ? 'missing' : 'disconnected';
      }
    },

    async connect() {
      authorized ??= authorize().catch((cause: unknown) => {
        authorized = undefined;
        throw cause;
      });
      await authorized;
    },

    async subscribe(onChange) {
      const flask = await provider();
      for (const event of WALLET_EVENTS) flask.on(event, onChange);
      return () => {
        for (const event of WALLET_EVENTS) flask.removeListener(event, onChange);
      };
    },

    publicKey,

    async signTopology(registration, key, keyIndex) {
      const hash = multiHashHex(registration.multiHash);
      if (!hash) throw new WalletError('response', 'The venue sent an invalid topology hash.');
      // Loaded on demand: the protobuf codecs are large and only the wallet flow needs them.
      const { externalPartyId, verifyPreparedTopology } = await import('@canton-dex/shared/topology');
      try {
        if (registration.partyId !== externalPartyId(registration.partyHint, key.fingerprint))
          throw new Error('The party is not named after this key');
        await verifyPreparedTopology({ ...registration, publicKey: key.publicKey }, 'SECP256K1');
      } catch (cause) {
        throw new WalletError('response', 'The topology does not match this party registration.', { cause });
      }
      return parseSnapSignature(await invokeSnap('canton_signTopology', keyIndex, `0x${hash}`));
    },

    async signTransaction(prepared, intent, { fingerprint, publicKey: expectedKey }, keyIndex) {
      if (!intent.partyId.endsWith(`::${fingerprint}`))
        throw new WalletError('response', 'The signing key does not control this party.');
      const hash = await verifyPreparedTransaction(prepared, intent);
      const signer = exportedKey?.index === keyIndex ? exportedKey : await publicKey(keyIndex);
      if (signer.fingerprint !== fingerprint || signer.publicKey !== expectedKey)
        throw new WalletError('response', 'Choose the MetaMask key index that controls this party.');
      const signed = parseSnapSignature(await invokeSnap('canton_signHash', keyIndex, `0x${hash}`));
      lifetime?.throwIfAborted();
      if (signed.fingerprint !== fingerprint)
        throw new WalletError('response', 'The signature came from a different wallet key.');
      return signed;
    },
  };
}

function identifier(id: Identifier | undefined) {
  return id && `${id.packageId}:${id.moduleName}:${id.entityName}`;
}

function matchesRoot(
  node: DamlTransaction_Node | undefined,
  command: WalletTransaction['commands'][number],
  party: string,
) {
  if (node?.versionedNode.oneofKind !== 'v1') return false;
  const root = node.versionedNode.v1.nodeType;
  if ('CreateCommand' in command) {
    if (root.oneofKind !== 'create') return false;
    const { templateId, signatories, argument } = root.create;
    return (
      identifier(templateId) === command.CreateCommand.templateId &&
      signatories.length === 1 &&
      signatories[0] === party &&
      matchesLedgerValue(argument, command.CreateCommand.createArguments)
    );
  }
  if (root.oneofKind !== 'exercise') return false;
  const { templateId, interfaceId, actingParties, contractId, choiceId, chosenValue, byKey } = root.exercise;
  const expected = command.ExerciseCommand;
  return (
    !byKey &&
    identifier(interfaceId ?? templateId) === expected.templateId &&
    contractId === expected.contractId &&
    choiceId === expected.choice &&
    actingParties.length === 1 &&
    actingParties[0] === party &&
    matchesLedgerValue(chosenValue, expected.choiceArgument)
  );
}

/** Binds the signer's commands to the interpreted roots and returns Canton's locally computed transaction hash. */
export async function verifyPreparedTransaction(
  prepared: PreparedWalletTransaction,
  intent: WalletTransaction,
): Promise<string> {
  const { preparedTransaction, preparedTransactionHash, hashingSchemeVersion } = prepared;
  intent = structuredClone(intent);
  const { decodePreparedTransaction, hashPreparedTransaction } = await import('@canton-network/core-tx-visualizer');
  if (!Value.Check(WalletHashingScheme, hashingSchemeVersion)) throw new Error('Unsupported Canton hashing scheme.');
  if (
    !Value.Check(WalletTransaction, intent) ||
    !disclosuresMatchSynchronizer(intent.synchronizerId, intent.disclosedContracts)
  )
    throw new Error('Invalid Canton transaction intent.');
  const decoded = decodePreparedTransaction(preparedTransaction, { readUnknownField: 'throw' });
  const { transaction, metadata } = decoded;
  const submitter = metadata?.submitterInfo;
  if (
    !transaction ||
    !metadata ||
    !matchesSynchronizerId(intent.synchronizerId, metadata.synchronizerId) ||
    submitter?.commandId !== intent.commandId ||
    submitter.actAs.length !== 1 ||
    submitter.actAs[0] !== intent.partyId ||
    transaction.roots.length !== intent.commands.length
  )
    throw new Error('The prepared transaction does not match the requested party, synchronizer or commands.');
  const nodes = new Map(transaction.nodes.map((node) => [node.nodeId, node]));
  for (const [index, id] of transaction.roots.entries()) {
    const command = intent.commands[index];
    if (!command || !matchesRoot(nodes.get(id), command, intent.partyId))
      throw new Error('A prepared transaction root does not match its requested command.');
  }
  // Canton also includes contracts read during interpretation. Match each caller disclosure against its signed Create.
  const inputs = new Map(
    metadata.inputContracts.map((input) => [
      input.contract.oneofKind === 'v1' ? input.contract.v1.contractId : undefined,
      input,
    ]),
  );
  if (inputs.size !== metadata.inputContracts.length || inputs.has(undefined))
    throw new Error('Ambiguous input contracts.');
  for (const disclosed of intent.disclosedContracts ?? []) {
    const input = inputs.get(disclosed.contractId);
    const blob = base64ToBytes(disclosed.createdEventBlob);
    if (
      input?.contract.oneofKind !== 'v1' ||
      identifier(input.contract.v1.templateId) !== disclosed.templateId ||
      input.eventBlob.length !== blob.length ||
      !input.eventBlob.every((byte, index) => byte === blob[index])
    )
      throw new Error('The prepared transaction does not match the disclosed contract.');
    inputs.delete(disclosed.contractId);
  }
  const hash = await hashPreparedTransaction(decoded, 'base64', { hashingScheme: hashingSchemeVersion });
  if (hash !== preparedTransactionHash) throw new Error('The prepared transaction hash does not match its contents.');
  return bytesToHex(base64ToBytes(hash));
}
