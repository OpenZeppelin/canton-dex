import { randomUUID } from 'node:crypto';
import { AuthTokenProvider, type AccessTokenProvider } from '@canton-network/core-wallet-auth';
import { EventFilterBySetup, type LedgerTypes, type Provider } from '@canton-network/core-ledger-client-types';
import {
  LedgerProvider,
  SDK,
  SynchronizerResolver,
  type LedgerCommonSchemas,
  type SDKInterface,
  type SDKOptions,
} from '@canton-network/wallet-sdk';
import { status } from '@grpc/grpc-js';
import { configureSync } from '@logtape/logtape';
import { DecoratorHandler, getGlobalDispatcher, setGlobalDispatcher, type Dispatcher } from 'undici';
import type { JsonObject } from './helpers.js';
import { parseCantonError, parseEpochNanos, requireObject, requireText, toDisclosedContract } from './helpers.js';

const HTTP_DEADLINE_MS = 60_000;
const ACTIVE_CONTRACTS_PAGE_SIZE = 1_000;

// The SDK uses Node fetch without a signal option. Abort at the HTTP transport
// so token discovery and ledger calls keep the same deadline, including response bodies.
const deadline: Dispatcher.DispatchInterceptor = (dispatch) => (options, handler) => {
  let timer: NodeJS.Timeout | undefined;
  const bounded: Dispatcher.DispatchHandler = new DecoratorHandler(handler);
  bounded.onResponseStarted = () => {
    handler.onResponseStarted?.();
  };
  bounded.onRequestStart = (controller, context: unknown) => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      controller.abort(new Error('Participant HTTP request timed out'));
    }, HTTP_DEADLINE_MS).unref();
    handler.onRequestStart?.(controller, context);
  };
  bounded.onResponseEnd = (controller, trailers) => {
    clearTimeout(timer);
    handler.onResponseEnd?.(controller, trailers);
  };
  bounded.onResponseError = (controller, error) => {
    clearTimeout(timer);
    handler.onResponseError?.(controller, error);
  };
  bounded.onRequestUpgrade = (controller, status, headers, socket) => {
    clearTimeout(timer);
    handler.onRequestUpgrade?.(controller, status, headers, socket);
  };
  return dispatch(options, bounded);
};
setGlobalDispatcher(getGlobalDispatcher().compose(deadline));

// UPGRADE(core-wallet-auth 2.4): it logs token responses at INFO. Keep this category disabled,
// including when application logging is enabled; request failures still propagate.
configureSync({
  sinks: {},
  loggers: [
    { category: ['core', 'wallet-auth'], lowestLevel: null },
    { category: ['logtape', 'meta'], lowestLevel: 'error' },
  ],
});

// UPGRADE(core-provider-ledger 1.18): its declaration re-export omits .js under NodeNext.
// Keep its public constructor contract typed until that declaration is fixed.
type SDKProvider = Extract<SDKOptions, { ledgerProvider: unknown }>['ledgerProvider'];
type LedgerProviderWithOperations = SDKProvider & {
  request<Op extends LedgerTypes>(args: {
    method: 'ledgerApi';
    params: Op['ledgerApi']['params'];
  }): Promise<Op['ledgerApi']['result']>;
};
const SDKLedgerProvider = LedgerProvider as new (options: {
  baseUrl: string;
  accessTokenProvider: AccessTokenProvider;
}) => LedgerProviderWithOperations;

type Operation = Provider.LedgerTypes;
type HttpMethod = Operation['ledgerApi']['params']['requestMethod'];
/** Operations of one HTTP method, keyed by their resource path. */
type Routes<M extends HttpMethod> = {
  [O in Operation as O['ledgerApi']['params']['requestMethod'] extends M
    ? O['ledgerApi']['params']['resource']
    : never]: O;
};
type RouteArgs<O extends Operation> = Omit<O['ledgerApi']['params'], 'requestMethod' | 'resource'>;

