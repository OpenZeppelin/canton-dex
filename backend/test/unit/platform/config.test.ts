import { describe, expect, it } from 'vitest';
import { bootstrapFixtureName, loadBootstrapConfig } from '../../../src/platform/config.js';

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
