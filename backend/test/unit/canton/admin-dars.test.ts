import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CantonAdmin, type DarUpload } from '../../../src/canton/admin.js';
import { ServiceCredentials } from '../../../src/canton/credentials.js';
import { LedgerHttp } from '../../../src/canton/http.js';
import { Ledger } from '../../../src/canton/ledger.js';
import { at } from '../../support/json.js';
import { cantonError, fakeParticipant, TOKEN_ROUTE, type FakeParticipant } from '../support/participant.js';

const PARTICIPANT = 'venue::participant';
const SYNCHRONIZER = 'local::synchronizer';
const DEPENDENCY = 'c'.repeat(64);
const DEX: DarUpload = { file: 'dex.dar', bytes: new Uint8Array([1]), packageIds: ['a'.repeat(64), DEPENDENCY] };
const FAUCET: DarUpload = { file: 'faucet.dar', bytes: new Uint8Array([2]), packageIds: ['b'.repeat(64), DEPENDENCY] };
const DARS = [DEX, FAUCET];
const IDS = [...new Set(DARS.flatMap((dar) => [...dar.packageIds]))];

function vetted(packageIds: readonly string[] = IDS, bounds: Readonly<Record<string, unknown>> = {}) {
  return {
    participantId: PARTICIPANT,
    synchronizerId: SYNCHRONIZER,
    topologySerial: 1,
    packages: packageIds.map((packageId) => ({ packageId, ...bounds })),
  };
}