/** Binds an HTTP method to the provider. The caller supplies the resource and its arguments. */
function createRoute<T extends Record<string, Operation>>(
  provider: LedgerProviderWithOperations,
  requestMethod: HttpMethod,
) {
  return <R extends keyof T & string>(
    resource: R,
    ...[args]: object extends RouteArgs<T[R]> ? [args?: RouteArgs<T[R]>] : [args: RouteArgs<T[R]>]
  ) =>
    provider.request<T[R]>({
      method: 'ledgerApi',
      params: { ...args, requestMethod, resource } as T[R]['ledgerApi']['params'],
    });
}

/** Typed Ledger API calls for one provider. The resource path selects the request and response types. */
function createLedgerApi(
  provider: LedgerProviderWithOperations,
  loadSdk = () => SDK.create<LedgerTypes>({ ledgerProvider: provider }),
) {
  return {
    get: createRoute<Routes<'get'>>(provider, 'get'),
    post: createRoute<Routes<'post'>>(provider, 'post'),
    patch: createRoute<Routes<'patch'>>(provider, 'patch'),
    async loadLedgerEnd() {
      const offset = await (await loadSdk()).ledger.ledgerEnd();
      if (!Number.isSafeInteger(offset) || offset < 0)
        throw new Error('Participant ledger offset is not a safe nonnegative integer');
      return offset;
    },
    /** Lists the party's synchronizers with an optional identity provider filter. A missing list becomes empty. */
    async listConnectedSynchronizers(query: { party: string; identityProviderId?: string }) {
      const { connectedSynchronizers = [] } = await SynchronizerResolver.fetchConnectedSynchronizers(provider, query);
      return connectedSynchronizers;
    },
  };
}
export type LedgerApi = ReturnType<typeof createLedgerApi>;

/** True only when the synchronizer's recorded time proves that the signing deadline has passed. */
export async function hasRecordedAfter(api: LedgerApi, synchronizerId: string, deadline: string): Promise<boolean> {
  // UPGRADE(wallet-sdk 1.7): ledgerEnd() drops per-synchronizer record times.
  const { synchronizerTimes = [] } = await api.get('/v2/state/ledger-end', {
    query: { synchronizer_id: [synchronizerId] },
  });
  const [checkpoint, duplicate] = synchronizerTimes.filter((entry) => entry.synchronizerId === synchronizerId);
  if (!checkpoint?.recordTime || duplicate) return false;
  try {
    return parseEpochNanos(checkpoint.recordTime) > parseEpochNanos(deadline);
  } catch {
    return false;
  }
}

export type LedgerUserOptions =
  | { primaryParty?: string; rights?: LedgerCommonSchemas['Right'][]; preservePrimaryParty?: never }
  | { preservePrimaryParty: true; primaryParty?: never; rights?: never };

export class LedgerUserAlreadyHasParty extends Error {}

/**
 * Creates the user with the requested rights. If the user exists, grants those rights only after
 * checking its ID, identity provider, primary party and active status. An active user with an
 * unexpected existing primary party raises LedgerUserAlreadyHasParty when an unbound user is required.
 */
