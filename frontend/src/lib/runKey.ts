import type { RunSettlementInput, SettlementRequestRef, SettlementSelection } from './api/types';

/**
 * One operator's outstanding manual batch on one pool: the idempotency key it
 * was sent with, and the exact selection it asked for.
 *
 * A `POST` that commits and loses its reply leaves an outcome nobody knows.
 * Repeating it with the same key resolves that: the venue answers with the
 * batch it already made instead of settling the next requests in the queue.
 * The venue also holds the key to the selection it first came with, so the two
 * are kept and sent together: the same key with a newer preview would be a
 * different request. They have to outlive the pool selection and the page,
 * which is why they are kept in browser storage rather than in a component.
 *
 * It is not policy. An intent says only which run is unanswered; the venue
 * remains the authority on what that run did.
 */

const PREFIX = 'dex.settlement-intent';
const INT64_LIMIT = 2n ** 63n;
const CLEAR_FAILURE = 'This browser could not clear the answered manual run. Allow site storage, then retry.';

/** What a manual run sends, and what its retry must send again unchanged. */
export type RunIntent = Required<RunSettlementInput>;

/** Only an absent record proves this browser has no unanswered run. */
export type RunIntentRead =
  | { status: 'absent' }
  | { status: 'available'; intent: RunIntent }
  | { status: 'unreadable' | 'invalid'; error: Error };

/** Thrown when a new run could not be made recoverable across a reload. */
export class RunKeyUnavailable extends Error {
  constructor() {
    super(
      'This browser will not store the key that identifies a manual batch. Without it a reload ' +
        'could not tell a retry from a second batch, so nothing was sent. Allow site storage, ' +
        'then try again.',
    );
    this.name = 'RunKeyUnavailable';
  }
}

/** One operator's outstanding run on one pool, and nobody else's. */
function nameFor(accountId: string, poolId: string): string {
  return `${PREFIX}.${accountId}.${poolId}`;
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function text(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '';
}

function family(value: unknown): value is SettlementSelection['type'] {
  return value === 'swap' || value === 'deposit' || value === 'withdraw';
}

function parseSelection(value: unknown): SettlementSelection | undefined {
  if (!object(value) || !family(value.type) || !text(value.stateVersion)) return undefined;
  if (value.retryOf !== null && !text(value.retryOf)) return undefined;
  if (typeof value.policyVersion !== 'number' || !Number.isInteger(value.policyVersion)) {
    return undefined;
  }
  // Check the decimal literal sent over HTTP, which can round an int64 boundary.
  const policyVersionLiteral = JSON.stringify(value.policyVersion);
  if (!policyVersionLiteral || !/^-?\d+$/.test(policyVersionLiteral)) return undefined;
  const policyVersion = BigInt(policyVersionLiteral);
  if (policyVersion < -INT64_LIMIT || policyVersion >= INT64_LIMIT) return undefined;
  if (!Array.isArray(value.requests)) return undefined;

  const requests: SettlementRequestRef[] = [];
  const ids = new Set<string>();
  for (const item of value.requests) {
    if (!object(item) || item.type !== value.type || !text(item.requestId) || ids.has(item.requestId)) {
      return undefined;
    }
    ids.add(item.requestId);
    requests.push({ type: value.type, requestId: item.requestId });
  }
  return {
    type: value.type,
    retryOf: value.retryOf,
    stateVersion: value.stateVersion,
    policyVersion: value.policyVersion,
    requests,
  };
}

/** True only once the value can be read back, which is the guarantee that matters. */
function writeStored(name: string, value: string): boolean {
  try {
    window.localStorage?.setItem(name, value);
    return window.localStorage?.getItem(name) === value;
  } catch {
    return false;
  }
}

/** Reads without replacing a record whose run can no longer be reconstructed safely. */
export function outstandingRunIntent(accountId: string, poolId: string): RunIntentRead {
  let stored: string | null;
  try {
    stored = window.localStorage.getItem(nameFor(accountId, poolId));
  } catch {
    return {
      status: 'unreadable',
      error: new Error('This browser could not read the saved manual run. Allow site storage, then retry.'),
    };
  }
  if (stored === null) return { status: 'absent' };
  try {
    const value: unknown = JSON.parse(stored);
    if (object(value) && text(value.idempotencyKey)) {
      const selection = parseSelection(value.selection);
      if (selection) return { status: 'available', intent: { idempotencyKey: value.idempotencyKey, selection } };
    }
  } catch {
    // Keep malformed storage: replacing it could lose the key of a committed run.
  }
  return {
    status: 'invalid',
    error: new Error('The saved manual run is invalid. Its record was kept; restore it before starting another batch.'),
  };
}

/**
 * A new intent for `selection`, under a fresh key.
 *
 * It is handed out only once it is stored, because a run dispatched under a
 * key a reload could not find would be retried as a second batch. It never
 * replaces an unanswered one, whose key would then be lost.
 */
export function recordRunIntent(accountId: string, poolId: string, selection: SettlementSelection): RunIntent {
  const stored = outstandingRunIntent(accountId, poolId);
  if (stored.status === 'unreadable' || stored.status === 'invalid') throw stored.error;
  if (stored.status === 'available') {
    throw new Error('The last manual run on this pool has no answer yet. Retry it first.');
  }
  const intent: RunIntent = { idempotencyKey: crypto.randomUUID(), selection };
  if (!writeStored(nameFor(accountId, poolId), JSON.stringify(intent))) throw new RunKeyUnavailable();
  return intent;
}

/**
 * Called once the venue has answered for that key, whatever it answered. An
 * intent stored under another key since then stays.
 */
export function resolveRunIntent(accountId: string, poolId: string, idempotencyKey: string): RunIntentRead {
  const stored = outstandingRunIntent(accountId, poolId);
  if (stored.status !== 'available' || stored.intent.idempotencyKey !== idempotencyKey) return stored;
  try {
    window.localStorage.removeItem(nameFor(accountId, poolId));
  } catch {
    return {
      status: 'unreadable',
      error: new Error(CLEAR_FAILURE),
    };
  }
  const remaining = outstandingRunIntent(accountId, poolId);
  if (remaining.status === 'available' && remaining.intent.idempotencyKey === idempotencyKey) {
    return { status: 'unreadable', error: new Error(CLEAR_FAILURE) };
  }
  return remaining;
}
