import { randomUUID } from 'node:crypto';
import type { Db } from '../platform/database.js';
import type { Account } from './authentication.js';

/**
 * Loads the account for a verified token. The first request creates a TRADER account.
 * Concurrent requests for the same issuer and subject get the same account and its stored role.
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

/** Saves the Party ID and remote flag if the account is unbound or already uses that party. */
export async function bindAccountParty(
  db: Db,
  accountId: string,
  partyId: string,
  isRemote: boolean,
): Promise<boolean> {
  const bound = await db
    .updateTable('accounts')
    .set({ party_id: partyId, party_is_remote: isRemote })
    .where('id', '=', accountId)
    .where((eb) => eb.or([eb('party_id', 'is', null), eb('party_id', '=', partyId)]))
    .returning('id')
    .executeTakeFirst();
  return bound !== undefined;
}