export async function ensureActiveLedgerUser(
  api: LedgerApi,
  userId: string,
  identityProviderId: string,
  { rights = [], primaryParty, preservePrimaryParty }: LedgerUserOptions = {},
): Promise<boolean> {
  if (preservePrimaryParty && rights.length) throw new Error('Preserving a primary party cannot grant user rights');
  let user: LedgerCommonSchemas['User'];
  let alreadyExisted = false;
  try {
    const identity = {
      id: userId,
      identityProviderId,
      ...(primaryParty ? { primaryParty } : {}),
    };
    ({ user } = await api.post('/v2/users', { body: { user: identity, rights } }));
  } catch (error) {
    const { code } = parseCantonError(error);
    if (code !== 'USER_ALREADY_EXISTS' && code !== status.ALREADY_EXISTS) throw error;
    ({ user } = await api.get('/v2/users/{user-id}', {
      path: { 'user-id': userId },
      query: { 'identity-provider-id': identityProviderId },
    }));
    alreadyExisted = true;
  }
  if (user.id !== userId || user.identityProviderId !== identityProviderId || user.isDeactivated === true) return false;
  if (!preservePrimaryParty && (user.primaryParty || undefined) !== primaryParty) {
    if (alreadyExisted && !primaryParty)
      throw new LedgerUserAlreadyHasParty('The Ledger API user already has a primary party');
    return false;
  }
  if (alreadyExisted && rights.length) {
    await api.post('/v2/users/{user-id}/rights', {
      path: { 'user-id': userId },
      body: { userId, identityProviderId, rights },
    });
  }
  return true;
}

export async function isPackageRegistered(api: LedgerApi, packageId: string): Promise<boolean> {
  const { packageStatus } = await api.get('/v2/packages/{package-id}/status', {
    path: { 'package-id': packageId },
  });
  return packageStatus === 'PACKAGE_STATUS_REGISTERED';
}

/** Reads the visible creation and archival of a contract, optionally with its disclosure. */
function loadContractEvents(api: LedgerApi, contractId: string, reader: string, includeCreatedEventBlob = false) {
  const value = includeCreatedEventBlob ? { includeCreatedEventBlob } : {};
  const filter = { identifierFilter: { WildcardFilter: { value } } };
  return api.post('/v2/events/events-by-contract-id', {
    body: {
      contractId,
      eventFormat: { filtersByParty: { [reader]: { cumulative: [filter] } } },
    },
  });
}

/** Looks up a live contract visible to the reader, optionally with its disclosure. */
export async function findActiveContractEvent(
  api: LedgerApi,
  contractId: string,
  reader: string,
  includeCreatedEventBlob = false,
) {
  const { created, archived } = await loadContractEvents(api, contractId, reader, includeCreatedEventBlob);
  const event = created?.createdEvent;
  return !archived && event?.contractId === contractId ? event : undefined;
}

/** Returns the archive offset when the participant supplies a matching archival event visible to the reader. */
export async function findArchivedContractOffset(api: LedgerApi, contractId: string, reader: string) {
  const { archived } = await loadContractEvents(api, contractId, reader);
  const event = archived?.archivedEvent;
  if (event?.contractId === contractId && Number.isSafeInteger(event.offset) && event.offset > 0) return event.offset;
}

/** Returns the package ID of an active contract the reader can see. */
export async function findActiveContractPackageId(api: LedgerApi, contractId: string, reader: string) {
  return (await findActiveContractEvent(api, contractId, reader))?.templateId.split(':')[0] || undefined;
}

export async function listServiceUserRights(ledger: Ledger) {
  const { rights = [] } = await (await ledger.loadSdk()).user.rights.list();
  return rights;
}

/** Whose contracts a ledger user may read: every party's, or those of the listed parties. */
export type ReadableParties = { scope: 'any' } | { scope: 'parties'; parties: readonly string[] };

export function getReadableParties(rights: readonly LedgerCommonSchemas['Right'][]): ReadableParties {
  if (rights.some(({ kind }) => kind && ('CanReadAsAnyParty' in kind || 'CanActAsAnyParty' in kind))) {
    return { scope: 'any' };
  }
  const readers = rights.flatMap(({ kind }) => {
    if (kind && 'CanReadAs' in kind) return [kind.CanReadAs.value.party];
    if (kind && 'CanActAs' in kind) return [kind.CanActAs.value.party];
    return [];
  });
  return { scope: 'parties', parties: [...new Set(readers)] };
}

/** Reads the named user's rights with the credentials on this connection. */
export async function listUserRights(api: LedgerApi, userId: string) {
  return (await api.get('/v2/users/{user-id}/rights', { path: { 'user-id': userId } })).rights ?? [];
}
export type Command = LedgerCommonSchemas['Command'];

