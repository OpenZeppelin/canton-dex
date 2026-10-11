import { describe, expect, it } from 'vitest';
import { bootstrapFixtureName, loadBootstrapConfig, loadConfig } from '../../../src/platform/config.js';

const environment = {
  DEX_DATABASE_HOST: 'postgres',
  DEX_DATABASE_NAME: 'dex',
  DEX_DATABASE_USER: 'dex',
  DEX_DATABASE_PASSWORD: 'dex-local',
  DEX_LEDGER_API_URL: 'http://participant:7575',
  DEX_CANTON_TOKEN_URL: 'http://keycloak:8082/realms/AppProvider/protocol/openid-connect/token',
  DEX_CANTON_USER_ID: 'operator-user',
  DEX_CANTON_CLIENT_ID: 'operator-client',
  DEX_CANTON_CLIENT_SECRET: 'operator-secret',
  DEX_IAM_ISSUER: 'http://localhost:18082/realms/Dex',
  DEX_IAM_JWK_SET_URI: 'http://keycloak:8082/realms/Dex/protocol/openid-connect/certs',
  DEX_REGISTRATION_IDENTITY_PROVIDER_ID: 'dex-users',
  DEX_BOOTSTRAP_KEYCLOAK_URL: 'http://keycloak:8082',
  DEX_BOOTSTRAP_KEYCLOAK_USERNAME: 'admin',
  DEX_BOOTSTRAP_KEYCLOAK_PASSWORD: 'admin',
  DEX_BOOTSTRAP_LEDGER_USER_ID: 'admin-user',
  DEX_BOOTSTRAP_LEDGER_CLIENT_ID: 'admin-client',
  DEX_BOOTSTRAP_LEDGER_CLIENT_SECRET: 'admin-secret',
  DEX_DAR_DIRECTORY: '/dars',
};

const actors = ['operator', 'dvv', 'test-token-issuer-cip112'];

const priceMapping = { instrument: { admin: 'bitcoin-issuer', id: 'BTC' }, coinId: 'bitcoin' };
const marketEnvironment = {
  ...environment,
  DEX_MARKET_PRICE_MAPPINGS: JSON.stringify([priceMapping]),
  DEX_MARKET_COINGECKO_API_KEY: 'configured-key',
};

describe('market price configuration', () => {
  it('leaves external pricing unconfigured by default', () => {
    const config = loadConfig(environment);
    expect(config.marketPrices).toEqual({ maxAgeMs: 300_000 });
    expect(config).not.toHaveProperty('marketFixturePrices');
  });

  it('uses explicit instrument mappings and the demo provider by default', () => {
    expect(loadConfig(marketEnvironment).marketPrices).toEqual({
      maxAgeMs: 300_000,
      coinGecko: { plan: 'demo', apiKey: 'configured-key', mappings: [priceMapping] },
    });
  });

  it('supports pro pricing with a configured observation age', () => {
    const config = loadConfig({
      ...marketEnvironment,
      DEX_MARKET_COINGECKO_PLAN: 'pro',
      DEX_MARKET_PRICE_MAX_AGE_MS: '120000',
    });
    expect(config.marketPrices.maxAgeMs).toBe(120_000);
    expect(config.marketPrices.coinGecko?.plan).toBe('pro');
  });

  it('allows several exact instruments to share the same CoinGecko ID', () => {
    const mappings = [priceMapping, { instrument: { admin: 'another-issuer', id: 'BTC' }, coinId: 'bitcoin' }];
    expect(
      loadConfig({ ...marketEnvironment, DEX_MARKET_PRICE_MAPPINGS: JSON.stringify(mappings) }).marketPrices.coinGecko
        ?.mappings,
    ).toEqual(mappings);
  });

  it.each(['0', '-1', '1.5', '', '1e3', '59999', '86400001', '9007199254740992'])(
    'rejects invalid observation age %s',
    (DEX_MARKET_PRICE_MAX_AGE_MS) => {
      expect(() => loadConfig({ ...environment, DEX_MARKET_PRICE_MAX_AGE_MS })).toThrow('DEX_MARKET_PRICE_MAX_AGE_MS');
    },
  );

  it.each(['', 'free', 'PRO'])('rejects invalid provider plan %s', (DEX_MARKET_COINGECKO_PLAN) => {
    expect(() => loadConfig({ ...environment, DEX_MARKET_COINGECKO_PLAN })).toThrow('DEX_MARKET_COINGECKO_PLAN');
  });

  it.each([
    'invalid JSON',
    '{}',
    '[null]',
    '[1]',
    JSON.stringify([{ coinId: 'bitcoin' }]),
    JSON.stringify([{ ...priceMapping, instrument: [] }]),
    JSON.stringify([{ ...priceMapping, instrument: { admin: '', id: 'BTC' } }]),
    JSON.stringify([{ ...priceMapping, instrument: { admin: 'issuer', id: 1 } }]),
    JSON.stringify([{ ...priceMapping, instrument: { ...priceMapping.instrument, symbol: 'BTC' } }]),
    JSON.stringify([{ ...priceMapping, symbol: 'BTC' }]),
    JSON.stringify([{ ...priceMapping, coinId: '' }]),
    JSON.stringify([{ ...priceMapping, coinId: 'bitcoin,ethereum' }]),
    JSON.stringify([{ ...priceMapping, coinId: 'Bitcoin' }]),
    JSON.stringify([priceMapping, priceMapping]),
  ])('rejects invalid mapping %s', (DEX_MARKET_PRICE_MAPPINGS) => {
    expect(() => loadConfig({ ...marketEnvironment, DEX_MARKET_PRICE_MAPPINGS })).toThrow('DEX_MARKET_PRICE_MAPPINGS');
  });

  it('rejects more than 515 distinct provider IDs', () => {
    const mappings = Array.from({ length: 516 }, (_, index) => ({
      instrument: { admin: 'issuer', id: `token-${String(index)}` },
      coinId: `coin-${String(index)}`,
    }));
    expect(() => loadConfig({ ...marketEnvironment, DEX_MARKET_PRICE_MAPPINGS: JSON.stringify(mappings) })).toThrow(
      'at most 515',
    );
  });

  it('requires the key and mappings together', () => {
    expect(() => loadConfig({ ...marketEnvironment, DEX_MARKET_COINGECKO_API_KEY: undefined })).toThrow(
      'DEX_MARKET_COINGECKO_API_KEY',
    );
    expect(() => loadConfig({ ...marketEnvironment, DEX_MARKET_PRICE_MAPPINGS: undefined })).toThrow(
      'DEX_MARKET_PRICE_MAPPINGS',
    );
  });

  it.each(['', ' ', ' key '])('rejects a blank or padded API key without including it in the error', (apiKey) => {
    expect(() => loadConfig({ ...marketEnvironment, DEX_MARKET_COINGECKO_API_KEY: apiKey })).toThrow(
      'DEX_MARKET_COINGECKO_API_KEY must be nonblank without surrounding whitespace',
    );
  });

  it.each([undefined, 'false', 'true'])(
    'rejects enabled legacy fixed prices when development tokens are %s',
    (DEX_DEVELOPMENT_TOKENS_ENABLED) => {
      expect(() =>
        loadConfig({
          ...marketEnvironment,
          DEX_DEVELOPMENT_TOKENS_ENABLED,
          DEX_MARKET_FIXTURE_PRICES_ENABLED: 'true',
        }),
      ).toThrow('fixed market prices are no longer supported');
    },
  );

  it.each([environment, marketEnvironment])('accepts disabled legacy fixed prices without changing config', (env) => {
    expect(loadConfig({ ...env, DEX_MARKET_FIXTURE_PRICES_ENABLED: 'false' })).toEqual(loadConfig(env));
  });

  it.each(['', 'yes', '1', 'TRUE'])(
    'rejects an unsupported legacy price flag %s',
    (DEX_MARKET_FIXTURE_PRICES_ENABLED) => {
      expect(() => loadConfig({ ...environment, DEX_MARKET_FIXTURE_PRICES_ENABLED })).toThrow(
        'fixed market prices are no longer supported',
      );
    },
  );
});

