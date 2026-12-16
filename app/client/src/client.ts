import {
  FaucetClaim,
  isSameDepositQuoteInput,
  isSameWithdrawalQuoteInput,
  isSwapSnapshotFor,
  isVenueTime,
  PoolProposal,
  PoolProposalOptions,
  SwapRequestStatus,
  verifyDepositLimits,
  verifyWithdrawalLimits,
} from '@canton-dex/shared';
import type {
  Balance,
  DepositPreparation,
  DepositQuote,
  DepositQuoteInput,
  DepositRequestPage,
  FaucetInstrument,
  FaucetPreparation,
  FaucetRequest,
  FaucetSubmission,
  LiquidityRequestListQuery,
  LiquidityRequestPath,
  LiquidityRequestStatus,
  LiquidityRequestSubmission,
  Onboarding,
  OnboardingApplication,
  OperatorSwapRequestPage,
  OwnSwapRequestPage,
  PartyChallenge,
  PartyChallengeRequest,
  PartyConfirmation,
  PartyKey,
  PartySubmission,
  PoolPause,
  PoolProposalTerms,
  PoolSummary,
  Position,
  ProblemCode,
  ProblemDetails,
  Profile,
  ReviewDecision,
  SnapSwapPreparation,
  SwapAuthorization,
  SwapRecovery,
  SwapRecoveryPreparation,
  SwapSnapPrepare,
  SwapSnapshotQuery,
  SwapStatusQuery,
  WalletFaucetGrant,
  WalletUser,
  WithdrawalPreparation,
  WithdrawalQuote,
  WithdrawalQuoteInput,
  WithdrawalRequestPage,
} from '@canton-dex/shared';
import { Type, type TSchema } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';

export interface RequestOptions {
  /** Passed to fetch. An already aborted signal prevents dispatch. */
  signal?: AbortSignal;
}

export interface DexClientConfig {
  /** An absolute URL or a root-relative prefix such as `/api`. Trailing slashes are removed. */
  baseUrl: string;
  /** Supplies the current access token for each request. */
  loadAccessToken: () => string | null | Promise<string | null>;
  fetchImpl?: typeof fetch;
}

/**
 * - `authentication`: no usable token, so nothing was sent.
 * - `http`: the server answered with a non-2xx status.
 * - `network`: the request failed before a response was returned.
 * - `response`: a 2xx body was unreadable or was not a JSON object or array.
 */
export type DexClientErrorKind = 'authentication' | 'http' | 'network' | 'response';

type ReceivedProblem = Partial<ProblemDetails<string>>;

/**
 * A failed request. A cancelled request rejects with the caller's signal reason instead.
 * `problem` and `cause` are copied from the server and the runtime without redaction.
 */
export class DexClientError extends Error {
  readonly status: number | undefined;
  readonly problem: ReceivedProblem | undefined;

  constructor(
    readonly kind: DexClientErrorKind,
    message: string,
    { status, problem, cause }: { status?: number; problem?: ReceivedProblem | undefined; cause?: unknown } = {},
  ) {
    super(message, { cause });
    this.name = 'DexClientError';
    this.status = status;
    this.problem = problem;
  }

  hasCode(...codes: readonly ProblemCode[]): boolean {
    return codes.some((code) => code === this.problem?.code);
  }
}

/** Keeps the Problem Details fields that have the expected type and drops everything else. */
function parseProblem(body: unknown): ReceivedProblem | undefined {
  if (typeof body !== 'object' || body === null) return undefined;
  const source: Record<string, unknown> = { ...body };
  const problem: ReceivedProblem = {};
  for (const field of ['title', 'detail', 'code'] as const) {
    const value = source[field];
    if (typeof value === 'string') problem[field] = value;
  }
  if (typeof source.status === 'number') problem.status = source.status;
  return Object.keys(problem).length > 0 ? problem : undefined;
}

/** `.` and `..` are rejected because URL parsing would normalize them into another route. */
function encodePathSegment(id: string): string {
  if (id === '.' || id === '..') throw new TypeError('An identifier cannot be a dot segment');
  return encodeURIComponent(id);
}

/**
 * Creates a client for the DEX backend. Each call reads the access token, fetches once and never
 * retries: after a lost response the caller decides whether to repeat the request.
 */
