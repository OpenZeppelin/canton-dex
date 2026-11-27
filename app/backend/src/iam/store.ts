import { randomUUID } from 'node:crypto';
import type { Db } from '../platform/database.js';
import type { Account } from './authentication.js';

/**
 * Loads the account for a validated token, creating it as a TRADER on first use. Roles come from
 * the database; token claims cannot change them. Concurrent first requests create one account.
 */
export async function findOrCreateAccount(
  db: Db,
  issuer: string,
  subject: string,
  displayName: string | undefined,
): Promise<Account> {
  await db
    .insertInto('accounts')
    .values({
      id: randomUUID(),
      issuer,
      subject,
      display_name: displayName?.trim() ? displayName : subject,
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

/** Reads the account's party binding, or null when unbound. The account must exist. */
export async function accountParty(db: Db, accountId: string): Promise<string | null> {
  const { partyId } = await db
    .selectFrom('accounts')
    .select('party_id as partyId')
    .where('id', '=', accountId)
    .executeTakeFirstOrThrow();
  return partyId;
}
