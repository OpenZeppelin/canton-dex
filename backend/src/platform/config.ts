import { DEMO_PARTIES } from '../demo/parties.js';

export interface DatabaseConfig {
  readonly host: string;
  readonly port: number;
  readonly database: string;
  readonly user: string;
  readonly password: string;
}

/** A Ledger API user that authenticates with its own OAuth client credentials. */
export interface ServiceIdentity {
  readonly userId: string;
  readonly clientId: string;
  readonly clientSecret: string;
}

export interface MarketPricesConfig {
  readonly maxAgeMs: number;
  readonly coinGecko?: {
    readonly plan: 'demo' | 'pro';
    readonly apiKey: string;
    readonly mappings: readonly {
      readonly instrument: { readonly admin: string; readonly id: string };
      readonly coinId: string;
    }[];
  };
}

/** The default secret for local fixture service clients, shared by bootstrap and runtime. */
export function fixtureClientSecret(name: string): string {
  return `local-fixture-${name}`;
}

export interface Config {
  readonly database: DatabaseConfig;
  readonly ledgerApiUrl: URL;
  readonly ledgerTokenUrl: URL;
  /** The default operator identity; its ledger user supplies the initial operator party. */
  readonly operator: ServiceIdentity;
  readonly dvvClientSecret: string;
  /** Additional operator identities provisioned outside bootstrap. */
  readonly operatorIdentities: readonly ServiceIdentity[];
  readonly tokenIssuerClientSecret: string;
  readonly issuer: string;
  readonly jwkSetUri: URL;
  /** The Canton identity provider of self-registered traders. */
  readonly identityProviderId: string;
  /** Whether the development faucet routes exist. */
  readonly developmentTokens: boolean;
  readonly marketPrices: MarketPricesConfig;
  /** The largest settlement batch that a family policy may configure. */
  readonly settlementMaxBatchSize: number;
}

export interface BootstrapConfig extends Config {
  /** Optional suffix for development actor names. SQL fixture keys keep their logical names. */
  readonly fixtureNamespace: string;
  /** Whether bootstrap creates and funds the two demo pools. */
  readonly bootstrapFixturePools: boolean;
  readonly keycloakUrl: URL;
  readonly keycloakUsername: string;
  readonly keycloakPassword: string;
  /** The browser operator's password in the user realm, to read its own ledger rights. */
  readonly operatorPassword: string;
  readonly dvvPassword: string;
  /** The participant administrator used for DARs, parties, users and identity providers. */
  readonly administrator: ServiceIdentity;
  readonly darDirectory: string;
}

type Environment = Readonly<Record<string, string | undefined>>;

function required(env: Environment, name: string): string {
  const value = env[name];
  if (!value?.trim()) throw new Error(`Missing required configuration ${name}`);
  return value;
}

function url(env: Environment, name: string): URL {
  const value = required(env, name);
  if (!URL.canParse(value)) throw new Error(`${name} must be a URL, not ${value}`);
  return new URL(value);
}

function port(env: Environment, name: string, fallback: number): number {
  const value = env[name] ?? String(fallback);
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
    throw new Error(`${name} must be a TCP port, not ${value}`);
  }
  return parsed;
}

/** The settlement batch limit: 10 by default, from 1 to 20. */
function settlementMaxBatchSize(env: Environment): number {
  const value = env.DEX_SETTLEMENTS_MAX_BATCH_SIZE ?? '10';
  const parsed = Number(value);
  if (!/^\d+$/.test(value) || parsed < 1 || parsed > 20) {
    throw new Error(`DEX_SETTLEMENTS_MAX_BATCH_SIZE must be between 1 and 20, not ${value}`);
  }
  return parsed;
}

function identity(env: Environment, prefix: string): ServiceIdentity {
  return {
    userId: required(env, `${prefix}_USER_ID`),
    clientId: required(env, `${prefix}_CLIENT_ID`),
    clientSecret: required(env, `${prefix}_CLIENT_SECRET`),
  };
}

