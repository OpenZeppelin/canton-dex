import type { FastifyBaseLogger } from 'fastify';
import type { CommandJournal, PreparedCommand } from '../operations/commands.js';
import { jsonText } from '../platform/json.js';
import { record, string } from './decode.js';
import { isExactly, VenueDelegation } from './packages.js';
import { exercisedEvents, parseStoredCommands, type Ledger, type StoredCommands, type Transaction } from './ledger.js';

/** A stored preparation failure prevents submission, including concurrent replays. */
export class PreparationFailed extends Error {}

const NOT_PREPARED = 'The operator command could not be prepared; no transaction was sent';

/**
 * Persists an operator command, or its construction failure, before any submission. Every retry
 * sends the stored command with its original deduplication offset.
 */
export class OperatorCommands {
  constructor(
    private readonly ledger: Pick<Ledger, 'submitStored'>,
    private readonly store: CommandJournal,
    private readonly log: Pick<FastifyBaseLogger, 'warn'>,
  ) {}

  async submit(id: string, kind: string, build: () => Promise<StoredCommands>): Promise<Transaction> {
    const prepared =
      (await this.store.find(id, kind)) ?? (await this.store.storeOnce(id, kind, await this.prepare(id, build)));
    if ('error' in prepared) throw new PreparationFailed(prepared.error);
    return this.ledger.submitStored(parseStoredCommands(prepared.payload));
  }

  async find(id: string, kind: string): Promise<StoredCommands | undefined> {
    const prepared = await this.store.find(id, kind);
    if (!prepared) return undefined;
    if ('error' in prepared) throw new PreparationFailed(prepared.error);
    return parseStoredCommands(prepared.payload);
  }

  /** Returns the stored command's sole actor so recovery uses the original submission identity. */
  async actor(id: string, kind: string): Promise<string | undefined> {
    const prepared = await this.store.find(id, kind);
    if (!prepared || 'error' in prepared) return undefined;
    const command = parseStoredCommands(prepared.payload);
    const [actor] = command.actAs;
    if (command.actAs.length !== 1 || !actor) throw new Error('Operator command actor is missing or ambiguous');
    return actor;
  }

  private async prepare(id: string, build: () => Promise<StoredCommands>): Promise<PreparedCommand> {
    try {
      const command = await build();
      if (command.commandId !== id) throw new Error('Operator command identity differs from its durable request');
      return { payload: jsonText(command) };
    } catch (error) {
      this.log.warn({ err: error, command: id }, 'Operator command could not be prepared');
      return { error: NOT_PREPARED };
    }
  }
}

/**
 * Detects a consumed delegation referenced by the stored command. Consuming that contract prevents
 * further execution of the stored command.
 */
export function delegationConsumed(history: readonly Transaction[], command: StoredCommands | undefined): boolean {
  if (!command) return false;
  const grants = command.commands.map((command) =>
    string(record(command.ExerciseCommand, 'ExerciseCommand').contractId, 'contractId'),
  );
  return history.some((tx) =>
    exercisedEvents(tx).some(
      (event) => event.consuming && isExactly(event.templateId, VenueDelegation) && grants.includes(event.contractId),
    ),
  );
}
