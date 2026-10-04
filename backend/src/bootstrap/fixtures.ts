import { randomUUID } from 'node:crypto';
import type { CantonAdmin } from '../canton/admin.js';
import { ServiceCredentials } from '../canton/credentials.js';
import type { LedgerHttp } from '../canton/http.js';
import { Ledger } from '../canton/ledger.js';
import type { Role } from '../iam/accounts.js';
import type { Config, ServiceIdentity } from '../platform/config.js';
import type { Db } from '../platform/database.js';
import { completeTogether } from '../platform/parallel.js';
import type { KeycloakFixtures } from './keycloak.js';

export interface Actor {
  readonly name: string;
  readonly party: string;
  readonly ledger: Ledger;
}

/** A fixture actor's party and ledger identity, without its client secret. */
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

/** Development parties, their Ledger API users, and fixture accounts. Outside the runtime API. */
export class DevelopmentFixtures {
  constructor(
    private readonly db: Db,
    private readonly admin: CantonAdmin,
    private readonly keycloak: KeycloakFixtures,
    private readonly http: LedgerHttp,
    private readonly tokenUrl: URL,
  ) {}

  /** The operator reads DVV contracts and the development issuer's faucet history. */
  async actors(
    operatorIdentity: ServiceIdentity,
    secrets: Pick<Config, 'dvvClientSecret' | 'successorClientSecret' | 'tokenIssuerClientSecret'>,
  ): Promise<{
    readonly dvv: Actor;
    readonly issuer: Actor;
    readonly operator: Actor;
    readonly successor: Actor;
  }> {
    const dvvTask = this.keycloak
      .ledgerIdentity('dvv', secrets.dvvClientSecret)
      .then((identity) => this.actor('dvv', identity));
    const issuerTask = this.keycloak
      .ledgerIdentity('test-token-issuer-cip112', secrets.tokenIssuerClientSecret)
      .then((identity) => this.actor('test-token-issuer-cip112', identity));
    const operatorTask = completeTogether([dvvTask, issuerTask]).then(([dvv, issuer]) =>
      this.actor('operator', operatorIdentity, [dvv.party, issuer.party]),
    );
    const successorTask = completeTogether([
      dvvTask,
      issuerTask,
      this.keycloak.ledgerIdentity('successor', secrets.successorClientSecret),
    ]).then(([dvv, issuer, identity]) => this.actor('successor', identity, [dvv.party, issuer.party]));
    const [dvv, issuer, operator, successor] = await completeTogether([
      dvvTask,
      issuerTask,
      operatorTask,
      successorTask,
    ]);
    return { dvv, issuer, operator, successor };
  }

  /** Initializes a fixture identity, preserving a provisioned user's primary party. */
  async actor(name: string, identity?: ServiceIdentity, readers: readonly string[] = []): Promise<Actor> {
    const [resolved, initialParty] = await completeTogether([
      identity === undefined ? this.keycloak.ledgerIdentity(name) : Promise.resolve(identity),
      this.admin.ensureParty(`dex-${name}`),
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

  /** A fixture account whose role the database owns from the start. */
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
