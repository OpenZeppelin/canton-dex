import { randomUUID } from 'node:crypto';
import type { Db } from '../platform/database.js';
import { AccessDenied } from '../platform/errors.js';

export type Role = 'TRADER' | 'OPERATOR';

export interface Account {
  readonly id: string;
  readonly issuer: string;
  readonly subject: string;
  readonly displayName: string;
  readonly role: Role;
}

/** Throws AccessDenied when the caller's stored role does not match the required role. */
export function requireRole(account: Account, role: Role): void {
  if (account.role !== role) throw new AccessDenied();
}

/** GET /v1/me. */
export interface Profile {
  readonly accountId: string;
  readonly displayName: string;
  readonly role: Role;
  readonly partyId: string | null;
}

/**
 * Creates or loads the account for a validated token. New accounts have the TRADER role;
 * roles come from the database and token claims cannot change them. Concurrent first requests
 * create one account for the same issuer and subject.
 */
export async function authenticate(
  db: Db,
  issuer: string,
  subject: string,
  name: string | undefined,
): Promise<Account> {
  await db
    .insertInto('accounts')
    .values({
      id: randomUUID(),
      issuer,
      subject,
      display_name: name?.trim() ? name : subject,
      role: 'TRADER',
    })
    .onConflict((conflict) => conflict.columns(['issuer', 'subject']).doNothing())
    .execute();
  return db
    .selectFrom('accounts')
    .select(['id', 'issuer', 'subject', 'display_name as displayName', 'role'])
    .where('issuer', '=', issuer)
    .where('subject', '=', subject)
    .executeTakeFirstOrThrow();
}

/** Returns the caller's profile, with a null partyId until the account has a party binding. */
export async function profile(db: Db, caller: Account): Promise<Profile> {
  return {
    accountId: caller.id,
    displayName: caller.displayName,
    role: caller.role,
    partyId: await accountParty(db, caller.id),
  };
}

/** Reads the account's stored party binding, or null when unbound. The account must exist. */
export async function accountParty(db: Db, accountId: string): Promise<string | null> {
  const { partyId } = await db
    .selectFrom('accounts')
    .select('party_id as partyId')
    .where('id', '=', accountId)
    .executeTakeFirstOrThrow();
  return partyId;
}
