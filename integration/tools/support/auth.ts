import { randomUUID } from "node:crypto";
import { record, text } from "./json.js";

const REQUEST_TIMEOUT_MS = 15_000;
export const TRADER_PASSWORD = "integration-password";
export interface ServiceIdentity {
  userId: string;
  clientId: string;
  clientSecret: string;
}

export function required(name: string): string {
  const value = process.env[name];
  if (!value?.trim()) throw new Error(`Missing configuration: ${name}`);
  return value;
}

/** Each actor owns its refresh; concurrent requests share one real OAuth exchange. */
export function tokenProvider(
  url: string,
  form: Record<string, string>,
): () => Promise<string> {
  let cached: { value: string; expiresAt: number } | undefined;
  let pending: Promise<string> | undefined;
  return async () => {
    if (cached && Date.now() < cached.expiresAt) return cached.value;
    pending ??= (async () => {
      const response = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams(form),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (!response.ok)
        throw new Error(`OAuth token request returned HTTP ${response.status}`);
      const payload = record(await response.json(), "OAuth token");
      const value = text(payload.access_token);
      const expiresIn = Number(payload.expires_in ?? 60);
      if (!value || !Number.isFinite(expiresIn) || expiresIn <= 0)
        throw new Error("OAuth response has no valid token lifetime");
      cached = {
        value,
        expiresAt: Date.now() + Math.max(1, expiresIn - 20) * 1_000,
      };
      return value;
    })().finally(() => {
      pending = undefined;
    });
    return pending;
  };
}

export function serviceToken(identity: ServiceIdentity): () => Promise<string> {
  return tokenProvider(required("DEX_CANTON_TOKEN_URL"), {
    grant_type: "client_credentials",
    client_id: identity.clientId,
    client_secret: identity.clientSecret,
  });
}

export function administratorIdentity(): ServiceIdentity {
  return {
    userId: required("DEX_BOOTSTRAP_LEDGER_USER_ID"),
    clientId: required("DEX_BOOTSTRAP_LEDGER_CLIENT_ID"),
    clientSecret: required("DEX_BOOTSTRAP_LEDGER_CLIENT_SECRET"),
  };
}

export class Keycloak {
  private readonly baseUrl = (
    process.env.DEX_KEYCLOAK_URL ?? required("DEX_BOOTSTRAP_KEYCLOAK_URL")
  ).replace(/\/+$/, "");
  private readonly adminToken = tokenProvider(
    `${this.baseUrl}/realms/master/protocol/openid-connect/token`,
    {
      grant_type: "password",
      client_id: "admin-cli",
      username: required("DEX_BOOTSTRAP_KEYCLOAK_USERNAME"),
      password: required("DEX_BOOTSTRAP_KEYCLOAK_PASSWORD"),
    },
  );

  private async request(
    method: string,
    path: string,
    body: unknown = undefined,
    expected = 200,
  ): Promise<Response> {
    const response = await fetch(`${this.baseUrl}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${await this.adminToken()}`,
        "content-type": "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (response.status !== expected)
      throw new Error(
        `Keycloak ${method} ${path.split("?")[0]} returned HTTP ${response.status}; expected ${expected}`,
      );
    return response;
  }

  userToken(name: string, password = TRADER_PASSWORD): () => Promise<string> {
    return tokenProvider(
      `${this.baseUrl}/realms/Dex/protocol/openid-connect/token`,
      {
        grant_type: "password",
        client_id: "backend-tests",
        username: name,
        password,
      },
    );
  }

  async createUser(name: string, password = TRADER_PASSWORD): Promise<string> {
    const response = await this.request(
      "POST",
      "/admin/realms/Dex/users",
      {
        username: name,
        enabled: true,
        firstName: name,
        lastName: "Integration",
        email: `${name}@example.test`,
        emailVerified: true,
        credentials: [{ type: "password", value: password, temporary: false }],
      },
      201,
    );
    const userId = response.headers
      .get("location")
      ?.match(
        /\/admin\/realms\/Dex\/users\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i,
      )?.[1];
    if (!userId)
      throw new Error("Keycloak user creation returned no valid user Location");
    return userId;
  }

  async createService(
    name: string,
    clientSecret = randomUUID(),
  ): Promise<ServiceIdentity> {
    const clientId = `dex-integration-${name}`;
    await this.request(
      "POST",
      "/admin/realms/AppProvider/clients",
      {
        clientId,
        enabled: true,
        secret: clientSecret,
        publicClient: false,
        clientAuthenticatorType: "client-secret",
        serviceAccountsEnabled: true,
        standardFlowEnabled: false,
        directAccessGrantsEnabled: false,
        protocol: "openid-connect",
        defaultClientScopes: ["audience_canton_network", "basic"],
      },
      201,
    );
    const clients = await this.request(
      "GET",
      `/admin/realms/AppProvider/clients?clientId=${encodeURIComponent(clientId)}`,
    );
    const matches: unknown = await clients.json();
    if (!Array.isArray(matches) || matches.length !== 1)
      throw new Error("Expected exactly one provisioned Keycloak service");
    const id = text(matches[0], "id");
    const user = await this.request(
      "GET",
      `/admin/realms/AppProvider/clients/${encodeURIComponent(id)}/service-account-user`,
    );
    return { userId: text(await user.json(), "id"), clientId, clientSecret };
  }
}
