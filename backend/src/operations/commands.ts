/**
 * Persists operator commands and coordinates wallet request persistence.
 *
 * @remarks
 * The journal stores immutable submissions in PostgreSQL before dispatch. WalletRequestStore
 * shares admission, preparation and status transitions across swap and liquidity requests.
 * SettlementStore owns pool locks and returns deferred requests to the queue tail.
 *
 * @packageDocumentation
 */
import { sql } from 'kysely';
import type { Db } from '../platform/database.js';

/** The immutable outcome of building an operator command: its payload, or proof it cannot be sent. */
export type PreparedCommand = { readonly payload: string } | { readonly error: string };
export interface CommandJournal {
  storeOnce(id: string, kind: string, prepared: PreparedCommand): Promise<PreparedCommand>;
  find(id: string, kind: string): Promise<PreparedCommand | undefined>;
}

/** Records the first command or preparation failure durably before any network dispatch. */
export class OperatorCommandStore implements CommandJournal {
  constructor(private readonly db: Db) {}

  async storeOnce(id: string, kind: string, prepared: PreparedCommand): Promise<PreparedCommand> {
    await sql`INSERT INTO operator_commands(id,kind,payload,error)
      VALUES(${id},${kind},${'payload' in prepared ? prepared.payload : null},${'error' in prepared ? prepared.error : null})
      ON CONFLICT(id) DO NOTHING`.execute(this.db);
    const stored = await this.find(id, kind);
    if (!stored) throw new Error('Stored operator command is missing');
    return stored;
  }

  async find(id: string, kind: string): Promise<PreparedCommand | undefined> {
    const {
      rows: [row],
    } = await sql<{ kind: string; payload: string | null; error: string | null }>`
      SELECT kind,payload,error FROM operator_commands WHERE id=${id}`.execute(this.db);
    if (!row) return undefined;
    if (row.kind !== kind) throw new Error('Operator command id belongs to another operation kind');
    if (row.payload !== null) return { payload: row.payload };
    if (row.error !== null) return { error: row.error };
    throw new Error('Stored operator command has neither a payload nor an error');
  }
}
