import { expect, it } from 'vitest';
import { ensureDexLedgerUser } from '../../../src/iam/ledger-user.js';
import { dexIdentityProviderId } from '../../../src/platform/config.js';
import { createFakeLedger, createCantonError, createActAs } from '../../ledger-fixture.js';

const existing = { id: 'trader-subject', identityProviderId: dexIdentityProviderId };
const adminRights = [{ kind: { IdentityProviderAdmin: { value: {} } } }];

it.each(['USER_ALREADY_EXISTS', 6])('accepts an existing active user when Canton answers %s', async (code) => {
  const { api, transport } = createFakeLedger({
    'POST /v2/users': () => Promise.reject(createCantonError({ code })),
    'GET /v2/users/{user-id}': { user: existing },
  });
  await expect(ensureDexLedgerUser(api, 'trader-subject')).resolves.toBeUndefined();
  expect(transport.get).toHaveBeenCalledWith('/v2/users/{user-id}', {
    path: { 'user-id': 'trader-subject' },
    query: { 'identity-provider-id': dexIdentityProviderId },
  });
});

it.each([
  ['is deactivated', { isDeactivated: true }],
  ['belongs to another identity provider', { identityProviderId: '' }],
  ['has another ID', { id: 'someone-else' }],
])('refuses an existing user that %s', async (_case, changes) => {
  const { api } = createFakeLedger({
    'POST /v2/users': () => Promise.reject(createCantonError({ code: 'USER_ALREADY_EXISTS' })),
    'GET /v2/users/{user-id}': { user: { ...existing, ...changes } },
  });
  await expect(ensureDexLedgerUser(api, 'trader-subject')).rejects.toThrow('does not match the active DEX identity');
});

it('rejects a request to grant rights while preserving a wallet primary party before contacting the participant', async () => {
  const { api, transport } = createFakeLedger({});
  const result = ensureDexLedgerUser(api, 'wallet-user', {
    preservePrimaryParty: true,
    // @ts-expect-error This also covers untyped callers of the provisioner.
    rights: [createActAs('venue')],
  });
  await expect(result).rejects.toThrow('Preserving a primary party cannot grant user rights');
  expect(transport.post).not.toHaveBeenCalled();
});

it('passes any other failure through', async () => {
  const failure = createCantonError({ code: 'PERMISSION_DENIED', grpcCodeValue: 7 });
  const { api, transport } = createFakeLedger({ 'POST /v2/users': () => Promise.reject(failure) });
  await expect(ensureDexLedgerUser(api, 'trader-subject')).rejects.toBe(failure);
  expect(transport.get).not.toHaveBeenCalled();
});

it('creates the operator user with its party and grants rights only to one that already existed', async () => {
  const rights = [{ kind: { IdentityProviderAdmin: { value: {} } } }, createActAs('operator::1220')];
  const user = { id: 'operator-user', identityProviderId: dexIdentityProviderId, primaryParty: 'operator::1220' };
  const created = createFakeLedger({ 'POST /v2/users': { user } });
  await ensureDexLedgerUser(created.api, 'operator-user', { rights, primaryParty: 'operator::1220' });
  expect(created.transport.post).toHaveBeenCalledExactlyOnceWith('/v2/users', { body: { user, rights } });

  const existed = createFakeLedger({
    'POST /v2/users': () => Promise.reject(createCantonError({ code: 'USER_ALREADY_EXISTS' })),
    'GET /v2/users/{user-id}': { user },
    'POST /v2/users/{user-id}/rights': {},
  });
  await ensureDexLedgerUser(existed.api, 'operator-user', { rights, primaryParty: 'operator::1220' });
  expect(existed.transport.post).toHaveBeenLastCalledWith('/v2/users/{user-id}/rights', {
    path: { 'user-id': 'operator-user' },
    body: { userId: 'operator-user', identityProviderId: dexIdentityProviderId, rights },
  });
  const otherParty = createFakeLedger({
    'POST /v2/users': () => Promise.reject(createCantonError({ code: 'USER_ALREADY_EXISTS' })),
    'GET /v2/users/{user-id}': { user: { ...user, primaryParty: 'someone::1220' } },
  });
  await expect(
    ensureDexLedgerUser(otherParty.api, 'operator-user', { rights, primaryParty: 'operator::1220' }),
  ).rejects.toThrow('does not match');
});

it('creates users in the DEX identity provider and checks existing users before granting rights', async () => {
  const user = { id: 'trader', identityProviderId: dexIdentityProviderId };
  const provisioner = { ...user, id: 'provisioner' };
  const exists = createCantonError({ code: 'USER_ALREADY_EXISTS' });
  const { api, transport } = createFakeLedger({});

  transport.post.mockResolvedValueOnce({ user });
  await ensureDexLedgerUser(api, user.id);
  expect(transport.post).toHaveBeenLastCalledWith('/v2/users', { body: { user, rights: [] } });

  transport.post.mockRejectedValueOnce(exists);
  transport.get.mockResolvedValueOnce({ user });
  await ensureDexLedgerUser(api, user.id);
  expect(transport.get).toHaveBeenLastCalledWith('/v2/users/{user-id}', {
    path: { 'user-id': user.id },
    query: { 'identity-provider-id': dexIdentityProviderId },
  });

  transport.post.mockResolvedValueOnce({ user: provisioner });
  await ensureDexLedgerUser(api, provisioner.id, { rights: adminRights });
  expect(transport.post).toHaveBeenLastCalledWith('/v2/users', { body: { user: provisioner, rights: adminRights } });
  transport.post.mockRejectedValueOnce(exists).mockResolvedValueOnce({});
  transport.get.mockResolvedValueOnce({ user: provisioner });
  await ensureDexLedgerUser(api, provisioner.id, { rights: adminRights });
  expect(transport.post).toHaveBeenLastCalledWith('/v2/users/{user-id}/rights', {
    path: { 'user-id': provisioner.id },
    body: { userId: provisioner.id, identityProviderId: dexIdentityProviderId, rights: adminRights },
  });
});

it.each([
  ['without rights to grant', 'trader', undefined],
  ['with rights to grant', 'provisioner', { rights: adminRights }],
])('refuses a deactivated existing user %s after one create request', async (_case, id, options) => {
  const account = { id, identityProviderId: dexIdentityProviderId };
  const { api, transport } = createFakeLedger({});
  transport.post.mockRejectedValueOnce(createCantonError({ code: 'USER_ALREADY_EXISTS' }));
  transport.get.mockResolvedValueOnce({ user: { ...account, isDeactivated: true } });
  await expect(ensureDexLedgerUser(api, account.id, options)).rejects.toThrow('active DEX identity');
  expect(transport.post).toHaveBeenCalledExactlyOnceWith('/v2/users', {
    body: { user: account, rights: options?.rights ?? [] },
  });
  expect(transport.get).toHaveBeenLastCalledWith('/v2/users/{user-id}', {
    path: { 'user-id': account.id },
    query: { 'identity-provider-id': dexIdentityProviderId },
  });
});
