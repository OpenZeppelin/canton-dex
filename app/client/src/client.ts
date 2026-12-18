import {
  FaucetClaim,
  isSameDepositQuoteInput,
  isSameWithdrawalQuoteInput,
  isSwapSnapshotFor,
  isVenueTime,
  LiquidityRequestStatus,
  PoolAcceptance,
  PoolProposal,
  PoolProposalOptions,
  PoolProposalReview,
  PoolRejection,
  PoolSeed,
  SwapRequestStatus,
  SwapSnapshot,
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
  PoolProposalDecision,
  PoolProposalTerms,
  PoolSummary,
  Position,
  ProblemCode,
  ProblemDetails,
  Profile,
  ReviewDecision,
  SeedRecovery,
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
import { Type, type Static, type TSchema } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';

export interface RequestOptions {
  /** Passed to fetch. An already aborted signal prevents dispatch. */
  signal?: AbortSignal;
}

export interface DexClientConfig {
  /** An absolute URL or a root-relative prefix such as `/api`. Trailing slashes are removed. */
  baseUrl: string;
  /**
   * Supplies the current access token for each request: `null` when there is no session, and a rejection when the
   * session stands but its token could not be refreshed.
   */
  loadAccessToken: () => string | null | Promise<string | null>;
  fetchImpl?: typeof fetch;
}

/**
 * - `authentication`: no usable token, so nothing was sent.
 * - `http`: the server answered with a non-2xx status.
 * - `network`: the access token could not be refreshed, or the request failed before a response was returned.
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

/**
 * What a 2xx reply must be: it matches `schema`, which gives its type, and `isExpected` accepts it. Otherwise the request
 * fails as a `response` error with `message`, and with the cause when `isExpected` throws its own check's error. An
 * expected reply must then pass `limits.verify`, or the request fails as a `response` error with `limits.message`.
 */
interface ResponseCheck<S extends TSchema> {
  schema: S;
  isExpected?: (reply: Static<S>) => boolean;
  message: string;
  limits?: { verify: (reply: Static<S>) => void; message: string };
}

const swapMessage = 'The venue returned another swap response.';
const liquidityMessage = 'The venue returned another liquidity request.';

/** A reply of type `T` that repeats the fields the trader chose, such as the pool, leg or outcome. */
const replyFor = <T>(expected: object) => Type.Unsafe<T>(Type.Const(expected));

/** A reply about `requestId`. */
function replyAbout<S extends TSchema & { static: { requestId: string } }>(
  requestId: string,
  schema: S,
  message: string,
): ResponseCheck<S> {
  return { schema, isExpected: (reply) => reply.requestId === requestId, message };
}

const swapStatusOf = (requestId: string) =>
  replyAbout(requestId, SwapRequestStatus, 'The venue returned an invalid swap status.');

/** A swap reply of `schema` that reports the venue's clock. */
const timedReply = <S extends TSchema & { static: { reportedAtMs: number } }>(schema: S): ResponseCheck<S> => ({
  schema,
  isExpected: (reply) => isVenueTime(reply.reportedAtMs),
  message: swapMessage,
});

const toQuery = (query: Record<string, string | undefined>) =>
  new URLSearchParams(
    Object.entries(query).filter((entry): entry is [string, string] => entry[1] !== undefined),
  ).toString();

/** A page of the route's requests, newest first. */
function toPagePath(route: string, page: Record<keyof LiquidityRequestListQuery, string | undefined>) {
  const query = toQuery(page);
  return query ? `${route}?${query}` : route;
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
      // The provider gives no token once the session ended, so a failure leaves the session standing.
      throw new DexClientError('network', 'Could not refresh the access token', { cause });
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

  async function sendVerified<S extends TSchema>(
    path: string,
    { schema, isExpected = () => true, message, limits }: ResponseCheck<S>,
    options?: RequestOptions,
    request?: Parameters<typeof send>[2],
  ): Promise<Static<S>> {
    const reply = await send<unknown>(path, options, request);
    let expected: boolean;
    try {
      expected = Value.Check(schema, reply) && isExpected(reply);
    } catch (cause) {
      throw new DexClientError('response', message, { cause });
    }
    if (!expected) throw new DexClientError('response', message);
    if (limits)
      try {
        limits.verify(reply);
      } catch (cause) {
        throw new DexClientError('response', limits.message, { cause });
      }
    return reply;
  }
  /** Reads one page of the route's requests for the operator's delegated pools. */
  function loadRequestPage<T>(
    route: string,
    { cursor, search, ...options }: LiquidityRequestListQuery & RequestOptions,
  ) {
    return send<T>(toPagePath(route, { cursor, search }), options);
  }
  /** Sends to one liquidity request of the route and checks that the venue answered with that request's status. */
  async function sendLiquidityRequest(
    route: string,
    requestId: string,
    action: string,
    options?: RequestOptions,
    request?: Parameters<typeof send>[2],
  ) {
    const path = `${route}/${encodePathSegment(requestId)}${action}`;
    return sendVerified(path, replyAbout(requestId, LiquidityRequestStatus, liquidityMessage), options, request);
  }
  /** Prepares the reviewed quote. The venue answers with the prepared request, or its status when it prepares none. */
  async function prepareLiquidityRequest<P extends { requestId: string }>(
    route: string,
    requestId: string,
    quote: object,
    options?: RequestOptions,
  ) {
    const schema = Type.Union([replyFor<P>({ outcome: 'prepared' }), LiquidityRequestStatus]);
    const path = `${route}/${encodePathSegment(requestId)}/prepare`;
    return sendVerified(path, replyAbout(requestId, schema, liquidityMessage), options, { method: 'PUT', body: quote });
  }
  const depositRoute = '/v1/deposit-requests';
  const proposalRoute = '/v1/admin/pool-proposals';
  const proposalReviewsRoute = '/v1/governance/pool-proposals';
  type ProposalBody = {
    review: PoolProposalTerms;
    authorization: PoolProposalTerms;
    recovery: SeedRecovery;
    withdraw: undefined;
  };
  const sendProposalAction =
    <A extends keyof ProposalBody>(action: A) =>
    (requestId: string, body: ProposalBody[A], options?: RequestOptions) =>
      sendVerified(
        `${proposalRoute}/${encodePathSegment(requestId)}/${action}`,
        {
          schema: replyFor<LiquidityRequestPath>({ requestId: requestId.toLowerCase() }),
          message: 'The venue returned another pool proposal.',
        },
        options,
        { method: action === 'authorization' ? 'PUT' : 'POST', body },
      );
  const sendProposalDecision =
    <S extends typeof PoolAcceptance | typeof PoolRejection>(action: 'accept' | 'reject', schema: S) =>
    ({ proposalCid, reviewId }: PoolProposalDecision, options?: RequestOptions) =>
      sendVerified(
        `${proposalReviewsRoute}/${action}`,
        {
          schema,
          isExpected: (reply) => reply.proposalCid === proposalCid,
          message: 'The venue returned an invalid pool proposal decision.',
        },
        options,
        { body: { proposalCid, reviewId } },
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
      prepareSnapClaim: (request: FaucetRequest, options?: RequestOptions) =>
        send<FaucetPreparation>('/v1/faucet/claims', options, { body: request }),
      /** Executes the claim the Snap signed and returns its receipt. */
      submitSnapClaim: (request: FaucetSubmission, options?: RequestOptions) =>
        send<FaucetClaim>('/v1/faucet/claims/submit', options, { body: request }),
      /** Issues a grant for a CIP-0103 wallet to claim with its own transaction. */
      prepareCip103Grant: (request: FaucetRequest, options?: RequestOptions) =>
        send<WalletFaucetGrant>('/v1/faucet/wallet-grants', options, { body: request }),
      /** The ledger receipt of a claimed grant, or null while Canton has recorded none. */
      findClaim: (grantId: string, options?: RequestOptions) =>
        send<FaucetClaim | null>('/v1/faucet/claims/' + encodePathSegment(grantId), options, { nullable: true }),
      /** Loads the trader's recorded receipts for a page of grant IDs. */
      listClaims: (grantIds: readonly string[], options?: RequestOptions) =>
        sendVerified(
          '/v1/faucet/claims/status',
          {
            schema: Type.Array(FaucetClaim),
            isExpected: (claims) => claims.every(({ grantId }) => grantIds.includes(grantId)),
            message: 'The venue returned an invalid claim receipt.',
          },
          options,
          { body: { grantIds } },
        ),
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
        const schema = Type.Union([replyFor<SnapSwapPreparation>({ outcome: 'prepared' }), SwapRequestStatus]);
        return sendVerified(swapPath(id, '/prepare'), replyAbout(id, schema, swapMessage), options, {
          method: 'PUT',
          body: input,
        });
      },
      submitSnapSwap: (id: string, grantCid: string, body: LiquidityRequestSubmission, options?: RequestOptions) =>
        sendVerified(swapPath(id, `/submit?${toQuery({ grantCid })}`), swapStatusOf(id), options, { body }),
      prepareSwapRecovery: (inputAllocation: string, leg: SwapRecovery['leg'], options?: RequestOptions) => {
        const body = { inputAllocation, leg };
        return sendVerified(`${recoveryRoute}/prepare`, timedReply(replyFor<SwapRecoveryPreparation>(body)), options, {
          body,
        });
      },
      submitSwapRecovery: (
        { inputAllocation, leg, commandId }: SwapRecoveryPreparation,
        body: LiquidityRequestSubmission,
        options?: RequestOptions,
      ) => {
        const path = `${recoveryRoute}/submit?${toQuery({ inputAllocation, leg })}`;
        return sendVerified(path, swapStatusOf(commandId), options, { body });
      },
      loadSwapAuthorization: (poolId: string, options?: RequestOptions) =>
        sendVerified(
          `/v1/swaps/authorization?${toQuery({ poolId })}`,
          {
            schema: replyFor<SwapAuthorization>({ poolId }),
            message: swapMessage,
          },
          options,
        ),
      listOwnSwapRequests: ({ cursor, search, ...options }: LiquidityRequestListQuery & RequestOptions = {}) =>
        sendVerified(
          toPagePath(`${swapRoute}/mine`, { cursor, search }),
          timedReply(replyFor<OwnSwapRequestPage>({})),
          options,
        ),
      /** A CIP-0103 swap passes its settlement deadline, so the venue can report it expired. */
      reconcileSwapRequest: (id: string, query: SwapStatusQuery, options?: RequestOptions) =>
        sendVerified(swapPath(id, `/status?${toQuery(query)}`), swapStatusOf(id), options),
      listSwapRequests: (query: LiquidityRequestListQuery & RequestOptions = {}) =>
        loadRequestPage<OperatorSwapRequestPage>(swapRoute, query),
      loadSwapRecovery: (inputAllocation: string, leg: SwapRecovery['leg'], options?: RequestOptions) => {
        const query = { inputAllocation, leg };
        return sendVerified(`${recoveryRoute}?${toQuery(query)}`, timedReply(replyFor<SwapRecovery>(query)), options);
      },
      /** Sends only the pool ID to the venue. The client prices the swap from the returned swap snapshot. */
      loadSwapSnapshot: (poolId: string, options?: RequestOptions) =>
        sendVerified(
          `/v1/swaps/snapshot?${toQuery({ poolId } satisfies SwapSnapshotQuery)}`,
          {
            schema: SwapSnapshot,
            isExpected: (snapshot) => isSwapSnapshotFor(poolId, snapshot),
            message: 'The venue returned a mismatched swap snapshot.',
          },
          options,
        ),
    },
    depositRequests: {
      quoteDeposit: (input: DepositQuoteInput, options?: RequestOptions) =>
        sendVerified(
          `${depositRoute}/quote`,
          {
            schema: Type.Unsafe<DepositQuote>(Type.Object({})),
            isExpected: (quote) => isSameDepositQuoteInput(input, quote.input),
            message: 'The venue returned a different deposit quote.',
            limits: { verify: verifyDepositLimits, message: 'The venue returned a deposit quote outside its limits.' },
          },
          options,
          { body: input },
        ),
      prepareDeposit: (requestId: string, quote: DepositQuote, options?: RequestOptions) =>
        prepareLiquidityRequest<DepositPreparation>(depositRoute, requestId, quote, options),
      submitDeposit: (requestId: string, submission: LiquidityRequestSubmission, options?: RequestOptions) =>
        sendLiquidityRequest(depositRoute, requestId, '/submit', options, { body: submission }),
      reconcileDeposit: (requestId: string, options?: RequestOptions) =>
        sendLiquidityRequest(depositRoute, requestId, '', options),
      listDepositRequests: (query: LiquidityRequestListQuery & RequestOptions = {}) =>
        loadRequestPage<DepositRequestPage>(depositRoute, query),
    },
    withdrawalRequests: {
      quoteWithdrawal: (input: WithdrawalQuoteInput, options?: RequestOptions) =>
        sendVerified(
          `${withdrawalRoute}/quote`,
          {
            schema: Type.Unsafe<WithdrawalQuote>(Type.Object({})),
            isExpected: (quote) => isSameWithdrawalQuoteInput(input, quote.input),
            message: 'The venue returned a different withdrawal quote.',
            limits: {
              verify: verifyWithdrawalLimits,
              message: 'The venue returned a withdrawal quote outside its limits.',
            },
          },
          options,
          { body: input },
        ),
      prepareWithdrawal: (requestId: string, quote: WithdrawalQuote, options?: RequestOptions) =>
        prepareLiquidityRequest<WithdrawalPreparation>(withdrawalRoute, requestId, quote, options),
      submitWithdrawal: (requestId: string, submission: LiquidityRequestSubmission, options?: RequestOptions) =>
        sendLiquidityRequest(withdrawalRoute, requestId, '/submit', options, { body: submission }),
      reconcileWithdrawal: (requestId: string, options?: RequestOptions) =>
        sendLiquidityRequest(withdrawalRoute, requestId, '', options),
      listWithdrawalRequests: (query: LiquidityRequestListQuery & RequestOptions = {}) =>
        loadRequestPage<WithdrawalRequestPage>(withdrawalRoute, query),
    },
    governance: {
      listPoolProposalReviews: (options?: RequestOptions) =>
        sendVerified(
          proposalReviewsRoute,
          {
            schema: Type.Array(PoolProposalReview),
            isExpected: (reviews) => reviews.every(hasValidDeadline),
            message: 'The venue returned invalid pool proposal reviews.',
          },
          options,
        ),
      acceptPoolProposal: sendProposalDecision('accept', PoolAcceptance),
      rejectPoolProposal: sendProposalDecision('reject', PoolRejection),
    },
    admin: {
      loadPoolProposalOptions: (options?: RequestOptions) =>
        sendVerified(
          `${proposalRoute}/options`,
          {
            schema: PoolProposalOptions,
            isExpected: hasValidDeadline,
            message: 'The venue returned invalid pool settings.',
          },
          options,
        ),
      reviewPoolProposal: sendProposalAction('review'),
      authorizePoolProposal: sendProposalAction('authorization'),
      recoverPoolSeed: sendProposalAction('recovery'),
      withdrawPoolProposal: (requestId: string, options?: RequestOptions) =>
        sendProposalAction('withdraw')(requestId, undefined, options),
      listPoolSeeds: (options?: RequestOptions) =>
        sendVerified(
          `${proposalRoute}/seeds`,
          {
            schema: Type.Array(PoolSeed),
            isExpected: (rows) => rows.every(hasValidDeadline),
            message: 'The venue returned invalid pool seeds.',
          },
          options,
        ),
      listPoolProposals: (options?: RequestOptions) =>
        sendVerified(
          proposalRoute,
          {
            schema: Type.Array(PoolProposal),
            isExpected: (proposals) => proposals.every(hasValidDeadline),
            message: 'The venue returned invalid pool proposals.',
          },
          options,
        ),
      /** All onboardings, oldest first. */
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
