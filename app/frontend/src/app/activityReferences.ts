import type { LiquidityRequestKind, PoolSummary } from '@canton-dex/client';

/** The pool of a deposit or withdrawal as its ticket knew it. The venue's status of a request names no pool. */
export type ActivityPool = Pick<PoolSummary, 'poolId' | 'baseSymbol' | 'quoteSymbol'>;

/**
 * An operation that this browser sent for the signed-in account and that may reach Canton: its kind, its ID and, for a
 * deposit or withdrawal, its pool. The venue gives a trader no list of their own deposit requests, withdrawal requests
 * or faucet claims, so the Account activity checks these IDs with the venue. A record from an earlier version of this
 * app has no pool.
 */
export interface ActivityReference {
  kind: LiquidityRequestKind | 'claim';
  id: string;
  pool?: ActivityPool;
}

/** A recorded reference: its ID and, when this browser recorded one, its pool. */
export type ActivityRecord = Pick<ActivityReference, 'id' | 'pool'>;

/**
 * Each reference has its own key, so two browser tabs that send at the same time do not overwrite each other. The value
 * holds the time this browser recorded it, which only orders the list, and the pool. An earlier version of this app
 * stored the time alone.
 */
const getReferenceKey = (identity: string, { kind, id }: ActivityReference) =>
  JSON.stringify(['activity', identity, kind, id]);

const getKindPrefix = (identity: string, kind: ActivityReference['kind']) =>
  getReferenceKey(identity, { kind, id: '' }).slice(0, -3);

/** The views of this document that a record or a removal of a reference changes. */
const listeners = new Set<(key: string) => void>();

function parseReferenceId(key: string, prefix: string) {
  if (!key.startsWith(prefix)) return undefined;
  const value: unknown = JSON.parse(key);
  return Array.isArray(value) && value.length === 4 && typeof value[3] === 'string' ? value[3] : undefined;
}

const isText = (value: unknown): value is string => typeof value === 'string' && value !== '';

/** Keeps a stored pool only when each field is text, so a damaged value shows no pool instead of a wrong one. */
function parsePool(value: unknown): ActivityPool | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const { poolId, baseSymbol, quoteSymbol }: Record<string, unknown> = { ...value };
  return isText(poolId) && isText(baseSymbol) && isText(quoteSymbol) ? { poolId, baseSymbol, quoteSymbol } : undefined;
}

/** The stored time and pool of a reference: a JSON object, or the time alone from an earlier version of this app. */
function parseRecordValue(text: string | null): { recordedAt: number; pool: ActivityPool | undefined } {
  const value: unknown = text === null ? null : JSON.parse(text);
  if (typeof value === 'number') return { recordedAt: value, pool: undefined };
  if (typeof value !== 'object' || value === null) return { recordedAt: Number.NaN, pool: undefined };
  const { recordedAt, pool }: Record<string, unknown> = { ...value };
  return { recordedAt: typeof recordedAt === 'number' ? recordedAt : Number.NaN, pool: parsePool(pool) };
}

const toRecordValue = (recordedAt: number, pool: ActivityPool | undefined) =>
  JSON.stringify(pool ? { recordedAt, pool } : { recordedAt });

/**
 * The references of one kind that this browser recorded for the account, newest record first. Failed storage gives
 * none, and a value it cannot read gives its reference without a pool.
 */
export function listActivityRecords(identity: string | null, kind: ActivityReference['kind']): ActivityRecord[] {
  if (!identity) return [];
  const prefix = getKindPrefix(identity, kind);
  try {
    const records: { id: string; recordedAt: number; pool: ActivityPool | undefined }[] = [];
    for (let index = 0; index < localStorage.length; index++) {
      const key = localStorage.key(index);
      const id = key === null ? undefined : parseReferenceId(key, prefix);
      if (key === null || id === undefined) continue;
      let value: ReturnType<typeof parseRecordValue> = { recordedAt: Number.NaN, pool: undefined };
      try {
        value = parseRecordValue(localStorage.getItem(key));
      } catch {
        // The ID still lists, without its time or pool.
      }
      records.push({ id, ...value });
    }
    return records
      .sort((left, right) => (right.recordedAt || 0) - (left.recordedAt || 0))
      .map(({ id, pool }) => (pool ? { id, pool } : { id }));
  } catch {
    return [];
  }
}

/** The IDs of one kind that this browser recorded for the account, newest record first. Failed storage gives none. */
export function listActivityIds(identity: string | null, kind: ActivityReference['kind']) {
  return listActivityRecords(identity, kind).map(({ id }) => id);
}

/**
 * Records an operation before it can reach Canton. A second record of the same operation changes nothing, except that
 * it adds the pool to a record without one, such as a record from an earlier version of this app. Full or blocked
 * storage never stops a signature.
 */
export function saveActivityReference(identity: string | null, reference: ActivityReference) {
  if (!identity) return;
  try {
    const key = getReferenceKey(identity, reference);
    const stored = localStorage.getItem(key);
    const recorded = stored === null ? undefined : parseRecordValue(stored);
    if (recorded && (recorded.pool || !reference.pool)) return;
    const recordedAt = recorded && !Number.isNaN(recorded.recordedAt) ? recorded.recordedAt : Date.now();
    localStorage.setItem(key, toRecordValue(recordedAt, reference.pool));
    for (const listener of listeners) listener(key);
  } catch {
    // The record only helps the Account activity.
  }
}

/** Forgets an operation once a definite refusal proves that it did not reach Canton. */
export function clearActivityReference(identity: string | null, reference: ActivityReference) {
  if (!identity) return;
  try {
    const key = getReferenceKey(identity, reference);
    if (localStorage.getItem(key) === null) return;
    localStorage.removeItem(key);
    for (const listener of listeners) listener(key);
  } catch {
    // The record only helps the Account activity.
  }
}

/** Calls `onChange` when this document or another tab records or forgets an operation of the kind for the account. */
export function subscribeToActivityIds(identity: string | null, kind: ActivityReference['kind'], onChange: () => void) {
  if (!identity) return () => {};
  const prefix = getKindPrefix(identity, kind);
  const onKeyChange = (key: string | null) => {
    if (key === null || key.startsWith(prefix)) onChange();
  };
  const onStorage = (event: StorageEvent) => {
    if (event.storageArea === localStorage) onKeyChange(event.key);
  };
  listeners.add(onKeyChange);
  window.addEventListener('storage', onStorage);
  return () => {
    listeners.delete(onKeyChange);
    window.removeEventListener('storage', onStorage);
  };
}
