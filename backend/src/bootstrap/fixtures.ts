import { randomUUID } from 'node:crypto';
import type { CantonAdmin } from '../canton/admin.js';
import { ServiceCredentials } from '../canton/credentials.js';
import type { LedgerHttp } from '../canton/http.js';
import { Ledger } from '../canton/ledger.js';
import type { Role } from '../iam/accounts.js';
import { bootstrapFixtureName, type Config, type ServiceIdentity } from '../platform/config.js';
import type { Db } from '../platform/database.js';
import { completeTogether } from '../platform/parallel.js';
import { DEMO_PARTIES } from '../demo/parties.js';
import type { KeycloakFixtures } from './keycloak.js';

export interface Actor {
  readonly name: string;
  readonly party: string;
  readonly ledger: Ledger;
}

/**
 * Reads a fixture actor's party, Ledger API user ID and OAuth client ID. Callers supply the
 * client secret from configuration.
 */
export async function fixtureParty(
  db: Db,
  name: string,
): Promise<{ readonly party: string; readonly userId: string; readonly clientId: string }> {
  return db
    .selectFrom('fixture_parties')
    .select(['party_id as party', 'ledger_user_id as userId', 'ledger_client_id as clientId'])
    .where('name', '=', name)
    .executeTakeFirstOrThrow();
}

/** Creates development parties, Ledger API users and fixture accounts during bootstrap. */
export class DevelopmentFixtures {
  constructor(
    private readonly db: Db,
    private readonly admin: CantonAdmin,
    private readonly keycloak: KeycloakFixtures,
    private readonly http: LedgerHttp,
    private readonly tokenUrl: URL,
    private readonly namespace = '',
  ) {}

  /**
   * Creates DVV, issuer and operator actors. The operator reads DVV contracts; the issuer reads
   * its own token history.
   */
  async actors(
    operatorIdentity: ServiceIdentity,
    secrets: Pick<Config, 'dvvClientSecret' | 'tokenIssuerClientSecret'>,
  ): Promise<{
    readonly dvv: Actor;
    readonly issuer: Actor;
    readonly operator: Actor;
  }> {
    const dvvTask = this.keycloak
      .ledgerIdentity(bootstrapFixtureName(DEMO_PARTIES.dvv.name, this.namespace), secrets.dvvClientSecret)
      .then((identity) => this.actor(DEMO_PARTIES.dvv.name, identity));
    const issuerTask = this.keycloak
      .ledgerIdentity(bootstrapFixtureName(DEMO_PARTIES.issuer.name, this.namespace), secrets.tokenIssuerClientSecret)
      .then((identity) => this.actor(DEMO_PARTIES.issuer.name, identity));
    const operatorTask = dvvTask.then((dvv) => this.actor(DEMO_PARTIES.operator.name, operatorIdentity, [dvv.party]));
    const [dvv, issuer, operator] = await completeTogether([dvvTask, issuerTask, operatorTask]);
    return { dvv, issuer, operator };
  }

  /** Initializes a fixture identity, preserving a provisioned user's primary party. */
  async actor(name: string, identity?: ServiceIdentity, readers: readonly string[] = []): Promise<Actor> {
    const externalName = bootstrapFixtureName(name, this.namespace);
    const [resolved, initialParty] = await completeTogether([
      identity === undefined ? this.keycloak.ledgerIdentity(externalName) : Promise.resolve(identity),
      this.admin.ensureParty(`dex-${externalName}`),
    ]);
    const party = await this.admin.ensureUser(resolved.userId, initialParty, readers);
    await this.db
      .insertInto('fixture_parties')
      .values({ name, party_id: party, ledger_user_id: resolved.userId, ledger_client_id: resolved.clientId })
      .onConflict((conflict) =>
        conflict.column('name').doUpdateSet({
          party_id: party,
          ledger_user_id: resolved.userId,
          ledger_client_id: resolved.clientId,
        }),
      )
      .execute();
    return { name, party, ledger: Ledger.service(this.http, new ServiceCredentials(this.tokenUrl, resolved)) };
  }

  /** Sets a fixture account's role and party, rejecting an account already assigned to another party. */
  async account(name: string, issuer: string, subject: string, role: Role, party: string): Promise<void> {
    const row = await this.db
      .insertInto('accounts')
      .values({ id: randomUUID(), issuer, subject, display_name: name, role, party_id: party })
      .onConflict((conflict) =>
        conflict
          .columns(['issuer', 'subject'])
          .doUpdateSet({ role, party_id: party })
          .where((eb) => eb.or([eb('accounts.party_id', 'is', null), eb('accounts.party_id', '=', party)])),
      )
      .returning('id')
      .executeTakeFirst();
    if (!row) throw new Error('Fixture account already belongs to another party');
  }

  async venueConfiguration(synchronizerId: string, participantId: string): Promise<void> {
    await this.db
      .insertInto('venue_configuration')
      .values({ id: 1, synchronizer_id: synchronizerId, participant_id: participantId })
      .onConflict((conflict) =>
        conflict.column('id').doUpdateSet({ synchronizer_id: synchronizerId, participant_id: participantId }),
      )
      .execute();
  }
}
