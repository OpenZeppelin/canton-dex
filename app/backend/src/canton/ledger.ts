import { randomUUID } from 'node:crypto';
import { AuthTokenProvider } from '@canton-network/core-wallet-auth';
import type { LedgerTypes, V3_6Provider } from '@canton-network/core-ledger-client-types';
import {
  LedgerProvider,
  SDK,
  SynchronizerResolver,
  type LedgerCommonSchemas,
  type SDKInterface,
  type SDKOptions,
} from '@canton-network/wallet-sdk';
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
  accessTokenProvider: AuthTokenProvider;
}) => LedgerProviderWithOperations;

type Operation = V3_6Provider.LedgerTypes;
type HttpMethod = Operation['ledgerApi']['params']['requestMethod'];
/** Operations of one HTTP method, keyed by their resource path. */
type Routes<M extends HttpMethod> = {
  [O in Operation as O['ledgerApi']['params']['requestMethod'] extends M
    ? O['ledgerApi']['params']['resource']
    : never]: O;
};
type RouteArgs<O extends Operation> = Omit<O['ledgerApi']['params'], 'requestMethod' | 'resource'>;

/** Binds an HTTP method to the provider. The caller supplies the resource and its arguments. */
function route<T extends Record<string, Operation>>(provider: LedgerProviderWithOperations, requestMethod: HttpMethod) {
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
function ledgerApi(provider: LedgerProviderWithOperations) {
  return {
    get: route<Routes<'get'>>(provider, 'get'),
    post: route<Routes<'post'>>(provider, 'post'),
    patch: route<Routes<'patch'>>(provider, 'patch'),
    /** Lists the party's synchronizers with an optional identity provider filter. A missing list becomes empty. */
    async connectedSynchronizers(query: { party: string; identityProviderId?: string }) {
      const { connectedSynchronizers = [] } = await SynchronizerResolver.fetchConnectedSynchronizers(provider, query);
      return connectedSynchronizers;
    },
  };
}
export type LedgerApi = ReturnType<typeof ledgerApi>;

/**
 * Creates the user with the requested rights. If the user exists, grants those rights only after
 * checking its ID, identity provider, primary party and active status. Returns false on a mismatch.
 */
export async function ensureActiveLedgerUser(
  api: LedgerApi,
  userId: string,
  identityProviderId: string,
  rights: LedgerCommonSchemas['Right'][],
  primaryParty?: string,
): Promise<boolean> {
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
    if (code !== 'USER_ALREADY_EXISTS' && code !== 6) throw error;
    ({ user } = await api.get('/v2/users/{user-id}', {
      path: { 'user-id': userId },
      query: { 'identity-provider-id': identityProviderId },
    }));
    alreadyExisted = true;
  }
  if (
    user.id !== userId ||
    user.identityProviderId !== identityProviderId ||
    user.isDeactivated === true ||
    (user.primaryParty || undefined) !== primaryParty
  ) {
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

/** Reads the named user's rights with the credentials on this connection. */
export async function userRights(api: LedgerApi, userId: string) {
  return (await api.get('/v2/users/{user-id}/rights', { path: { 'user-id': userId } })).rights ?? [];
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
}

/** A client-credentials token source for one OAuth client. The Wallet SDK caches and refreshes the token. */
export function serviceTokens(identity: Omit<ServiceIdentity, 'userId'>): AuthTokenProvider {
  return new AuthTokenProvider({
    method: 'client_credentials',
    configUrl: identity.configUrl.href,
    credentials: { clientId: identity.clientId, clientSecret: identity.clientSecret, scope: 'openid' },
  });
}

/**
 * Reads the party's active contracts of the supplied templates at this ledger offset, including
 * disclosure blobs. Requires read access to the party. Rejects unexpected template IDs, a changed
 * offset or a repeated page token.
 */
export async function activeContracts(
  api: LedgerApi,
  party: string,
  templates: readonly Template[],
  activeAtOffset: number,
): Promise<Contract[]> {
  const ids = new Set(templates.map((template) => template.id));
  const cumulative = templates.map((template) => ({
    identifierFilter: { TemplateFilter: { value: { templateId: template.query, includeCreatedEventBlob: true } } },
  }));
  const contracts: Contract[] = [];
  let pageToken = '';
  const seen = new Set<string>();
  // SDK 1.7's raw continuation filters on createArgument.owner; its paginated
  // reader has no cursor guard. Use the SDK provider to retain our snapshot checks.
  do {
    const page = await api.post('/v2/state/active-contracts-page', {
      body: {
        activeAtOffset,
        eventFormat: { filtersByParty: { [party]: { cumulative } }, verbose: true },
        ...(pageToken ? { pageToken } : {}),
        maxPageSize: 1_000,
      },
    });
    if (page.activeAtOffset !== activeAtOffset) throw new Error('Participant changed the active-contract snapshot');
    for (const { contractEntry } of page.activeContracts) {
      if (!contractEntry || !('JsActiveContract' in contractEntry)) continue;
      const { contractId, templateId, createArgument, createdEventBlob } = contractEntry.JsActiveContract.createdEvent;
      if (!ids.has(templateId)) {
        throw new Error(`Ledger contract template ${templateId} does not match the configured package IDs`);
      }
      contracts.push({
        contractId,
        templateId,
        value: requireObject(createArgument),
        createdEventBlob: requireText(createdEventBlob),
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
    this.provider = new SDKLedgerProvider({ baseUrl, accessTokenProvider: serviceTokens(identity) });
    this.api = ledgerApi(this.provider);
  }

  /** The Wallet SDK, initialized once. A failed initialization is retried on the next call. */
  sdk(): Promise<SDKInterface> {
    this.connecting ??= SDK.create<LedgerTypes>({ ledgerProvider: this.provider }).catch((error: unknown) => {
      this.connecting = undefined;
      throw error;
    });
    return this.connecting;
  }

  /** Reads the authenticated service user's primary party. Throws if the user has none. */
  async primaryParty(): Promise<string> {
    const { user } = await this.api.get('/v2/authenticated-user', { query: {} });
    if (!user.primaryParty) throw new Error('The service user has no primary party');
    return user.primaryParty;
  }

  /** Reads the party's active contracts of the supplied templates at the current ledger end. */
  async contracts(party: string, templates: readonly Template[]): Promise<Contract[]> {
    return activeContracts(this.api, party, templates, await this.ledgerEnd());
  }

  /** Reads the ledger end and checks that it is a nonnegative safe integer. */
  async ledgerEnd(): Promise<number> {
    const end = await (await this.sdk()).ledger.ledgerEnd();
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
export function ledgerForCaller(baseUrl: string, accessToken: string): LedgerApi {
  return ledgerApi(new SDKLedgerProvider({ baseUrl, accessTokenProvider: AuthTokenProvider.fromToken(accessToken) }));
}

/** Creates a Wallet SDK that authenticates with the caller's bearer token and can read token-standard contracts. */
export async function sdkForCaller(baseUrl: string, accessToken: string) {
  const sdk = await SDK.create<LedgerTypes>({
    ledgerProvider: new SDKLedgerProvider({ baseUrl, accessTokenProvider: AuthTokenProvider.fromToken(accessToken) }),
  });
  return sdk.extend({ token: { auth: { method: 'static', token: accessToken }, registries: [] } });
}
export type CallerSdk = Awaited<ReturnType<typeof sdkForCaller>>;

/** An exercise command pinned to the template's exact package ID. */
export function exercise(template: Template, contractId: string, choice: string, choiceArgument: JsonObject): Command {
  return { ExerciseCommand: { templateId: template.id, contractId, choice, choiceArgument } };
}
