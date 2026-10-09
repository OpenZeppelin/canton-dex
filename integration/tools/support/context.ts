import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createDexClient, type DexClient } from "@canton-dex/client";
import {
  administratorIdentity,
  Keycloak,
  required,
  serviceToken,
  TRADER_PASSWORD,
  type ServiceIdentity,
} from "./auth.js";
import { Database } from "./database.js";
import { Ledger } from "./ledger.js";

export interface User {
  readonly name: string;
  readonly client: DexClient;
  token(): Promise<string>;
}
export interface Actor extends User {
  readonly partyId: string;
  readonly ledger: Ledger;
}
export interface ProvisionedActor {
  name: string;
  password: string;
  partyId: string;
  identity: ServiceIdentity;
}
export interface Context {
  readonly operator: Actor;
  readonly dvv: Actor;
  readonly successor: Actor;
  readonly database: Database;
  readonly ledger: Ledger;
  user(label: string): Promise<User>;
  login(name: string, password?: string): Promise<User>;
  close(): Promise<void>;
}

export const stateDirectory = (): string =>
  process.env.INTEGRATION_STATE_DIR ?? "/state";

/** No onboarding or business operations run implicitly when a context opens. */
export async function createContext(): Promise<Context> {
  const database = new Database();
  const keycloak = new Keycloak();
  const baseUrl = process.env.DEX_TEST_BASE_URL ?? "http://backend:8080";
  const ledgerUrl = required("DEX_LEDGER_API_URL");
  const namespace = required("DEX_BOOTSTRAP_FIXTURE_NAMESPACE");
  const suffix = `-${namespace}`;
  const user = (name: string, password: string): User => {
    const token = keycloak.userToken(name, password);
    return {
      name,
      token,
      client: createDexClient({
        baseUrl,
        getAccessToken: token,
        fetchImpl: (input, init) =>
          fetch(input, {
            ...init,
            signal: init?.signal
              ? AbortSignal.any([init.signal, AbortSignal.timeout(90_000)])
              : AbortSignal.timeout(90_000),
          }),
      }),
    };
  };
  const actor = (profile: ProvisionedActor): Actor => ({
    ...user(profile.name, profile.password),
    partyId: profile.partyId,
    ledger: new Ledger({
      url: ledgerUrl,
      token: serviceToken(profile.identity),
      userId: profile.identity.userId,
    }),
  });
  try {
    const fixtures = await database.rows<{
      name: string;
      party_id: string;
      ledger_user_id: string;
      ledger_client_id: string;
    }>(
      "SELECT name,party_id,ledger_user_id,ledger_client_id FROM fixture_parties",
    );
    if (
      !fixtures.some((fixture) => fixture.name === "dvv") ||
      !fixtures.some((fixture) => fixture.name === "operator") ||
      fixtures.length < 3 ||
      new Set(fixtures.map((fixture) => fixture.party_id)).size !==
        fixtures.length
    )
      throw new Error(
        "Bootstrap must provision distinct integration authorities",
      );
    for (const fixture of fixtures) {
      if (!fixture.party_id.startsWith(`dex-${fixture.name}-${namespace}::`))
        throw new Error(
          `Bootstrap did not isolate ${fixture.name} for ${namespace}`,
        );
    }
    const fixture = (name: string): (typeof fixtures)[number] => {
      const row = fixtures.find((item) => item.name === name);
      if (!row) throw new Error(`Bootstrap did not provision ${name}`);
      return row;
    };
    const initial = fixture("operator");
    const governance = fixture("dvv");
    const adminIdentity = administratorIdentity();
    const ledger = new Ledger({
      url: ledgerUrl,
      token: serviceToken(adminIdentity),
      userId: adminIdentity.userId,
      observationParty: governance.party_id,
    });
    let successor: Actor | undefined;
    const operator = actor({
      name: `operator${suffix}`,
      password: process.env.DEX_BOOTSTRAP_OPERATOR_PASSWORD ?? "operator",
      partyId: initial.party_id,
      identity: {
        userId: initial.ledger_user_id,
        clientId: initial.ledger_client_id,
        clientSecret: required("DEX_CANTON_CLIENT_SECRET"),
      },
    });
    const dvv = actor({
      name: `dvv${suffix}`,
      password: process.env.DEX_BOOTSTRAP_DVV_PASSWORD ?? "dvv",
      partyId: governance.party_id,
      identity: {
        userId: governance.ledger_user_id,
        clientId: governance.ledger_client_id,
        clientSecret: process.env.DEX_DVV_CLIENT_SECRET ?? "local-fixture-dvv",
      },
    });
    return {
      operator,
      dvv,
      get successor() {
        const path = join(stateDirectory(), "actors.json");
        if (!existsSync(path))
          throw new Error(
            "Only the operator-succession scenario provisions a successor",
          );
        return (successor ??= actor(
          JSON.parse(readFileSync(path, "utf8")) as ProvisionedActor,
        ));
      },
      database,
      ledger,
      async user(label: string) {
        const name = `${label.replace(/[^a-zA-Z0-9-]/g, "-").slice(0, 40)}-${randomUUID()}`;
        await keycloak.createUser(name);
        return user(name, TRADER_PASSWORD);
      },
      async login(name: string, password = TRADER_PASSWORD) {
        return user(name, password);
      },
      close: () => database.close(),
    };
  } catch (error) {
    await database.close();
    throw error;
  }
}

export async function withContext(
  run: (context: Context) => Promise<void>,
): Promise<void> {
  const context = await createContext();
  try {
    await run(context);
  } finally {
    await context.close();
  }
}
