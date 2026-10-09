import { isDeepStrictEqual } from 'node:util';
import type { components } from './generated/ledger-api.js';
import { array, optionalString, record, repeated, string, strings, type JsonRecord } from './decode.js';
import { alreadyExists } from './http.js';
import type { Ledger } from './ledger.js';

type Schemas = components['schemas'];
export type Right = Schemas['Right'];

const QUICK_TIMEOUT_MS = 10_000;
const USER_TIMEOUT_MS = 30_000;
const PARTY_TIMEOUT_MS = 60_000;
const DAR_TIMEOUT_MS = 120_000;
const PARTY_PAGE_SIZE = 100;
const API_AUDIENCE = 'backend';
const IDENTITY_PROVIDER_ADMIN: Right = { kind: { IdentityProviderAdmin: { value: {} } } };

/** A DAR validated by the bootstrap artifact reader, with every package it contains. */
export interface DarUpload {
  readonly file: string;
  readonly bytes: Uint8Array;
  readonly packageIds: readonly string[];
}

/** Development bootstrap administration using the participant administrator. */
export class CantonAdmin {
  constructor(private readonly admin: Ledger) {}

  /** Returns true on creation and false when the resource already exists. */
  private async created(path: string, body: unknown, timeoutMs = QUICK_TIMEOUT_MS): Promise<boolean> {
    try {
      await this.admin.call('POST', path, timeoutMs, { body });
      return true;
    } catch (error) {
      if (!alreadyExists(error)) throw error;
      return false;
    }
  }

  async participantId(): Promise<string> {
    const response = record(
      await this.admin.call('GET', '/v2/parties/participant-id', QUICK_TIMEOUT_MS),
      'participant',
    );
    return string(response.participantId, 'participantId');
  }

  /**
   * Creates the identity provider and a browser operator with only IdentityProviderAdmin rights.
   * The operator can manage users within that provider.
   * Existing provider settings and operator rights must match; bootstrap leaves them unchanged.
   */
  async ensureBrowserOperator(
    id: string,
    issuer: string,
    jwksUrl: string,
    operatorSubject: string,
    operatorToken: string,
  ): Promise<void> {
    const desired = { identityProviderId: id, isDeactivated: false, issuer, jwksUrl, audience: API_AUDIENCE };
    const request: Schemas['CreateIdentityProviderConfigRequest'] = { identityProviderConfig: desired };
    if (!(await this.created('/v2/idps', request))) {
      const actual = record(
        record(await this.admin.call('GET', `/v2/idps/${encodeURIComponent(id)}`, QUICK_TIMEOUT_MS), 'idp')
          .identityProviderConfig,
        'identityProviderConfig',
      );
      const same =
        actual.identityProviderId === id &&
        (actual.isDeactivated ?? false) === false &&
        actual.issuer === issuer &&
        actual.jwksUrl === jwksUrl &&
        actual.audience === API_AUDIENCE;
      if (!same) throw new Error('Existing DEX identity provider differs from configuration');
    }
    const user: Schemas['CreateUserRequest'] = {
      user: { id: operatorSubject, identityProviderId: id },
      rights: [IDENTITY_PROVIDER_ADMIN],
    };
    await this.created('/v2/users', user);
    // The rights endpoint has no identity-provider selector, so the operator reads its own
    // rights using its token.
    const path = `/v2/users/${encodeURIComponent(operatorSubject)}/rights`;
    const response = record(await this.admin.forCaller(operatorToken).call('GET', path, QUICK_TIMEOUT_MS), 'rights');
    if (!isDeepStrictEqual(repeated(response.rights, 'rights', record), [IDENTITY_PROVIDER_ADMIN])) {
      throw new Error('Unexpected browser operator rights; inspect before changing them');
    }
  }

  /** Returns a local party matching the hint, or allocates one. Parties hosted elsewhere are excluded. */
  async ensureParty(hint: string): Promise<string> {
    const prefix = `${hint}::`;
    let pageToken = '';
    do {
      const response = record(
        await this.admin.call('GET', '/v2/parties', PARTY_TIMEOUT_MS, {
          query: { 'filter-party': prefix, pageSize: PARTY_PAGE_SIZE, pageToken: pageToken || undefined },
        }),
        'known parties',
      );
      const local = array(response.partyDetails, 'partyDetails', record).find(
        (party) => party.isLocal === true && typeof party.party === 'string' && party.party.startsWith(prefix),
      );
      if (local) return string(local.party, 'party');
      pageToken = optionalString(response.nextPageToken, 'nextPageToken') ?? '';
    } while (pageToken !== '');
    const allocated = record(
      await this.admin.call('POST', '/v2/parties', PARTY_TIMEOUT_MS, { body: { partyIdHint: hint } }),
      'allocated party',
    );
    return string(record(allocated.partyDetails, 'partyDetails').party, 'party');
  }