export function createDexClient({ baseUrl, loadAccessToken, fetchImpl = globalThis.fetch }: DexClientConfig) {
  const base = baseUrl.trim().replace(/\/+$/, '');

  async function send<T>(
    path: string,
    { signal }: RequestOptions = {},
    {
      body,
      nullable = false,
      method = body === undefined ? 'GET' : 'POST',
    }: { body?: unknown; nullable?: boolean; method?: 'POST' | 'GET' | 'PUT' } = {},
  ): Promise<T> {
    signal?.throwIfAborted();
    let token: string | null;
    try {
      token = await loadAccessToken();
    } catch (cause) {
      // An aborted signal takes precedence over every later failure.
      signal?.throwIfAborted();
      throw new DexClientError('authentication', 'The access token provider failed', { cause });
    }
    signal?.throwIfAborted();
    if (!token?.trim()) throw new DexClientError('authentication', 'No access token is available');

    let response: Response;
    try {
      response = await fetchImpl(base + path, {
        method,
        headers: {
          accept: 'application/json, application/problem+json',
          authorization: `Bearer ${token}`,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        body: body === undefined ? null : JSON.stringify(body),
        signal: signal ?? null,
        // Omit cookies and reject redirects to keep Authorization on this request.
        credentials: 'omit',
        redirect: 'error',
      });
    } catch (cause) {
      signal?.throwIfAborted();
      throw new DexClientError('network', 'The request did not complete', { cause });
    }
    // A failed body read keeps the HTTP status unless the caller aborted.
    const text = await response.text().catch(() => {
      signal?.throwIfAborted();
      return '';
    });
    let result: unknown;
    try {
      result = JSON.parse(text);
    } catch {
      result = undefined;
    }
    if (!response.ok) {
      const problem = parseProblem(result);
      const detail = problem?.detail ?? problem?.title;
      const status = `HTTP ${String(response.status)}`;
      throw new DexClientError('http', detail === undefined ? status : `${status}: ${detail}`, {
        status: response.status,
        problem,
      });
    }
    if (typeof result !== 'object' || (result === null && !nullable)) {
      throw new DexClientError('response', 'The venue returned a body that is not JSON');
    }
    return result as T;
  }

  /** Each swap reply must refer to the pool, request or allocation the trader chose. */
  async function verifyResponse<T>(pending: Promise<T>, expected: object, schema?: TSchema, message?: string) {
    const result = await pending;
    if ((schema && !Value.Check(schema, result)) || !Value.Check(Type.Const(expected), result))
      throw new DexClientError('response', message ?? 'The venue returned another swap response.');
    return result;
  }
  async function verifyStatus(pending: Promise<unknown>, requestId: string) {
    const result = await pending;
    if (!Value.Check(SwapRequestStatus, result) || result.requestId !== requestId)
      throw new DexClientError('response', 'The venue returned an invalid swap status.');
    return result;
  }
  async function verifyVenueTime<T extends { reportedAtMs: number }>(pending: Promise<T>, expected?: object) {
    const result = expected ? await verifyResponse(pending, expected) : await pending;
    if (!isVenueTime(result.reportedAtMs)) throw new DexClientError('response', 'The venue did not report its clock.');
    return result;
  }
  const toQuery = (query: Record<string, string | undefined>) =>
    new URLSearchParams(
      Object.entries(query).filter((entry): entry is [string, string] => entry[1] !== undefined),
    ).toString();
  /** Sends to one liquidity request of the route and checks that the venue answered for that request. */
  async function sendLiquidityRequest<T extends { requestId: string }>(
    route: string,
    requestId: string,
    action: string,
    options?: RequestOptions,
    request?: Parameters<typeof send>[2],
  ): Promise<T> {
    const result = await send<T>(`${route}/${encodePathSegment(requestId)}${action}`, options, request);
    if (result.requestId !== requestId)
      throw new DexClientError('response', 'The venue returned another liquidity request.');
    return result;
  }
  /** Reads one page of the route's requests for the operator's delegated pools, newest first. */
  function loadRequestPage<T extends { nextCursor: string | null }>(
    route: string,
    { cursor, search, ...options }: LiquidityRequestListQuery & RequestOptions,
  ) {
    const query = new URLSearchParams();
    if (cursor !== undefined) query.set('cursor', cursor);
    if (search !== undefined) query.set('search', search);
    return send<T>(query.size ? `${route}?${query.toString()}` : route, options);
  }
  const depositRoute = '/v1/deposit-requests';
  const proposalRoute = '/v1/admin/pool-proposals';
  const sendProposalTerms =
    (action: 'review' | 'authorization') => (requestId: string, terms: PoolProposalTerms, options?: RequestOptions) =>
      verifyResponse(
        send<LiquidityRequestPath>(`${proposalRoute}/${encodePathSegment(requestId)}/${action}`, options, {
          method: action === 'authorization' ? 'PUT' : 'POST',
          body: terms,
        }),
        { requestId: requestId.toLowerCase() },
        undefined,
        'The venue returned another pool proposal.',
      );
  const hasValidDeadline = ({ settlementDeadline }: Pick<PoolProposalTerms, 'settlementDeadline'>) =>
    Number.isFinite(Date.parse(settlementDeadline));
  const swapRoute = '/v1/swap-requests';
  const swapPath = (id: string, action: string) => `${swapRoute}/${encodePathSegment(id)}${action}`;
  const recoveryRoute = `${swapRoute}/recovery`;
  const withdrawalRoute = '/v1/withdrawal-requests';
  const formatOnboardingPath = (id: string) => `/v1/onboardings/${encodePathSegment(id)}`;
  return {
    /** The signed-in account's stored role and verified party. */
    loadProfile: async (options?: RequestOptions) => send<Profile>('/v1/me', options),
    faucet: {
      /** The instruments the venue's test-token faucet grants. Empty on a venue without a faucet. */
      listInstruments: (options?: RequestOptions) => send<FaucetInstrument[]>('/v1/faucet', options),
      /** What the trader's verified party holds of each instrument. */
      listBalances: (options?: RequestOptions) => send<Balance[]>('/v1/balances', options),
      /** Issues a grant and prepares its claim for the Canton Snap to check and sign. */
      prepareClaim: (request: FaucetRequest, options?: RequestOptions) =>
        send<FaucetPreparation>('/v1/faucet/claims', options, { body: request }),
      /** Executes the claim the Snap signed and returns its receipt. */
      submitClaim: (request: FaucetSubmission, options?: RequestOptions) =>
        send<FaucetClaim>('/v1/faucet/claims/submit', options, { body: request }),
      /** Issues a grant for a CIP-0103 wallet to claim with its own transaction. */
      prepareWalletGrant: (request: FaucetRequest, options?: RequestOptions) =>
        send<WalletFaucetGrant>('/v1/faucet/wallet-grants', options, { body: request }),
      /** The ledger receipt of a claimed grant, or null while Canton has recorded none. */
      loadClaim: (grantId: string, options?: RequestOptions) =>
        send<FaucetClaim | null>('/v1/faucet/claims/' + encodePathSegment(grantId), options, { nullable: true }),
      /** Loads the trader's recorded receipts for a page of grant IDs. */
      listClaims: async (grantIds: readonly string[], options?: RequestOptions) => {
        const claims = await send<unknown>('/v1/faucet/claims/status', options, { body: { grantIds } });
        if (!Value.Check(Type.Array(FaucetClaim), claims) || claims.some(({ grantId }) => !grantIds.includes(grantId)))
          throw new DexClientError('response', 'The venue returned an invalid claim receipt.');
        return claims;
      },
    },
    onboarding: {
      /** The trader's own onboarding, or null before they have applied. */
      loadOwnOnboarding: async (options?: RequestOptions) =>
        send<Onboarding | null>('/v1/onboardings/mine', options, { nullable: true }),
      ensureWalletUser: async (options?: RequestOptions) =>
        send<WalletUser>('/v1/onboardings/mine/wallet-user', options, { method: 'POST' }),
      /** Fails with HTTP 409 when the account already has an application or a party. */
      submitApplication: async (application: OnboardingApplication, options?: RequestOptions) =>
        send<Onboarding>('/v1/onboardings', options, { body: application }),
      /** Another account's record returns HTTP 404. */
      loadOnboarding: async (id: string, options?: RequestOptions) =>
        send<Onboarding>(formatOnboardingPath(id), options),
      /** Prepares the approved party for this key. The result holds the hash the wallet must sign. */
      prepareParty: async (id: string, key: PartyKey, options?: RequestOptions) =>
        send<Onboarding>(`${formatOnboardingPath(id)}/party/prepare`, options, { body: key }),
      /** Registers the party with the wallet's signature. Read the status to follow the ledger confirmation. */
      submitParty: async (id: string, submission: PartySubmission, options?: RequestOptions) =>
        send<Onboarding>(`${formatOnboardingPath(id)}/party/submit`, options, { body: submission }),
      /** Reuses an unexpired challenge for the selected party. */
      challengeParty: async (id: string, input: PartyChallengeRequest, options?: RequestOptions) =>
        send<PartyChallenge>(`${formatOnboardingPath(id)}/party/challenge`, options, { body: input }),
      confirmPartyChallenge: async (id: string, input: PartyConfirmation, options?: RequestOptions) =>
        send<Onboarding>(`${formatOnboardingPath(id)}/party/confirm`, options, { body: input }),
      discardPartyChallenge: async (id: string, input: PartyConfirmation, options?: RequestOptions) =>
        send<Onboarding>(`${formatOnboardingPath(id)}/party/discard`, options, { body: input }),
      retryIssuance: async (id: string, options?: RequestOptions) =>
        send<Onboarding>(`${formatOnboardingPath(id)}/issue`, options, { method: 'POST' }),
    },
    pools: {
      /** Returns the venue catalogue for a trader or the delegated pools for an operator. */
      listPools: async (options?: RequestOptions) => send<PoolSummary[]>('/v1/pools', options),
    },
    positions: {
      /** The trader's LP tokens in each pool they hold some of, with the pool share and redemption value. */
      listPositions: async (options?: RequestOptions) => send<Position[]>('/v1/positions', options),
    },
    swaps: {
      prepareSnapSwap: async (id: string, input: SwapSnapPrepare, options?: RequestOptions) => {
        const request = { method: 'PUT', body: input } as const;
        const sent = send<SnapSwapPreparation | SwapRequestStatus>(swapPath(id, '/prepare'), options, request);
        return (await sent).outcome === 'prepared' ? verifyResponse(sent, { requestId: id }) : verifyStatus(sent, id);
      },
      submitSnapSwap: (id: string, grantCid: string, body: LiquidityRequestSubmission, options?: RequestOptions) =>
        verifyStatus(send(swapPath(id, `/submit?${toQuery({ grantCid })}`), options, { body }), id),
      prepareSwapRecovery: (inputAllocation: string, leg: SwapRecovery['leg'], options?: RequestOptions) => {
        const body = { inputAllocation, leg };
        return verifyVenueTime(send<SwapRecoveryPreparation>(`${recoveryRoute}/prepare`, options, { body }), body);
      },
      submitSwapRecovery: (
        { inputAllocation, leg, commandId }: SwapRecoveryPreparation,
        body: LiquidityRequestSubmission,
        options?: RequestOptions,
      ) =>
        verifyStatus(
          send(`${recoveryRoute}/submit?${toQuery({ inputAllocation, leg })}`, options, { body }),
          commandId,
        ),
      loadSwapAuthorization: (poolId: string, options?: RequestOptions) =>
        verifyResponse(send<SwapAuthorization>(`/v1/swaps/authorization?${toQuery({ poolId })}`, options), { poolId }),
      listOwnSwapRequests: (query: LiquidityRequestListQuery & RequestOptions = {}) =>
        verifyVenueTime(loadRequestPage<OwnSwapRequestPage>(`${swapRoute}/mine`, query)),
      /** A CIP-0103 swap passes its settlement deadline, so the venue can report it expired. */
      reconcileSwapRequest: (id: string, query: SwapStatusQuery, options?: RequestOptions) =>
        verifyStatus(send(swapPath(id, `/status?${toQuery(query)}`), options), id),
      listSwapRequests: (query: LiquidityRequestListQuery & RequestOptions = {}) =>
        loadRequestPage<OperatorSwapRequestPage>(swapRoute, query),
      loadSwapRecovery: (inputAllocation: string, leg: SwapRecovery['leg'], options?: RequestOptions) => {
        const query = { inputAllocation, leg };
        return verifyVenueTime(send<SwapRecovery>(`${recoveryRoute}?${toQuery(query)}`, options), query);
      },
      /** Sends only the pool ID to the venue. The client prices the swap from the returned swap snapshot. */
      loadSwapSnapshot: async (poolId: string, options?: RequestOptions) => {
        const query = new URLSearchParams({ poolId } satisfies SwapSnapshotQuery);
        const snapshot = await send<unknown>(`/v1/swaps/snapshot?${query.toString()}`, options);
        if (!isSwapSnapshotFor(poolId, snapshot))
          throw new DexClientError('response', 'The venue returned a mismatched swap snapshot.');
        return snapshot;
      },
    },
    depositRequests: {
      quoteDeposit: async (input: DepositQuoteInput, options?: RequestOptions) => {
        const quote = await send<DepositQuote>(`${depositRoute}/quote`, options, { body: input });
        if (!isSameDepositQuoteInput(input, quote.input))
          throw new DexClientError('response', 'The venue returned a different deposit quote.');
        verifyDepositLimits(quote);
        return quote;
      },
      prepareDeposit: (requestId: string, quote: DepositQuote, options?: RequestOptions) =>
        sendLiquidityRequest<DepositPreparation | LiquidityRequestStatus>(
          depositRoute,
          requestId,
          '/prepare',
          options,
          {
            method: 'PUT',
            body: quote,
          },
        ),
      submitDeposit: (requestId: string, submission: LiquidityRequestSubmission, options?: RequestOptions) =>
        sendLiquidityRequest<LiquidityRequestStatus>(depositRoute, requestId, '/submit', options, { body: submission }),
      reconcileDeposit: (requestId: string, options?: RequestOptions) =>
        sendLiquidityRequest<LiquidityRequestStatus>(depositRoute, requestId, '', options),
      listDepositRequests: (query: LiquidityRequestListQuery & RequestOptions = {}) =>
        loadRequestPage<DepositRequestPage>(depositRoute, query),
    },
    withdrawalRequests: {
      quoteWithdrawal: async (input: WithdrawalQuoteInput, options?: RequestOptions) => {
        const quote = await send<WithdrawalQuote>(`${withdrawalRoute}/quote`, options, { body: input });
        if (!isSameWithdrawalQuoteInput(input, quote.input))
          throw new DexClientError('response', 'The venue returned a different withdrawal quote.');
        verifyWithdrawalLimits(quote);
        return quote;
      },
      prepareWithdrawal: (requestId: string, quote: WithdrawalQuote, options?: RequestOptions) =>
        sendLiquidityRequest<WithdrawalPreparation | LiquidityRequestStatus>(
          withdrawalRoute,
          requestId,
          '/prepare',
          options,
          { method: 'PUT', body: quote },
        ),
      submitWithdrawal: (requestId: string, submission: LiquidityRequestSubmission, options?: RequestOptions) =>
        sendLiquidityRequest<LiquidityRequestStatus>(withdrawalRoute, requestId, '/submit', options, {
          body: submission,
        }),
      reconcileWithdrawal: (requestId: string, options?: RequestOptions) =>
        sendLiquidityRequest<LiquidityRequestStatus>(withdrawalRoute, requestId, '', options),
      listWithdrawalRequests: (query: LiquidityRequestListQuery & RequestOptions = {}) =>
        loadRequestPage<WithdrawalRequestPage>(withdrawalRoute, query),
    },
    admin: {
      loadPoolProposalOptions: async (options?: RequestOptions) => {
        const result = await send<unknown>(`${proposalRoute}/options`, options);
        if (!Value.Check(PoolProposalOptions, result) || !hasValidDeadline(result))
          throw new DexClientError('response', 'The venue returned invalid pool settings.');
        return result;
      },
      reviewPoolProposal: sendProposalTerms('review'),
      authorizePoolProposal: sendProposalTerms('authorization'),
      listPoolProposals: async (options?: RequestOptions) => {
        const result = await send<unknown>(proposalRoute, options);
        if (!Value.Check(Type.Array(PoolProposal), result) || !result.every(hasValidDeadline))
          throw new DexClientError('response', 'The venue returned invalid pool proposals.');
        return result;
      },
      /** All applications, oldest first. */
      listOnboardings: async (options?: RequestOptions) => send<Onboarding[]>('/v1/admin/onboardings', options),
      /** An identical repeat by the same operator returns the saved review; a different one fails with HTTP 409. */
      reviewOnboarding: async (id: string, decision: ReviewDecision, options?: RequestOptions) =>
        send<Onboarding>(`/v1/admin/onboardings/${encodePathSegment(id)}/review`, options, { body: decision }),
      pausePool: (poolId: string, options?: RequestOptions) =>
        send<PoolPause>('/v1/admin/pools/pause', options, { body: { poolId } }),
      resumePool: (poolId: string, options?: RequestOptions) =>
        send<PoolPause>('/v1/admin/pools/resume', options, { body: { poolId } }),
    },
  };
}

export type DexClient = ReturnType<typeof createDexClient>;
