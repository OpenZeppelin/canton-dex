import type { LiquidityRequestKind } from '@canton-dex/client';

/**
 * An operation that this browser sent for the signed-in account and that may reach Canton: its kind and its ID. The
 * venue gives a trader no list of their own deposit requests, withdrawal requests or faucet claims, so the Account
 * activity checks these IDs with the venue.
 */
export interface ActivityReference {
  kind: LiquidityRequestKind | 'claim';
  id: string;
}

/**
 * Each reference has its own key, so two browser tabs that send at the same time do not overwrite each other. The value
 * is the time this browser recorded it, which only orders the list.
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

/** The IDs of one kind that this browser recorded for the account, newest record first. Failed storage gives none. */
export function listActivityIds(identity: string | null, kind: ActivityReference['kind']) {
  if (!identity) return [];
  const prefix = getKindPrefix(identity, kind);
  try {
    const records: { id: string; recordedAt: number }[] = [];
    for (let index = 0; index < localStorage.length; index++) {
      const key = localStorage.key(index);
      const id = key === null ? undefined : parseReferenceId(key, prefix);
      if (key !== null && id !== undefined) records.push({ id, recordedAt: Number(localStorage.getItem(key)) });
    }
    return records.sort((left, right) => right.recordedAt - left.recordedAt).map(({ id }) => id);
  } catch {
    return [];
  }
}

/**
 * Records an operation before it can reach Canton. A second record of the same operation changes nothing. Full or
 * blocked storage never stops a signature.
 */
export function saveActivityReference(identity: string | null, reference: ActivityReference) {
  if (!identity) return;
  try {
    const key = getReferenceKey(identity, reference);
    if (localStorage.getItem(key) !== null) return;
    localStorage.setItem(key, String(Date.now()));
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