describe('bootstrap demo pools', () => {
  it('creates the demo pools by default', () => {
    expect(loadBootstrapConfig(environment).bootstrapFixturePools).toBe(true);
  });

  it('allows bootstrap without creating demo pools', () => {
    expect(loadBootstrapConfig({ ...environment, DEX_BOOTSTRAP_POOLS_ENABLED: 'false' }).bootstrapFixturePools).toBe(
      false,
    );
  });

  it.each(['', 'yes', '0', 'TRUE'])('rejects an invalid setting %s', (value) => {
    expect(() => loadBootstrapConfig({ ...environment, DEX_BOOTSTRAP_POOLS_ENABLED: value })).toThrow(
      `DEX_BOOTSTRAP_POOLS_ENABLED must be true or false, not ${value}`,
    );
  });
});

describe('bootstrap fixture namespace', () => {
  it.each([undefined, ''])('preserves existing fixtures when the namespace is %s', (namespace) => {
    const config = loadBootstrapConfig({ ...environment, DEX_BOOTSTRAP_FIXTURE_NAMESPACE: namespace });
    expect(config.fixtureNamespace).toBe('');
    expect(actors.map((name) => bootstrapFixtureName(name, config.fixtureNamespace))).toEqual(actors);
    expect(config.operator).toEqual({
      userId: 'operator-user',
      clientId: 'operator-client',
      clientSecret: 'operator-secret',
    });
    expect(config.dvvClientSecret).toBe('local-fixture-dvv');
    expect(config.tokenIssuerClientSecret).toBe('local-fixture-test-token-issuer-cip112');
    expect(config.operatorPassword).toBe('operator');
    expect(config.dvvPassword).toBe('dvv');
  });

  it('suffixes external actor names while keeping configured credentials unchanged', () => {
    const config = loadBootstrapConfig({ ...environment, DEX_BOOTSTRAP_FIXTURE_NAMESPACE: 'case-7' });
    expect(config.fixtureNamespace).toBe('case-7');
    expect(actors.map((name) => bootstrapFixtureName(name, config.fixtureNamespace))).toEqual([
      'operator-case-7',
      'dvv-case-7',
      'test-token-issuer-cip112-case-7',
    ]);
    expect(config.operator.clientId).toBe('operator-client');
    expect(config.dvvClientSecret).toBe('local-fixture-dvv');
    expect(config.tokenIssuerClientSecret).toBe('local-fixture-test-token-issuer-cip112');
    expect(config.identityProviderId).toBe('dex-users');
  });

  it.each(['Case-7', 'case/7', 'case 7', 'casé', 'x'.repeat(65)])('rejects an invalid namespace %s', (namespace) => {
    expect(() => loadBootstrapConfig({ ...environment, DEX_BOOTSTRAP_FIXTURE_NAMESPACE: namespace })).toThrow(
      'DEX_BOOTSTRAP_FIXTURE_NAMESPACE',
    );
  });
});
