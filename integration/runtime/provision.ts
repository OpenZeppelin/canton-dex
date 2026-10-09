import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import pg from "pg";
import {
  administratorIdentity,
  Keycloak,
  required,
  serviceToken,
} from "../tools/support/auth.js";
import {
  stateDirectory,
  type ProvisionedActor,
} from "../tools/support/context.js";
import { databaseConfig } from "../tools/support/database.js";
import { text } from "../tools/support/json.js";
import { Ledger } from "../tools/support/ledger.js";

function administration(): { userId: string; ledger: Ledger } {
  const identity = administratorIdentity();
  return {
    userId: identity.userId,
    ledger: new Ledger({
      url: required("DEX_LEDGER_API_URL"),
      token: serviceToken(identity),
      userId: identity.userId,
    }),
  };
}

async function warm(): Promise<void> {
  const { ledger, userId } = administration();
  await ledger.call("POST", `/v2/users/${encodeURIComponent(userId)}/rights`, {
    userId,
    rights: [{ kind: { CanReadAsAnyParty: { value: {} } } }],
  });
  console.log("Granted the integration administrator ledger read access");
}

function fixtureNamespace(): string {
  const namespace = required("DEX_BOOTSTRAP_FIXTURE_NAMESPACE");
  if (!/^case-[1-9]\d*$/.test(namespace))
    throw new Error("Expected a dedicated case-N fixture namespace");
  return namespace;
}

async function prepareOperator(
  keycloak: Keycloak,
  namespace: string,
  directory: string,
): Promise<void> {
  const identity = await keycloak.createService(`operator-${namespace}`);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await writeFile(
    join(directory, "bootstrap.env"),
    `DEX_CANTON_USER_ID=${identity.userId}\nDEX_CANTON_CLIENT_ID=${identity.clientId}\nDEX_CANTON_CLIENT_SECRET=${identity.clientSecret}\n`,
    { mode: 0o600 },
  );
  console.log(`Prepared the real operator service identity for ${namespace}`);
}

async function prepareOperators(value: string): Promise<void> {
  const count = Number(value);
  if (!Number.isSafeInteger(count) || count < 1)
    throw new Error("Expected a positive integration file count");
  const directory = dirname(required("INTEGRATION_STATE_DIR"));
  const keycloak = new Keycloak();
  for (let index = 1; index <= count; index++)
    await prepareOperator(
      keycloak,
      `case-${index}`,
      join(directory, `${index}`),
    );
}

/** Only administrative identities are seeded; all business state is created through the APIs. */
async function provision(): Promise<void> {
  const database = new pg.Pool(databaseConfig());
  try {
    fixtureNamespace();
    const fixtures = (
      await database.query<{ name: string; party_id: string }>(
        "SELECT name,party_id FROM fixture_parties",
      )
    ).rows;
    const dvv = fixtures.find((fixture) => fixture.name === "dvv");
    if (!dvv) throw new Error("Bootstrap did not provision dvv");
    const keycloak = new Keycloak();
    const { ledger } = administration();
    const successorId = randomUUID();
    const name = `integration-successor-${successorId}`;
    const password = randomUUID();
    const [subject, identity, allocated] = await Promise.all([
      keycloak.createUser(name, password),
      keycloak.createService(`successor-${successorId}`),
      ledger.call(
        "POST",
        "/v2/parties",
        { partyIdHint: `dex-integration-successor-${successorId}` },
        undefined,
        60_000,
      ),
    ]);
    const partyId = text(allocated, "partyDetails", "party");
    await ledger.call("POST", "/v2/users", {
      user: { id: identity.userId, primaryParty: partyId },
      rights: [
        { kind: { CanActAs: { value: { party: partyId } } } },
        { kind: { CanReadAs: { value: { party: dvv.party_id } } } },
      ],
    });
    // The successor can register trader identities when it becomes the active operator.
    await ledger.call("POST", "/v2/users", {
      user: {
        id: subject,
        identityProviderId:
          process.env.DEX_REGISTRATION_IDENTITY_PROVIDER_ID ?? "dex-users",
      },
      rights: [{ kind: { IdentityProviderAdmin: { value: {} } } }],
    });
    await database.query(
      "INSERT INTO accounts(id,issuer,subject,display_name,role,party_id) VALUES($1,$2,$3,$4,$5,$6)",
      [
        randomUUID(),
        required("DEX_IAM_ISSUER"),
        subject,
        name,
        "OPERATOR",
        partyId,
      ],
    );
    const successor: ProvisionedActor = { name, password, partyId, identity };
    const directory = stateDirectory();
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await writeFile(join(directory, "actors.json"), JSON.stringify(successor), {
      mode: 0o600,
    });
    await writeFile(
      join(directory, "operator.env"),
      `DEX_OPERATOR_IDENTITIES=${JSON.stringify([identity])}\n`,
      { mode: 0o600 },
    );
    console.log("Provisioned the integration successor identity");
  } finally {
    await database.end();
  }
}

const args = process.argv.slice(2);
if (args.length === 0) await provision();
else if (args.length === 1 && args[0] === "--warm") await warm();
else if (args.length === 2 && args[0] === "--prepare-operators")
  await prepareOperators(args[1]!);
else
  throw new Error("Usage: provision.ts [--warm | --prepare-operators COUNT]");