export type Transaction = LedgerCommonSchemas['JsTransaction'];

/** Returns exercises of the named choice on the exact template, in transaction order. */
export function getChoiceExercises(tx: Transaction, templateId: string, choice: string) {
  return tx.events.flatMap((event) => {
    if (!('ExercisedEvent' in event)) return [];
    const exercise = event.ExercisedEvent;
    return exercise.templateId === templateId && exercise.choice === choice ? [exercise] : [];
  });
}

/** The OAuth client supplies the credentials. The service user ID goes on submitted commands. */
interface ServiceIdentity {
  readonly configUrl: URL;
  readonly clientId: string;
  readonly clientSecret: string;
  readonly userId: string;
}

/** `query` selects the template when reading. `id` pins the exact template for response checks and commands. */
export interface Template {
  readonly id: string;
  readonly query: string;
}

/** An active contract's payload and the creation event blob needed to disclose it in a command. */
export interface Contract {
  readonly contractId: string;
  readonly templateId: string;
  readonly value: JsonObject;
  readonly createdEventBlob: string;
  /** When the contract was created. A lock that expires after a duration counts from this instant. */
  readonly createdAt: string;
  /** The parties whose signatures the contract carries, as the template declares them. */
  readonly signatories: readonly string[];
}

/** A client-credentials token source for one OAuth client. The Wallet SDK caches and refreshes the token. */
export function createServiceTokens(identity: Omit<ServiceIdentity, 'userId'>): AuthTokenProvider {
  return new AuthTokenProvider({
    method: 'client_credentials',
    configUrl: identity.configUrl.href,
    credentials: { clientId: identity.clientId, clientSecret: identity.clientSecret, scope: 'openid' },
  });
}

async function requireAuthenticatedUser(api: LedgerApi, expectedId: string) {
  const { user } = await api.get('/v2/authenticated-user', { query: {} });
  if (user.id !== expectedId) throw new Error('The participant authenticated a different Ledger user');
  return user;
}

/**
 * Reads the party's active contracts of the supplied templates at this ledger offset, including
 * disclosure blobs. Requires read access to the party. Rejects unexpected template IDs, a changed
 * offset or a repeated page token.
 */
export async function listActiveContracts(
  api: LedgerApi,
  party: string,
  templates: readonly Template[],
  activeAtOffset: number,
): Promise<Contract[]> {
  const ids = new Set(templates.map((template) => template.id));
  const eventFormat = EventFilterBySetup({
    partyId: party,
    templateIds: templates.map((template) => template.query),
    verbose: true,
  });
  const events = await listActiveEvents(api, activeAtOffset, eventFormat);
  return events.map((event) => {
    if (!ids.has(event.templateId))
      throw new Error(`Ledger contract template ${event.templateId} does not match the configured package IDs`);
    return {
      ...toDisclosedContract(event),
      value: requireObject(event.createArgument),
      createdAt: requireText(event.createdAt),
      signatories: event.signatories,
    };
  });
}

/** Streams entries at a fixed offset. Throws if a page changes the snapshot or repeats a cursor. */
async function* listActiveContractEntries(
  api: LedgerApi,
  activeAtOffset: number,
  eventFormat: ReturnType<typeof EventFilterBySetup>,
  includeIncompleteReassignments = false,
) {
  if (!Number.isSafeInteger(activeAtOffset) || activeAtOffset < 0) throw new Error('Invalid active-contract offset');
  let pageToken = '';
  const seen = new Set<string>();
  // UPGRADE(wallet-sdk 1.7): its raw continuation filters on createArgument.owner; its paginated
  // reader has no cursor guard. Use the SDK provider to retain our snapshot checks.
  do {
    const page = await api.post('/v2/state/active-contracts-page', {
      body: {
        activeAtOffset,
        eventFormat,
        ...(includeIncompleteReassignments && { includeIncompleteReassignments }),
        ...(pageToken ? { pageToken } : {}),
        maxPageSize: ACTIVE_CONTRACTS_PAGE_SIZE,
      },
    });
    if (page.activeAtOffset !== activeAtOffset) throw new Error('Participant changed the active-contract snapshot');
    pageToken = page.nextPageToken ?? '';
    if (typeof pageToken !== 'string') throw new Error('Invalid active-contract cursor');
    if (pageToken && seen.has(pageToken)) throw new Error('Participant repeated the active-contract cursor');
    seen.add(pageToken);
    if (!Array.isArray(page.activeContracts)) throw new Error('Invalid active-contract page');
    yield* page.activeContracts;
  } while (pageToken);
}

