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
    }, 60_000).unref();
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

// wallet-auth 2.4 logs token responses at INFO. Keep this category disabled,
// including when application logging is enabled; request failures still propagate.
configureSync({
  sinks: {},
  loggers: [
    { category: ['core', 'wallet-auth'], lowestLevel: null },
    { category: ['logtape', 'meta'], lowestLevel: 'error' },
  ],
});

// core-provider-ledger 1.18's declaration re-export omits .js under NodeNext.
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
function createLedgerApi(provider: LedgerProviderWithOperations) {
  return {
    get: createRoute<Routes<'get'>>(provider, 'get'),
    post: createRoute<Routes<'post'>>(provider, 'post'),
    patch: createRoute<Routes<'patch'>>(provider, 'patch'),
    /** Lists the party's synchronizers with an optional identity provider filter. A missing list becomes empty. */
    async listConnectedSynchronizers(query: { party: string; identityProviderId?: string }) {
      const { connectedSynchronizers = [] } = await SynchronizerResolver.fetchConnectedSynchronizers(provider, query);
      return connectedSynchronizers;
    },
  };
}
export type LedgerApi = ReturnType<typeof createLedgerApi>;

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
    const { code }: { code?: unknown } = typeof error === 'object' && error !== null ? error : {};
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

/** Returns the package ID of an active contract the reader can see. */
export async function findActiveContractPackageId(
  api: LedgerApi,
  contractId: string,
  reader: string,
): Promise<string | undefined> {
  const { created, archived } = await api.post('/v2/events/events-by-contract-id', {
    body: {
      contractId,
      eventFormat: {
        filtersByParty: { [reader]: { cumulative: [{ identifierFilter: { WildcardFilter: { value: {} } } }] } },
      },
    },
  });
  const event = created?.createdEvent;
  if (archived || event?.contractId !== contractId) return undefined;
  return event.templateId.split(':')[0] || undefined;
}

export async function listServiceUserRights(ledger: Ledger) {
  const { rights = [] } = await (await ledger.loadSdk()).user.rights.list();
  return rights;
}

export function getReadableParties(rights: readonly LedgerCommonSchemas['Right'][]): string[] | 'any' {
  if (rights.some(({ kind }) => kind && ('CanReadAsAnyParty' in kind || 'CanActAsAnyParty' in kind))) return 'any';
  const readers = rights.flatMap(({ kind }) => {
    if (kind && 'CanReadAs' in kind) return [kind.CanReadAs.value.party];
    if (kind && 'CanActAs' in kind) return [kind.CanActAs.value.party];
    return [];
  });
  return [...new Set(readers)];
}

/** Reads the named user's rights with the credentials on this connection. */
export async function listUserRights(api: LedgerApi, userId: string) {
  return (await api.get('/v2/users/{user-id}/rights', { path: { 'user-id': userId } })).rights ?? [];
}

/** Parses an RFC 3339 UTC timestamp with up to nine fraction digits. */
export function parseEpochNanos(timestamp: string): bigint {
  const [, seconds, fraction = ''] = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d{1,9}))?Z$/.exec(timestamp) ?? [];
  if (!seconds) throw new Error('Invalid ledger timestamp');
  const date = new Date(seconds + 'Z');
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 19) !== seconds) {
    throw new Error('Invalid ledger timestamp');
  }
  return BigInt(date.getTime()) * 1_000_000n + BigInt(fraction.padEnd(9, '0'));
}

type JsonObject = Record<string, unknown>;
export type Command = LedgerCommonSchemas['Command'];

export type Transaction = LedgerCommonSchemas['JsTransaction'];

/** Narrows an untyped contract payload field to an object; arrays and scalars are rejected. */
export function requireObject(value: unknown): JsonObject {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw new Error('Expected an object in the contract payload');
  return value as JsonObject;
}

/** Narrows an untyped contract payload field to a list. */
export function requireList(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new Error('Expected a list in the contract payload');
  return value;
}

/** Narrows an untyped contract payload field to a nonempty string. */
export function requireText(value: unknown): string {
  if (typeof value !== 'string' || !value) throw new Error('Expected a nonempty string in the contract payload');
  return value;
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
  const contracts: Contract[] = [];
  let pageToken = '';
  const seen = new Set<string>();
  // SDK 1.7's raw continuation filters on createArgument.owner; its paginated
  // reader has no cursor guard. Use the SDK provider to retain our snapshot checks.
  do {
    const page = await api.post('/v2/state/active-contracts-page', {
      body: {
        activeAtOffset,
        eventFormat,
        ...(pageToken ? { pageToken } : {}),
        maxPageSize: 1_000,
      },
    });
    if (page.activeAtOffset !== activeAtOffset) throw new Error('Participant changed the active-contract snapshot');
    for (const { contractEntry } of page.activeContracts) {
      if (!contractEntry || !('JsActiveContract' in contractEntry)) continue;
      const { contractId, templateId, createArgument, createdEventBlob, createdAt } =
        contractEntry.JsActiveContract.createdEvent;
      if (!ids.has(templateId)) {
        throw new Error(`Ledger contract template ${templateId} does not match the configured package IDs`);
      }
      contracts.push({
        contractId,
        templateId,
        value: requireObject(createArgument),
        createdEventBlob: requireText(createdEventBlob),
        createdAt: requireText(createdAt),
      });
    }
    pageToken = page.nextPageToken ?? '';
    if (pageToken && seen.has(pageToken)) throw new Error('Participant repeated the active-contract cursor');
    seen.add(pageToken);
  } while (pageToken);
  return contracts;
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
    this.api = createLedgerApi(this.provider);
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
    const end = await (await this.loadSdk()).ledger.ledgerEnd();
    if (!Number.isSafeInteger(end) || end < 0) {
      throw new Error('Participant ledger offset is not a safe nonnegative integer');
    }
    return end;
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
    // SDK 1.7's internal.submit omits deduplicationPeriod and the transaction body.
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
