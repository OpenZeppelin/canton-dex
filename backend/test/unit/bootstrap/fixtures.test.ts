import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler } from 'kysely';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DevelopmentFixtures, type Actor } from '../../../src/bootstrap/fixtures.js';
import { KeycloakFixtures } from '../../../src/bootstrap/keycloak.js';
import { CantonAdmin } from '../../../src/canton/admin.js';
import { ServiceCredentials } from '../../../src/canton/credentials.js';
import { LedgerHttp } from '../../../src/canton/http.js';
import { Ledger } from '../../../src/canton/ledger.js';
import type { Database } from '../../../src/platform/database.js';

const DVV_NAME = 'dvv';
const ISSUER_NAME = 'test-token-issuer-cip112';
const OPERATOR_NAME = 'operator';
const DVV_PARTY = 'dvv-party';
const ISSUER_PARTY = 'issuer-party';
const OPERATOR_PARTY = 'operator-party';
const OPERATOR_IDENTITY = { userId: 'operator-user', clientId: 'operator-client', clientSecret: 'unused' };
const ENDPOINT = new URL('http://fixture.invalid');

function nextTurn(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function serviceLedger(userId: string): Ledger {
  return Ledger.service(
    new LedgerHttp(ENDPOINT),
    new ServiceCredentials(ENDPOINT, { userId, clientId: userId, clientSecret: 'unused' }),
  );
}

function controlledActors(fixtures: DevelopmentFixtures) {
  const dvv = Promise.withResolvers<Actor>();
  const issuer = Promise.withResolvers<Actor>();
  const operator = Promise.withResolvers<Actor>();
  const actors = {
    dvv: { name: DVV_NAME, party: DVV_PARTY, ledger: serviceLedger(DVV_NAME) },
    issuer: { name: ISSUER_NAME, party: ISSUER_PARTY, ledger: serviceLedger(ISSUER_NAME) },
    operator: { name: OPERATOR_NAME, party: OPERATOR_PARTY, ledger: serviceLedger(OPERATOR_IDENTITY.userId) },
  };
  const create = vi.spyOn(fixtures, 'actor').mockImplementation((name) => {
    if (name === DVV_NAME) return dvv.promise;
    if (name === ISSUER_NAME) return issuer.promise;
    if (name === OPERATOR_NAME) return operator.promise;
    return Promise.reject(new Error(`Unexpected fixture actor ${name}`));
  });
  const release = () => {
    dvv.resolve(actors.dvv);
    issuer.resolve(actors.issuer);
    operator.resolve(actors.operator);
  };
  return { dvv, issuer, operator, actors, create, release };
}

describe('development fixture actors', () => {
  let db: Kysely<Database>;
  let fixtures: DevelopmentFixtures;
  let admin: CantonAdmin;
  let keycloak: KeycloakFixtures;
  const queries: { sql: string; parameters: readonly unknown[] }[] = [];

  beforeEach(() => {
    queries.length = 0;
    db = new Kysely<Database>({
      dialect: {
        createAdapter: () => new PostgresAdapter(),
        createDriver: () => new DummyDriver(),
        createIntrospector: (database) => new PostgresIntrospector(database),
        createQueryCompiler: () => new PostgresQueryCompiler(),
      },
      log: (event) => {
        if (event.level === 'query') queries.push(event.query);
      },
    });
    admin = new CantonAdmin(serviceLedger('administrator'));
    keycloak = new KeycloakFixtures(ENDPOINT, 'admin', 'unused');
    fixtures = new DevelopmentFixtures(db, admin, keycloak, new LedgerHttp(ENDPOINT), ENDPOINT);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await db.destroy();
  });

  it('resolves identity and party independently, then forwards the correct user and read permissions', async () => {
    const identity = Promise.withResolvers<typeof OPERATOR_IDENTITY>();
    const party = Promise.withResolvers<string>();
    const ledgerIdentity = vi.spyOn(keycloak, 'ledgerIdentity').mockReturnValue(identity.promise);
    const ensureParty = vi.spyOn(admin, 'ensureParty').mockReturnValue(party.promise);
    const ensureUser = vi.spyOn(admin, 'ensureUser').mockResolvedValue();
    const creation = fixtures.actor(OPERATOR_NAME, undefined, [DVV_PARTY]);
    try {
      await nextTurn();
      expect(ledgerIdentity).toHaveBeenCalledWith(OPERATOR_NAME);
      expect(ensureParty).toHaveBeenCalledWith('dex-operator');
      expect(ensureUser).not.toHaveBeenCalled();
      identity.resolve(OPERATOR_IDENTITY);
      await nextTurn();
      expect(ensureUser).not.toHaveBeenCalled();
    } finally {
      identity.resolve(OPERATOR_IDENTITY);
      party.resolve(OPERATOR_PARTY);
    }
    const actor = await creation;
    expect(ensureUser).toHaveBeenCalledWith(OPERATOR_IDENTITY.userId, OPERATOR_PARTY, [DVV_PARTY]);
    expect(actor.name).toBe(OPERATOR_NAME);
    expect(actor.party).toBe(OPERATOR_PARTY);
    expect(actor.ledger.userId).toBe(OPERATOR_IDENTITY.userId);
    expect(queries).toHaveLength(1);
    expect(queries[0]?.sql).toContain('insert into "fixture_parties"');
    expect(queries[0]?.parameters).toEqual([
      OPERATOR_NAME,
      OPERATOR_PARTY,
      OPERATOR_IDENTITY.userId,
      OPERATOR_IDENTITY.clientId,
    ]);
  });

  it('starts the operator as soon as DVV is ready and forwards its reader party while issuer remains pending', async () => {
    const tasks = controlledActors(fixtures);
    const result = fixtures.actors(OPERATOR_IDENTITY);
    try {
      await nextTurn();
      expect(tasks.create).toHaveBeenCalledWith(DVV_NAME);
      expect(tasks.create).toHaveBeenCalledWith(ISSUER_NAME);
      expect(tasks.create).not.toHaveBeenCalledWith(OPERATOR_NAME, expect.anything(), expect.anything());
      tasks.dvv.resolve(tasks.actors.dvv);
      await nextTurn();
      expect(tasks.create).toHaveBeenCalledWith(OPERATOR_NAME, OPERATOR_IDENTITY, [DVV_PARTY]);
      tasks.operator.resolve(tasks.actors.operator);
      await nextTurn();
      expect(tasks.create).toHaveBeenCalledTimes(3);
    } finally {
      tasks.release();
    }
    expect(await result).toEqual(tasks.actors);
  });

  it('waits for the pending issuer before database cleanup when DVV fails', async () => {
    const tasks = controlledActors(fixtures);
    const failure = new Error('DVV unavailable');
    const destroy = vi.spyOn(db, 'destroy');
    const result = fixtures.actors(OPERATOR_IDENTITY).finally(() => db.destroy());
    const assertion = expect(result).rejects.toBe(failure);
    try {
      tasks.dvv.reject(failure);
      await nextTurn();
      expect(destroy).not.toHaveBeenCalled();
      expect(tasks.create).toHaveBeenCalledTimes(2);
      tasks.issuer.resolve(tasks.actors.issuer);
    } finally {
      tasks.release();
    }
    await assertion;
    expect(destroy).toHaveBeenCalledTimes(1);
  });

  it('drains the chained operator before database cleanup after the issuer fails', async () => {
    const tasks = controlledActors(fixtures);
    const failure = new Error('issuer unavailable');
    const destroy = vi.spyOn(db, 'destroy');
    const result = fixtures.actors(OPERATOR_IDENTITY).finally(() => db.destroy());
    const assertion = expect(result).rejects.toBe(failure);
    try {
      tasks.issuer.reject(failure);
      await nextTurn();
      expect(destroy).not.toHaveBeenCalled();
      tasks.dvv.resolve(tasks.actors.dvv);
      await nextTurn();
      expect(tasks.create).toHaveBeenCalledWith(OPERATOR_NAME, OPERATOR_IDENTITY, [DVV_PARTY]);
      expect(destroy).not.toHaveBeenCalled();
      tasks.operator.resolve(tasks.actors.operator);
    } finally {
      tasks.release();
    }
    await assertion;
    expect(destroy).toHaveBeenCalledTimes(1);
  });
});