/** Reads creation events for a template or interface filter at one ledger end, across all pages. */
export async function listActiveEvents(
  api: LedgerApi,
  activeAtOffset: number,
  eventFormat: ReturnType<typeof EventFilterBySetup>,
) {
  const events: LedgerCommonSchemas['CreatedEvent'][] = [];
  for await (const { contractEntry } of listActiveContractEntries(api, activeAtOffset, eventFormat)) {
    if (contractEntry && 'JsActiveContract' in contractEntry) events.push(contractEntry.JsActiveContract.createdEvent);
  }
  return events;
}

/**
 * Checks a stakeholder's snapshot for the contract, including incomplete reassignments.
 * Supply a template query known to cover the contract, or omit it to scan all templates visible to the reader.
 * Returns true only after checking every page.
 */
export async function isContractAbsentAtOffset(
  api: LedgerApi,
  reader: string,
  contractId: string,
  offset: number,
  templateQuery?: string,
): Promise<boolean> {
  const identifierFilter = templateQuery
    ? { TemplateFilter: { value: { templateId: templateQuery } } }
    : { WildcardFilter: { value: {} } };
  const eventFormat = { filtersByParty: { [reader]: { cumulative: [{ identifierFilter }] } } };
  for await (const { contractEntry } of listActiveContractEntries(api, offset, eventFormat, true)) {
    if (!contractEntry || Object.keys(contractEntry).length !== 1) return false;
    let event: LedgerCommonSchemas['CreatedEvent'];
    if ('JsActiveContract' in contractEntry) event = contractEntry.JsActiveContract.createdEvent;
    else if ('JsIncompleteAssigned' in contractEntry)
      event = contractEntry.JsIncompleteAssigned.assignedEvent.createdEvent;
    else if ('JsIncompleteUnassigned' in contractEntry) {
      const { createdEvent, unassignedEvent } = contractEntry.JsIncompleteUnassigned;
      if (unassignedEvent.contractId !== createdEvent.contractId) return false;
      event = createdEvent;
    } else return false;
    if (!event.templateId || typeof event.templateId !== 'string' || requireText(event.contractId) === contractId)
      return false;
  }
  return true;
}

/** One service identity's connection to the participant: typed Ledger API calls, the Wallet SDK and snapshot reads. */
export class Ledger {
  readonly provider: LedgerProviderWithOperations;
  readonly api: LedgerApi;
  private connecting: Promise<SDKInterface> | undefined;

  /** Creates the provider for the service credentials and participant URL. The Wallet SDK initializes on demand. */
  constructor(
    baseUrl: string,
    readonly identity: ServiceIdentity,
  ) {
    const tokens = createServiceTokens(identity);
    let verified: string | undefined;
    let authenticating: Promise<string> | undefined;
    const verifyToken = async () => {
      const token = await tokens.getAccessToken();
      if (token !== verified) {
        await requireAuthenticatedUser(createLedgerForCaller(baseUrl, token), identity.userId);
        verified = token;
      }
      return token;
    };
    const getAccessToken = () =>
      (authenticating ??= verifyToken().finally(() => {
        authenticating = undefined;
      }));
    this.provider = new SDKLedgerProvider({
      baseUrl,
      accessTokenProvider: {
        getAccessToken,
        getAuthContext: async () => ({ accessToken: await getAccessToken(), userId: identity.userId }),
      },
    });
    this.api = createLedgerApi(this.provider, () => this.loadSdk());
  }