  /** Reconciles fixture rights without replacing an already configured primary party. */
  async ensureUser(userId: string, initialParty: string, readers: readonly string[]): Promise<string> {
    const rights = (party: string): Right[] => [
      { kind: { CanActAs: { value: { party } } } },
      ...readers.map((reader): Right => ({ kind: { CanReadAs: { value: { party: reader } } } })),
    ];
    let party = initialParty;
    const create: Schemas['CreateUserRequest'] = { user: { id: userId, primaryParty: party }, rights: rights(party) };
    if (!(await this.created('/v2/users', create, USER_TIMEOUT_MS))) {
      const path = `/v2/users/${encodeURIComponent(userId)}`;
      const existing = record(await this.admin.call('GET', path, USER_TIMEOUT_MS), 'user');
      const primaryParty = optionalString(record(existing.user, 'user').primaryParty, 'primaryParty');
      party = primaryParty || initialParty;
      if (!primaryParty) {
        await this.admin.call('PATCH', path, USER_TIMEOUT_MS, {
          body: { user: { id: userId, primaryParty: party }, updateMask: { paths: ['primary_party'] } },
        });
      }
      const desired = rights(party);
      const obsolete = (await this.rights(userId)).filter(
        (right) => !desired.some((expected) => isDeepStrictEqual(right, expected)),
      );
      if (obsolete.length > 0) {
        await this.admin.call('PATCH', `${path}/rights`, USER_TIMEOUT_MS, { body: { userId, rights: obsolete } });
      }
      await this.admin.call('POST', `${path}/rights`, USER_TIMEOUT_MS, { body: { userId, rights: desired } });
    }
    return party;
  }

  private async uploadedPackages(): Promise<Set<string>> {
    const response = record(await this.admin.call('GET', '/v2/packages', QUICK_TIMEOUT_MS), 'packages');
    return new Set(strings(response.packageIds, 'packageIds'));
  }

  /**
   * Finds packages with unbounded vetting on this participant and synchronizer, matching DAR uploads.
   */
  private async unboundedVetting(
    packageIds: readonly string[],
    participant: string,
    synchronizer: string,
  ): Promise<Set<string>> {
    const packages = new Set<string>();
    const pages = new Set<string>();
    let pageToken = '';
    do {
      if (pages.has(pageToken)) throw new Error('Participant repeated a package-vetting page token');
      pages.add(pageToken);
      const request: Schemas['ListVettedPackagesRequest'] = {
        packageMetadataFilter: { packageIds: [...packageIds] },
        topologyStateFilter: { participantIds: [participant], synchronizerIds: [synchronizer] },
        pageToken,
      };
      const response = record(
        await this.admin.call('POST', '/v2/package-vetting/list', QUICK_TIMEOUT_MS, { body: request }),
        'vetted packages',
      );
      for (const entry of repeated(response.vettedPackages, 'vettedPackages', record)) {
        if (entry.participantId !== participant || entry.synchronizerId !== synchronizer) continue;
        for (const pkg of repeated(entry.packages, 'packages', record)) {
          const from = optionalString(pkg.validFromInclusive, 'validFromInclusive');
          const until = optionalString(pkg.validUntilExclusive, 'validUntilExclusive');
          if ((from === undefined || from === '') && (until === undefined || until === '')) {
            packages.add(string(pkg.packageId, 'packageId'));
          }
        }
      }
      pageToken = optionalString(response.nextPageToken, 'nextPageToken') ?? '';
    } while (pageToken !== '');
    return packages;
  }

  /** Uploads DARs missing packages or unbounded vetting, then verifies both on the participant. */
  async ensureDars(dars: readonly DarUpload[]): Promise<number> {
    if (dars.length === 0) return 0;
    const ids = [...new Set(dars.flatMap((dar) => [...dar.packageIds]))];
    const [participant, synchronizer, uploaded] = await Promise.all([
      this.participantId(),
      this.admin.singleSynchronizer(),
      this.uploadedPackages(),
    ]);
    const candidates = dars.filter((dar) => dar.packageIds.every((id) => uploaded.has(id)));
    const candidateIds = [...new Set(candidates.flatMap((dar) => [...dar.packageIds]))];
    const vetted =
      candidates.length === 0
        ? new Set<string>()
        : await this.unboundedVetting(candidateIds, participant, synchronizer);
    let uploads = 0;
    for (const dar of dars) {
      if (dar.packageIds.every((id) => uploaded.has(id) && vetted.has(id))) continue;
      await this.admin.call('POST', '/v2/dars', DAR_TIMEOUT_MS, {
        query: { vetAllPackages: true, synchronizerId: synchronizer },
        body: dar.bytes,
      });
      uploads++;
    }
    if (uploads > 0) {
      const [registered, authorized] = await Promise.all([
        this.uploadedPackages(),
        this.unboundedVetting(ids, participant, synchronizer),
      ]);
      if (!ids.every((id) => registered.has(id) && authorized.has(id))) {
        throw new Error(
          'DAR upload did not register and indefinitely vet every package on the development synchronizer',
        );
      }
    }
    return uploads;
  }

  async rights(userId: string): Promise<JsonRecord[]> {
    const response = record(
      await this.admin.call('GET', `/v2/users/${encodeURIComponent(userId)}/rights`, QUICK_TIMEOUT_MS),
      'rights',
    );
    return repeated(response.rights, 'rights', record);
  }
}