function operatorIdentities(env: Environment): readonly ServiceIdentity[] {
  if (env.DEX_OPERATOR_IDENTITIES === undefined) return [];
  let values: unknown;
  try {
    values = JSON.parse(env.DEX_OPERATOR_IDENTITIES);
  } catch {
    throw new Error('DEX_OPERATOR_IDENTITIES must be a JSON array of service identities');
  }
  if (!Array.isArray(values)) throw new Error('DEX_OPERATOR_IDENTITIES must be a JSON array of service identities');
  return values.map((value: unknown, index: number): ServiceIdentity => {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      throw new Error(`DEX_OPERATOR_IDENTITIES[${String(index)}] must be a service identity object`);
    }
    const fields = value as Record<string, unknown>;
    function field(name: keyof ServiceIdentity): string {
      const text = fields[name];
      if (typeof text !== 'string' || !text.trim()) {
        throw new Error(`DEX_OPERATOR_IDENTITIES[${String(index)}].${name} must be a nonblank string`);
      }
      return text;
    }
    return { userId: field('userId'), clientId: field('clientId'), clientSecret: field('clientSecret') };
  });
}

function marketPrices(env: Environment): MarketPricesConfig {
  const age = env.DEX_MARKET_PRICE_MAX_AGE_MS ?? '300000';
  const maxAgeMs = Number(age);
  if (!/^\d+$/.test(age) || !Number.isSafeInteger(maxAgeMs) || maxAgeMs < 60_000 || maxAgeMs > 86_400_000) {
    throw new Error('DEX_MARKET_PRICE_MAX_AGE_MS must be an integer between 60000 and 86400000');
  }
  const plan = env.DEX_MARKET_COINGECKO_PLAN ?? 'demo';
  if (plan !== 'demo' && plan !== 'pro') {
    throw new Error('DEX_MARKET_COINGECKO_PLAN must be demo or pro');
  }
  let values: unknown = [];
  if (env.DEX_MARKET_PRICE_MAPPINGS !== undefined) {
    try {
      values = JSON.parse(env.DEX_MARKET_PRICE_MAPPINGS);
    } catch {
      throw new Error('DEX_MARKET_PRICE_MAPPINGS must be a JSON array');
    }
  }
  if (!Array.isArray(values)) throw new Error('DEX_MARKET_PRICE_MAPPINGS must be a JSON array');
  const instruments = new Set<string>();
  const coinIds = new Set<string>();
  const mappings = values.map((value: unknown, index: number) => {
    const path = `DEX_MARKET_PRICE_MAPPINGS[${String(index)}]`;
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      throw new Error(`${path} must be an instrument mapping object`);
    }
    const fields = value as Record<string, unknown>;
    if (Object.keys(fields).some((key) => key !== 'instrument' && key !== 'coinId')) {
      throw new Error(`${path} contains an unknown field`);
    }
    const instrument = fields.instrument;
    if (typeof instrument !== 'object' || instrument === null || Array.isArray(instrument)) {
      throw new Error(`${path}.instrument must contain admin and id`);
    }
    const identity = instrument as Record<string, unknown>;
    if (Object.keys(identity).some((key) => key !== 'admin' && key !== 'id')) {
      throw new Error(`${path}.instrument contains an unknown field`);
    }
    function field(name: 'admin' | 'id'): string {
      const text = identity[name];
      if (typeof text !== 'string' || !text.trim()) {
        throw new Error(`${path}.instrument.${name} must be a nonblank string`);
      }
      return text;
    }
    const admin = field('admin');
    const id = field('id');
    const key = JSON.stringify([admin, id]);
    if (instruments.has(key)) throw new Error(`${path}.instrument duplicates an earlier mapping`);
    instruments.add(key);
    const coinId = fields.coinId;
    if (typeof coinId !== 'string' || !/^[a-z0-9][a-z0-9-]*$/.test(coinId)) {
      throw new Error(`${path}.coinId must be a CoinGecko ID containing lowercase letters, digits or hyphens`);
    }
    coinIds.add(coinId);
    return { instrument: { admin, id }, coinId };
  });
  if (coinIds.size > 515) throw new Error('DEX_MARKET_PRICE_MAPPINGS allows at most 515 distinct CoinGecko IDs');
  const apiKey = env.DEX_MARKET_COINGECKO_API_KEY;
  if (apiKey !== undefined && (!apiKey.trim() || apiKey !== apiKey.trim())) {
    throw new Error('DEX_MARKET_COINGECKO_API_KEY must be nonblank without surrounding whitespace');
  }
  if (mappings.length === 0) {
    if (apiKey !== undefined) throw new Error('DEX_MARKET_COINGECKO_API_KEY requires DEX_MARKET_PRICE_MAPPINGS');
    return { maxAgeMs };
  }
  if (apiKey === undefined) throw new Error('DEX_MARKET_PRICE_MAPPINGS requires DEX_MARKET_COINGECKO_API_KEY');
  return { maxAgeMs, coinGecko: { plan, apiKey, mappings } };
}

