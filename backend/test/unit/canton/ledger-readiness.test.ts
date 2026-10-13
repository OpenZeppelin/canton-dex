import { beforeEach, describe, expect, it } from 'vitest';
import { ServiceCredentials } from '../../../src/canton/credentials.js';
import { LedgerHttp, LedgerRejected } from '../../../src/canton/http.js';
import { Ledger, ledgerReady } from '../../../src/canton/ledger.js';
import { DEX_PACKAGE_ID } from '../../../src/canton/packages.js';
import { cantonError, TOKEN_ROUTE, type Answer } from '../support/participant.js';
import { participantFixture } from './fixtures/http.js';

const PACKAGE_PATH = `/v2/packages/${DEX_PACKAGE_ID}/status`;

describe('ledger readiness', () => {
  const participant = participantFixture();
  let ledger: Ledger;
  let packageStatus: string | undefined;
  let packageFailure: Answer | undefined;
  let primaryParty: string;
  let connected: boolean;
  let userFailure: Answer | undefined;

  beforeEach(async () => {
    packageStatus = 'PACKAGE_STATUS_REGISTERED';
    packageFailure = undefined;
    primaryParty = 'operator-party';
    connected = true;
    userFailure = undefined;
    await participant.open({
      ...TOKEN_ROUTE,
      'GET /v2/state/ledger-end': () => ({ body: { offset: 40 } }),
      'GET /v2/users/operator-user': () => userFailure ?? { body: { user: { primaryParty } } },
      'GET /v2/state/connected-synchronizers': ({ query }) => {
        expect(query.get('party')).toBe(primaryParty);
        return {
          body: {
            connectedSynchronizers: connected ? [{ synchronizerAlias: 'local', synchronizerId: 'synchronizer' }] : [],
          },
        };
      },
      [`GET ${PACKAGE_PATH}`]: () => packageFailure ?? { body: { packageStatus } },
    });
    ledger = Ledger.service(
      new LedgerHttp(participant.url),
      new ServiceCredentials(new URL('/token', participant.url), {
        userId: 'operator-user',
        clientId: 'operator',
        clientSecret: 'secret',
      }),
    );
  });

  it('checks only the required package without downloading the full package catalogue', async () => {
    await ledgerReady(ledger);
    expect(participant.exchanges.map(({ path }) => path).filter((path) => path.startsWith('/v2/'))).toEqual([
      '/v2/state/ledger-end',
      '/v2/users/operator-user',
      '/v2/state/connected-synchronizers',
      PACKAGE_PATH,
    ]);
  });

  it.each([undefined, 'PACKAGE_STATUS_UNSPECIFIED', 'UNKNOWN_STATUS'])(
    'does not report an unregistered package as ready: %s',
    async (status) => {
      packageStatus = status;
      await expect(ledgerReady(ledger)).rejects.toThrow('Application package is missing');
    },
  );

  it('observes package removal on the next probe without caching a previous success', async () => {
    await ledgerReady(ledger);
    packageStatus = 'PACKAGE_STATUS_UNSPECIFIED';
    await expect(ledgerReady(ledger)).rejects.toThrow('Application package is missing');
    packageStatus = 'PACKAGE_STATUS_REGISTERED';
    await ledgerReady(ledger);
    expect(participant.exchanges.filter(({ path }) => path === PACKAGE_PATH)).toHaveLength(3);
  });

  it('propagates a package read denial after a successful probe', async () => {
    await ledgerReady(ledger);
    packageFailure = cantonError(403, 7, 'Permission denied');
    await expect(ledgerReady(ledger)).rejects.toBeInstanceOf(LedgerRejected);
  });

  it('refreshes the service user and its synchronizer on every probe', async () => {
    await ledgerReady(ledger);
    primaryParty = 'changed-operator-party';
    await ledgerReady(ledger);
    connected = false;
    await expect(ledgerReady(ledger)).rejects.toThrow('No connected synchronizer');
    userFailure = cantonError(403, 7, 'Permission denied');
    await expect(ledgerReady(ledger)).rejects.toBeInstanceOf(LedgerRejected);
    expect(participant.exchanges.filter(({ path }) => path === '/v2/users/operator-user')).toHaveLength(4);
    expect(participant.exchanges.filter(({ path }) => path === PACKAGE_PATH)).toHaveLength(2);
  });
});