  /** The Wallet SDK, initialized once. A failed initialization is retried on the next call. */
  loadSdk(): Promise<SDKInterface> {
    this.connecting ??= SDK.create<LedgerTypes>({ ledgerProvider: this.provider }).catch((error: unknown) => {
      this.connecting = undefined;
      throw error;
    });
    return this.connecting;
  }

  /** Reads the authenticated service user's primary party. Throws if the user has none. */
  async loadPrimaryParty(): Promise<string> {
    const user = await requireAuthenticatedUser(this.api, this.identity.userId);
    if (!user.primaryParty) throw new Error('The service user has no primary party');
    return user.primaryParty;
  }

  /** Reads the party's active contracts of the supplied templates at the current ledger end. */
  async listContracts(party: string, templates: readonly Template[]): Promise<Contract[]> {
    return listActiveContracts(this.api, party, templates, await this.loadLedgerEnd());
  }

  /** Reads the ledger end and checks that it is a nonnegative safe integer. */
  async loadLedgerEnd(): Promise<number> {
    return this.api.loadLedgerEnd();
  }

  /**
   * Submits with this service user's rights and returns the committed transaction.
   * Supply a stable command ID and deduplication offset for recovery. The SDK may
   * retry selected Canton errors with the same command; a transport failure can
   * still leave its outcome unknown.
   */
  async submit(
    actAs: readonly string[],
    readAs: readonly string[],
    commands: readonly Command[],
    options: {
      readonly commandId?: string;
      readonly deduplicationOffset?: number;
      readonly disclosedContracts?: readonly LedgerCommonSchemas['DisclosedContract'][];
    } = {},
  ): Promise<Transaction> {
    // UPGRADE(wallet-sdk 1.7): its internal.submit omits deduplicationPeriod and the transaction body.
    const { transaction } = await this.api.post('/v2/commands/submit-and-wait-for-transaction', {
      body: {
        commands: {
          userId: this.identity.userId,
          commandId: options.commandId ?? randomUUID(),
          actAs: [...actAs],
          readAs: [...readAs],
          commands: [...commands],
          disclosedContracts: [...(options.disclosedContracts ?? [])],
          ...(options.deduplicationOffset === undefined
            ? {}
            : {
                deduplicationPeriod: { DeduplicationOffset: { value: options.deduplicationOffset } },
              }),
        },
      },
    });
    return transaction;
  }
}

/** Creates a Ledger API client that authenticates with the caller's bearer token. */
export function createLedgerForCaller(baseUrl: string, accessToken: string): LedgerApi {
  return createLedgerApi(
    new SDKLedgerProvider({ baseUrl, accessTokenProvider: AuthTokenProvider.fromToken(accessToken) }),
  );
}

/** Creates a Wallet SDK that authenticates with the caller's bearer token and can read token-standard contracts. */
export async function createSdkForCaller(baseUrl: string, accessToken: string) {
  const sdk = await SDK.create<LedgerTypes>({
    ledgerProvider: new SDKLedgerProvider({ baseUrl, accessTokenProvider: AuthTokenProvider.fromToken(accessToken) }),
  });
  return sdk.extend({ token: { auth: { method: 'static', token: accessToken }, registries: [] } });
}
export type CallerSdk = Awaited<ReturnType<typeof createSdkForCaller>>;

/** An exercise command pinned to the template's exact package ID. */
export function createExerciseCommand(
  template: Template,
  contractId: string,
  choice: string,
  choiceArgument: JsonObject,
): Command {
  return { ExerciseCommand: { templateId: template.id, contractId, choice, choiceArgument } };
}