export function loadConfig(env: Environment): Config {
  const legacyFixedPrices = env.DEX_MARKET_FIXTURE_PRICES_ENABLED;
  if (legacyFixedPrices !== undefined && legacyFixedPrices !== 'false') {
    throw new Error('DEX_MARKET_FIXTURE_PRICES_ENABLED: fixed market prices are no longer supported');
  }
  const developmentTokens = env.DEX_DEVELOPMENT_TOKENS_ENABLED?.toLowerCase() === 'true';
  return {
    database: {
      host: required(env, 'DEX_DATABASE_HOST'),
      port: port(env, 'DEX_DATABASE_PORT', 5432),
      database: required(env, 'DEX_DATABASE_NAME'),
      user: required(env, 'DEX_DATABASE_USER'),
      password: required(env, 'DEX_DATABASE_PASSWORD'),
    },
    ledgerApiUrl: url(env, 'DEX_LEDGER_API_URL'),
    ledgerTokenUrl: url(env, 'DEX_CANTON_TOKEN_URL'),
    operator: identity(env, 'DEX_CANTON'),
    dvvClientSecret: env.DEX_DVV_CLIENT_SECRET ?? fixtureClientSecret(DEMO_PARTIES.dvv.name),
    operatorIdentities: operatorIdentities(env),
    tokenIssuerClientSecret: env.DEX_TOKEN_ISSUER_CLIENT_SECRET ?? fixtureClientSecret(DEMO_PARTIES.issuer.name),
    issuer: required(env, 'DEX_IAM_ISSUER'),
    jwkSetUri: url(env, 'DEX_IAM_JWK_SET_URI'),
    identityProviderId: required(env, 'DEX_REGISTRATION_IDENTITY_PROVIDER_ID'),
    developmentTokens,
    marketPrices: marketPrices(env),
    settlementMaxBatchSize: settlementMaxBatchSize(env),
  };
}

/** Derive a fixture's external name without changing its logical SQL key. */
export function bootstrapFixtureName(name: string, namespace: string): string {
  return namespace === '' ? name : `${name}-${namespace}`;
}

function bootstrapFixtureNamespace(env: Environment): string {
  const namespace = env.DEX_BOOTSTRAP_FIXTURE_NAMESPACE ?? '';
  if (namespace !== '' && !/^[a-z0-9-]{1,64}$/.test(namespace)) {
    throw new Error('DEX_BOOTSTRAP_FIXTURE_NAMESPACE must contain 1 to 64 lowercase letters, digits or hyphens');
  }
  return namespace;
}

function bootstrapFixturePools(env: Environment): boolean {
  const value = env.DEX_BOOTSTRAP_POOLS_ENABLED ?? 'true';
  if (value !== 'true' && value !== 'false') {
    throw new Error(`DEX_BOOTSTRAP_POOLS_ENABLED must be true or false, not ${value}`);
  }
  return value === 'true';
}

export function loadBootstrapConfig(env: Environment): BootstrapConfig {
  return {
    ...loadConfig(env),
    fixtureNamespace: bootstrapFixtureNamespace(env),
    bootstrapFixturePools: bootstrapFixturePools(env),
    keycloakUrl: url(env, 'DEX_BOOTSTRAP_KEYCLOAK_URL'),
    keycloakUsername: required(env, 'DEX_BOOTSTRAP_KEYCLOAK_USERNAME'),
    keycloakPassword: required(env, 'DEX_BOOTSTRAP_KEYCLOAK_PASSWORD'),
    operatorPassword: env.DEX_BOOTSTRAP_OPERATOR_PASSWORD ?? DEMO_PARTIES.operator.password,
    dvvPassword: env.DEX_BOOTSTRAP_DVV_PASSWORD ?? DEMO_PARTIES.dvv.password,
    administrator: identity(env, 'DEX_BOOTSTRAP_LEDGER'),
    darDirectory: required(env, 'DEX_DAR_DIRECTORY'),
  };
}
