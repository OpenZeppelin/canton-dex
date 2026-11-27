import { randomUUID } from 'node:crypto';
import { AuthTokenProvider } from '@canton-network/core-wallet-auth';
import type { LedgerTypes, V3_6Provider } from '@canton-network/core-ledger-client-types';
import {
  LedgerProvider,
  SDK,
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
  };
}
export type LedgerApi = ReturnType<typeof ledgerApi>;

export async function userRights(api: LedgerApi, userId: string) {
  return (await api.get('/v2/users/{user-id}/rights', { path: { 'user-id': userId } })).rights ?? [];
}

type JsonObject = Record<string, unknown>;
type Command = LedgerCommonSchemas['Command'];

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

interface ServiceIdentity {
  readonly configUrl: URL;
  readonly clientId: string;
  readonly clientSecret: string;
  readonly userId: string;
}

export interface Template {
  readonly id: string;
  readonly query: string;
}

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

/** One service identity's connection to the participant: typed Ledger API calls, the Wallet SDK and snapshot reads. */
export class Ledger {
  readonly provider: LedgerProviderWithOperations;
  readonly api: LedgerApi;
  private connecting: Promise<SDKInterface> | undefined;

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

  async primaryParty(): Promise<string> {
    const { user } = await this.api.get('/v2/authenticated-user', { query: {} });
    if (!user.primaryParty) throw new Error('The service user has no primary party');
    return user.primaryParty;
  }

  /**
   * Reads the party's contracts at one offset, including disclosure blobs. Requires
   * read rights for that party. Rejects unexpected package IDs and repeated cursors.
   */
  async contracts(party: string, templates: readonly Template[]): Promise<Contract[]> {
    const activeAtOffset = await this.ledgerEnd();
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
      const page = await this.api.post('/v2/state/active-contracts-page', {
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
        const { contractId, templateId, createArgument, createdEventBlob } =
          contractEntry.JsActiveContract.createdEvent;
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

  /** Reads the SDK ledger offset, rejecting values JavaScript cannot represent exactly. */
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

/** Uses the authenticated caller's Ledger API rights for this request only. */
export function ledgerForCaller(baseUrl: string, accessToken: string): LedgerApi {
  return ledgerApi(new SDKLedgerProvider({ baseUrl, accessTokenProvider: AuthTokenProvider.fromToken(accessToken) }));
}

/** An exercise command pinned to the template's exact package ID. */
export function exercise(template: Template, contractId: string, choice: string, choiceArgument: JsonObject): Command {
  return { ExerciseCommand: { templateId: template.id, contractId, choice, choiceArgument } };
}