describe('bootstrap DAR reuse', () => {
  let participant: FakeParticipant | undefined;
  let admin: CantonAdmin;
  let ledger: Ledger;
  let registered: Set<string>;
  let vettedPackages: Record<string, unknown>[];
  let uploadEffects: boolean;
  let uploadFailure: boolean;
  let nextPageToken: string;
  let uploadedDars: DarUpload[];
  let pendingUploads: DarUpload[];
  let repeatedPage: boolean;

  beforeEach(async () => {
    registered = new Set(IDS);
    vettedPackages = [vetted()];
    uploadEffects = true;
    uploadFailure = false;
    nextPageToken = '';
    uploadedDars = [];
    pendingUploads = [...DARS];
    repeatedPage = false;
    participant = await fakeParticipant({
      ...TOKEN_ROUTE,
      'GET /v2/parties/participant-id': () => ({ body: { participantId: PARTICIPANT } }),
      'GET /v2/state/connected-synchronizers': () => ({
        body: { connectedSynchronizers: [{ synchronizerId: SYNCHRONIZER }] },
      }),
      'GET /v2/packages': () => ({ body: { packageIds: [...registered] } }),
      'POST /v2/package-vetting/list': (exchange) => {
        expect(at(exchange.body, 'topologyStateFilter', 'participantIds')).toEqual([PARTICIPANT]);
        expect(at(exchange.body, 'topologyStateFilter', 'synchronizerIds')).toEqual([SYNCHRONIZER]);
        const token = at(exchange.body, 'pageToken');
        return {
          body: {
            vettedPackages: nextPageToken !== '' && token === '' ? [] : vettedPackages,
            nextPageToken: token === '' || repeatedPage ? nextPageToken : '',
          },
        };
      },
      'POST /v2/dars': (exchange) => {
        expect(exchange.query.get('vetAllPackages')).toBe('true');
        expect(exchange.query.get('synchronizerId')).toBe(SYNCHRONIZER);
        if (uploadFailure) return cantonError(503, 14, 'upload unavailable');
        const dar = pendingUploads.shift();
        if (!dar) throw new Error('Unexpected extra DAR upload');
        uploadedDars.push(dar);
        if (uploadEffects) {
          for (const id of dar.packageIds) registered.add(id);
          vettedPackages = [vetted([...registered])];
        }
        return { body: {} };
      },
    });
    const credentials = new ServiceCredentials(new URL('/token', participant.url), {
      userId: 'admin',
      clientId: 'admin',
      clientSecret: 'secret',
    });
    ledger = Ledger.service(new LedgerHttp(participant.url), credentials);
    admin = new CantonAdmin(ledger);
  });

  afterEach(async () => {
    await participant?.close();
    participant = undefined;
    vi.restoreAllMocks();
  });

  const uploads = () => (participant?.exchanges ?? []).filter((exchange) => exchange.path === '/v2/dars');
  const vettingPages = () =>
    (participant?.exchanges ?? []).filter((exchange) => exchange.path === '/v2/package-vetting/list');

  it('reuses only the full package inventory and exact unbounded participant/synchronizer vetting', async () => {
    expect(await admin.ensureDars(DARS)).toBe(0);
    expect(uploads()).toEqual([]);
    expect(vettingPages()).toHaveLength(1);
    expect(at(vettingPages()[0]?.body, 'packageMetadataFilter', 'packageIds')).toEqual(IDS);
  });

  it('follows package-vetting pagination before deciding to reuse a DAR', async () => {
    nextPageToken = 'second';
    expect(await admin.ensureDars(DARS)).toBe(0);
    expect(vettingPages().map((exchange) => at(exchange.body, 'pageToken'))).toEqual(['', 'second']);
    expect(uploads()).toEqual([]);
  });

  it('fails repeated page tokens rather than assuming an incomplete listing is authoritative', async () => {
    nextPageToken = 'repeated';
    repeatedPage = true;
    await expect(admin.ensureDars(DARS)).rejects.toThrow('repeated a package-vetting page token');
    expect(uploads()).toEqual([]);
  });

  it('uploads missing DARs serially and verifies all packages after the last upload', async () => {
    registered.clear();
    vettedPackages = [];
    expect(await admin.ensureDars(DARS)).toBe(2);
    expect(uploadedDars.map((dar) => dar.file)).toEqual([DEX.file, FAUCET.file]);
    expect(registered).toEqual(new Set(IDS));
    // A new participant needs no preliminary vetting lookup: no complete DAR is uploaded yet.
    expect(vettingPages()).toHaveLength(1);
  });

  it('does not treat uploaded main packages as proof that every dependency exists', async () => {
    registered.delete(DEPENDENCY);
    expect(await admin.ensureDars(DARS)).toBe(2);
    expect(uploads()).toHaveLength(2);
  });

  it('does not treat vetted main packages as proof that every dependency is vetted', async () => {
    vettedPackages = [vetted(IDS.filter((id) => id !== DEPENDENCY))];
    expect(await admin.ensureDars(DARS)).toBe(2);
  });

  it('uploads only the missing DAR and sends its checked bytes', async () => {
    registered = new Set(DEX.packageIds);
    vettedPackages = [vetted(DEX.packageIds)];
    pendingUploads = [FAUCET];
    const calls = vi.spyOn(ledger, 'call');
    expect(await admin.ensureDars(DARS)).toBe(1);
    expect(uploadedDars.map((dar) => dar.file)).toEqual([FAUCET.file]);
    expect(calls.mock.calls.filter((call) => call[1] === '/v2/dars').map((call) => call[3]?.body)).toEqual([
      FAUCET.bytes,
    ]);
  });

  it.each([
    { validFromInclusive: '2000-01-01T00:00:00Z' },
    { validFromInclusive: '2999-01-01T00:00:00Z' },
    { validUntilExclusive: '2999-01-01T00:00:00Z' },
    { validUntilExclusive: '2000-01-01T00:00:00Z' },
  ])('restores upload-equivalent unbounded vetting for bounds %j', async (bounds) => {
    vettedPackages = [vetted(IDS, bounds)];
    expect(await admin.ensureDars(DARS)).toBe(2);
    expect(uploads()).toHaveLength(2);
  });

  it.each([{ participantId: 'other::participant' }, { synchronizerId: 'other::synchronizer' }])(
    'does not reuse another topology state %j',
    async (overrides) => {
      vettedPackages = [{ ...vetted(), ...overrides }];
      expect(await admin.ensureDars(DARS)).toBe(2);
    },
  );

  it('fails a successful HTTP upload whose authoritative poststate is still incomplete', async () => {
    registered.clear();
    vettedPackages = [];
    uploadEffects = false;
    await expect(admin.ensureDars(DARS)).rejects.toThrow('did not register and indefinitely vet every package');
    expect(uploads()).toHaveLength(2);
  });

  it('also verifies vetting after upload even when every package was already registered', async () => {
    vettedPackages = [];
    uploadEffects = false;
    await expect(admin.ensureDars(DARS)).rejects.toThrow('did not register and indefinitely vet every package');
    expect(uploads()).toHaveLength(2);
  });

  it('never retries an upload with an uncertain remote outcome', async () => {
    registered.clear();
    uploadFailure = true;
    await expect(admin.ensureDars(DARS)).rejects.toThrow('temporarily unavailable');
    expect(uploads()).toHaveLength(1);
    expect(vettingPages()).toEqual([]);
  });

  it('accepts protobuf empty unbounded timestamps', async () => {
    vettedPackages = [vetted(IDS, { validFromInclusive: '', validUntilExclusive: '' })];
    expect(await admin.ensureDars(DARS)).toBe(0);
  });
});
