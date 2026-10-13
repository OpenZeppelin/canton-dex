import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ServiceCredentials } from '../../../src/canton/credentials.js';
import { GRPC, LedgerHttp, type LedgerRejected } from '../../../src/canton/http.js';
import { Ledger } from '../../../src/canton/ledger.js';
import { cantonError, type Answer } from '../support/participant.js';
import { participantFixture } from './fixtures/http.js';

function grant(name: string, party?: string) {
  return { kind: { [name]: { value: party === undefined ? {} : { party } } } };
}

describe('service read rights before informational cache reuse', () => {
  const participant = participantFixture();
  let ledger: Ledger;
  let credentials: ServiceCredentials;
  let answer: Answer;

  beforeEach(async () => {
    answer = { body: { rights: [] } };
    await participant.open({ 'GET /v2/users/operator%2Fuser/rights': () => answer });
    credentials = new ServiceCredentials(new URL('/unused-token', participant.url), {
      userId: 'operator/user',
      clientId: 'operator',
      clientSecret: 'unused',
    });
    vi.spyOn(credentials, 'token').mockResolvedValue('current-service-token');
    ledger = Ledger.service(new LedgerHttp(participant.url), credentials);
  });

  it.each([
    { rights: [grant('CanReadAs', 'dvv')], parties: ['dvv'], allowed: true },
    { rights: [grant('CanActAs', 'operator')], parties: ['operator'], allowed: true },
    {
      rights: [grant('CanReadAs', 'dvv'), grant('CanActAs', 'operator')],
      parties: ['operator', 'dvv'],
      allowed: true,
    },
    { rights: [grant('CanReadAsAnyParty')], parties: ['operator', 'dvv'], allowed: true },
    { rights: [grant('CanReadAs', 'dvv')], parties: ['other'], allowed: false },
    { rights: [grant('CanReadAs', 'dvv')], parties: ['dvv', 'operator'], allowed: false },
    { rights: [grant('CanExecuteAs', 'dvv')], parties: ['dvv'], allowed: false },
    { rights: [grant('CanExecuteAsAnyParty')], parties: ['dvv'], allowed: false },
    { rights: [grant('ParticipantAdmin')], parties: ['dvv'], allowed: false },
    { rights: [grant('IdentityProviderAdmin')], parties: ['dvv'], allowed: false },
    { rights: [], parties: ['dvv'], allowed: false },
    { rights: [{}], parties: ['dvv'], allowed: false },
  ])('requires explicit read rights: $rights for $parties => $allowed', async ({ rights, parties, allowed }) => {
    answer = { body: { rights } };
    expect(await ledger.canReadAs(parties)).toBe(allowed);
    expect(participant.exchanges).toHaveLength(1);
    expect(participant.exchanges[0]).toMatchObject({
      method: 'GET',
      path: '/v2/users/operator%2Fuser/rights',
      authorization: 'Bearer current-service-token',
    });
  });

  it('fetches rights with the current service token on every call and observes revocation', async () => {
    answer = { body: { rights: [grant('CanReadAs', 'dvv')] } };
    expect(await ledger.canReadAs(['dvv'])).toBe(true);
    answer = { body: { rights: [] } };
    vi.spyOn(credentials, 'token').mockResolvedValue('refreshed-service-token');
    expect(await ledger.canReadAs(['dvv'])).toBe(false);
    expect(participant.exchanges.map(({ authorization }) => authorization)).toEqual([
      'Bearer current-service-token',
      'Bearer refreshed-service-token',
    ]);
  });

  it('propagates the participant refusal rather than treating an unavailable rights response as permission', async () => {
    answer = cantonError(403, GRPC.PERMISSION_DENIED, 'User is deactivated', 'PERMISSION_DENIED');
    await expect(ledger.canReadAs(['dvv'])).rejects.toMatchObject({
      status: 403,
      code: 'PERMISSION_DENIED',
      grpcCode: GRPC.PERMISSION_DENIED,
    } satisfies Partial<LedgerRejected>);
  });

  it('does not allow malformed rights to authorize reuse', async () => {
    answer = { body: { rights: [grant('CanReadAs')] } };
    await expect(ledger.canReadAs(['dvv'])).rejects.toThrow('CanReadAs party');
  });

  it('cannot inspect a caller token as a service user or borrow service rights', async () => {
    await expect(ledger.forCaller('caller-token').canReadAs(['dvv'])).rejects.toThrow(
      'A caller token has no service user',
    );
    expect(participant.exchanges).toEqual([]);
  });
});
