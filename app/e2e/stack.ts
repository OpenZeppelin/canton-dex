/**
 * Drives the running LocalNet stack the way the web app does: Keycloak's login form, the client SDK and
 * a wallet key. A software key stands in for the Canton Snap, whose prompts cannot be automated.
 */
import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign, type KeyObject } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { URL as NodeURL } from 'node:url';
import { parseEnv } from 'node:util';
import {
  createDexClient,
  DexClientError,
  type DexClient,
  type Onboarding,
  type LiquidityRequestKind,
  type LiquidityRequestResult,
  type OnboardingDocument,
  type PoolSummary,
} from '@canton-dex/client';
import {
  decimalToUnits,
  PREPARED_TRANSACTION_HASHING_SCHEME,
  unitsToDecimal,
  type CancelReason,
  type DepositQuote,
  type WithdrawalQuote,
} from '@canton-dex/shared';
import { verifyPreparedDeposit, verifyPreparedWithdrawal } from '@canton-dex/shared/prepared-request';
import {
  computeSigningKeyFingerprint,
  verifyPreparedTopology,
  type SigningAlgorithm,
} from '@canton-dex/shared/topology';
import { expect, vi } from 'vitest';
import { requireText } from '../backend/src/canton/helpers.js';
import { toLedgerSignature } from '../backend/src/canton/party-topology.js';
import { loadSynchronizerId } from '../backend/src/venue/pools.js';
import { createDemoPoolSpecs, toLpSymbol } from '../demo/pool-catalog.js';

const env = Object.assign(
  {},
  ...['.env.example', '.env', '.env.local'].map((file) => {
    const path = new NodeURL(`../${file}`, import.meta.url);
    return existsSync(path) ? parseEnv(readFileSync(path, 'utf8')) : {};
  }),
) as Record<string, string | undefined>;

function requireSetting(name: string, fallback?: string): string {
  const value = process.env[name] ?? env[name] ?? fallback;
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

const keycloakUrl = `http://keycloak.localhost:${requireSetting('KEYCLOAK_PORT')}`;
export const realm = requireSetting('KEYCLOAK_REALM');
const realmUrl = `${keycloakUrl}/realms/${realm}`;
const clientId = requireSetting('KEYCLOAK_CLIENT_ID');
const redirectUri = `http://localhost:${requireSetting('FRONTEND_PORT', requireSetting('FRONTEND_INTERNAL_PORT'))}/`;
export const backendUrl = `http://localhost:${requireSetting('BACKEND_PORT')}`;
export const ledgerUrl = `http://localhost:${requireSetting('APP_PROVIDER_LEDGER_PORT')}`;
export const partyPrefix = requireSetting('PARTY_HINT');

export interface Session {
  readonly client: DexClient;
  readonly accessToken: string;
  /** The Keycloak subject, which is also the Ledger API user ID. */
  readonly subject: string;
}

/** The browser's authorization-code flow with PKCE, through Keycloak's login form. */
export async function signIn(username: string, password: string): Promise<Session> {
  const verifier = randomBytes(32).toString('base64url');
  const authorization = new URL(`${realmUrl}/protocol/openid-connect/auth`);
  authorization.search = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: 'openid',
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    code_challenge_method: 'S256',
  }).toString();
  const loginPage = await fetch(authorization, { redirect: 'manual' });
  const cookies = loginPage.headers
    .getSetCookie()
    .map((cookie) => cookie.split(';')[0])
    .join('; ');
  const formAction = /<form[^>]*action="([^"]+)"/.exec(await loginPage.text())?.[1]?.replaceAll('&amp;', '&');
  if (!formAction) throw new Error(`Keycloak showed no login form for ${username} (HTTP ${String(loginPage.status)})`);
  const submitted = await fetch(formAction, {
    method: 'POST',
    redirect: 'manual',
    headers: { cookie: cookies },
    body: new URLSearchParams({ username, password }),
  });
  const code = new URL(submitted.headers.get('location') ?? 'http://no-redirect').searchParams.get('code');
  if (!code) throw new Error(`Keycloak refused the login of ${username} (HTTP ${String(submitted.status)})`);
  const response = await fetch(`${realmUrl}/protocol/openid-connect/token`, {
    method: 'POST',
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      client_id: clientId,
      redirect_uri: redirectUri,
      code,
      code_verifier: verifier,
    }),
  });
  const { access_token: accessToken } = (await response.json()) as { access_token?: string };
  if (!accessToken) throw new Error(`Keycloak issued no token for ${username} (HTTP ${String(response.status)})`);
  const { sub } = JSON.parse(Buffer.from(accessToken.split('.')[1] ?? '', 'base64url').toString()) as { sub: string };
  return {
    accessToken,
    subject: sub,
    client: createDexClient({ baseUrl: backendUrl, loadAccessToken: () => accessToken }),
  };
}

export function signInAsOperator(): Promise<Session> {
  return signIn(
    requireSetting('DEX_DEMO_OPERATOR_USERNAME', 'operator'),
    requireSetting('DEX_DEMO_OPERATOR_PASSWORD', 'operator-local'),
  );
}

export async function signInAsOperatorService(): Promise<Pick<Session, 'accessToken'>> {
  const body = new URLSearchParams({ grant_type: 'client_credentials' });
  body.set('client_id', requireSetting('DEX_OPERATOR_CLIENT_ID'));
  body.set('client_secret', requireSetting('DEX_OPERATOR_CLIENT_SECRET'));
  const response = await fetch(`${realmUrl}/protocol/openid-connect/token`, { method: 'POST', body });
  if (!response.ok) throw new Error(`Keycloak refused the operator service (HTTP ${String(response.status)})`);
  const { access_token: accessToken } = (await response.json()) as { access_token: string };
  return { accessToken };
}

/** The demo pools' LP instruments, which leave out a pool that a stopped scenario left behind. */
const demoLpSymbols = new Set<string>(createDemoPoolSpecs(partyPrefix).map(({ poolId }) => toLpSymbol(poolId)));

/** The demo pools the session lists, by name. */
export const listDemoPools = async ({ client }: Session) =>
  (await client.pools.listPools())
    .filter(({ lpSymbol }) => demoLpSymbols.has(lpSymbol))
    .toSorted((left, right) => left.name.localeCompare(right.name));

export const unseededVenueMessage = 'The operator has no delegated pool: the demo bootstrap did not seed the venue';

export async function loadSeededVenue() {
  const operator = await signInAsOperator();
  const delegatedPools = await listDemoPools(operator);
  const [pool] = delegatedPools;
  if (!pool) throw new Error(unseededVenueMessage);
  return { operator, delegatedPools, pool };
}

/** Registers a new user in the DEX realm through Keycloak's admin API and signs them in. */
export async function signUpTrader() {
  const name = `e2e-${randomUUID().slice(0, 8)}`;
  const password = randomUUID();
  const admin = await fetch(`${keycloakUrl}/realms/master/protocol/openid-connect/token`, {
    method: 'POST',
    body: new URLSearchParams({
      grant_type: 'password',
      client_id: 'admin-cli',
      username: requireSetting('KEYCLOAK_ADMIN'),
      password: requireSetting('KEYCLOAK_ADMIN_PASSWORD'),
    }),
  });
  const { access_token: adminToken } = (await admin.json()) as { access_token?: string };
  const created = await fetch(`${keycloakUrl}/admin/realms/${realm}/users`, {
    method: 'POST',
    headers: { authorization: `Bearer ${adminToken ?? ''}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      username: name,
      enabled: true,
      emailVerified: true,
      email: `${name}@example.com`,
      firstName: 'End',
      lastName: 'To End',
      credentials: [{ type: 'password', value: password, temporary: false }],
    }),
  });
  if (created.status !== 201) throw new Error(`Keycloak did not create ${name} (HTTP ${String(created.status)})`);
  return { ...(await signIn(name, password)), name, signInAgain: () => signIn(name, password) };
}

export interface Wallet {
  readonly algorithm: SigningAlgorithm;
  /** Base64 DER SubjectPublicKeyInfo, as the Canton Snap exports it. */
  readonly publicKey: string;
  readonly fingerprint: string;
  /** Signs the multihash as the wallet does: raw Ed25519, or DER ECDSA over SHA-256 for secp256k1. */
  sign(multiHash: string): string;
}

export async function createWallet(algorithm: SigningAlgorithm): Promise<Wallet> {
  const pair: { publicKey: KeyObject; privateKey: KeyObject } =
    algorithm === 'ED25519' ? generateKeyPairSync('ed25519') : generateKeyPairSync('ec', { namedCurve: 'secp256k1' });
  const spki = pair.publicKey.export({ format: 'der', type: 'spki' });
  return {
    algorithm,
    publicKey: spki.toString('base64'),
    fingerprint: await computeSigningKeyFingerprint(spki, algorithm),
    sign: (multiHash) =>
      sign(algorithm === 'ED25519' ? null : 'sha256', Buffer.from(multiHash, 'base64'), pair.privateKey).toString(
        'base64',
      ),
  };
}

export function createSimulatedDocument(changes: Partial<OnboardingDocument> = {}): OnboardingDocument {
  return {
    id: randomUUID(),
    category: 'IDENTITY',
    fileName: 'passport.pdf',
    mediaType: 'application/pdf',
    sizeBytes: 182_311,
    simulated: true,
    ...changes,
  };
}

export const createUniqueHint = () => `dex_e2e_${randomUUID().slice(0, 8)}`;

export async function apply(trader: Session): Promise<Onboarding> {
  return trader.client.onboarding.submitApplication({
    legalName: 'End To End Trading',
    countryCode: 'PT',
    documents: [createSimulatedDocument()],
  });
}

/** Signs up a trader, applies and has the operator approve them for this pool under `partyHint`. */
export async function approveTrader(operator: Session, poolId: string, partyHint = createUniqueHint()) {
  const trader = await signUpTrader();
  const applied = await apply(trader);
  const approved = await operator.client.admin.reviewOnboarding(applied.id, {
    decision: 'APPROVED',
    approvedPoolIds: [poolId],
    partyHint,
  });
  expect(approved.status).toBe('AWAITING_PARTY');
  return { trader, id: applied.id, partyHint };
}

/** Prepares the party for the wallet's key, verifies the topology as the wallet adapter does, signs and submits. */
export async function registerParty(trader: Session, id: string, wallet: Wallet): Promise<Onboarding> {
  const { party } = await trader.client.onboarding.prepareParty(id, { publicKey: wallet.publicKey });
  if (!party) throw new Error('The backend returned no preparation');
  await verifyPreparedTopology(party, wallet.algorithm);
  return trader.client.onboarding.submitParty(id, {
    preparationId: party.preparationId,
    signature: wallet.sign(party.multiHash),
  });
}

/** Approves a trader for this pool and registers their party with a new Ed25519 software wallet. */
export async function registerVerifiedTrader(operator: Session, poolId: string) {
  const { trader, id } = await approveTrader(operator, poolId);
  const wallet = await createWallet('ED25519');
  const { verifiedPartyId: partyId } = await registerParty(trader, id, wallet);
  if (!partyId) throw new Error('The registration verified no party');
  return { trader, wallet, partyId };
}

/** A verified trader whose party the faucet funded with the amounts. */
export async function registerFundedTrader(
  operator: Session,
  poolId: string,
  amounts: { instrumentId: string; amount: string }[],
) {
  const { trader, wallet, partyId } = await registerVerifiedTrader(operator, poolId);
  const funding = await trader.client.faucet.prepareSnapClaim({ amounts });
  await trader.client.faucet.submitSnapClaim({ grantId: funding.grantId, signature: wallet.sign(funding.hash) });
  return { ...trader, wallet, partyId };
}

export type FundedTrader = Awaited<ReturnType<typeof registerFundedTrader>>;

/** What a scenario funds a trader with: a few deposits' worth of the pool's tokens. */
export const createScenarioFunding = ({ baseSymbol, quoteSymbol }: PoolSummary) => [
  { instrumentId: baseSymbol, amount: '0.2' },
  { instrumentId: quoteSymbol, amount: '30000' },
];

/** A Snap trader approved for the pool and funded for its scenarios. */
export const registerSnapPoolTrader = (operator: Session, pool: PoolSummary) =>
  registerFundedTrader(operator, pool.poolId, createScenarioFunding(pool));

/** How long a recorded request takes at most to settle. */
export const settlementTimeoutMs = 30_000;

const noSnapPreparationMessage = 'The venue returned no Snap preparation';

/** Prepares the deposit and signs the hash the trader verified, as the web app does with the Snap. */
export async function signDeposit(trader: FundedTrader, requestId: string, quote: DepositQuote) {
  const prepared = await trader.client.depositRequests.prepareDeposit(requestId, quote);
  if (prepared.outcome !== 'prepared' || prepared.wallet !== 'snap') throw new Error(noSnapPreparationMessage);
  const { hash } = await verifyPreparedDeposit(prepared, quote, trader.partyId);
  return { prepared, signature: trader.wallet.sign(Buffer.from(hash).toString('base64')) };
}

/** The tolerance a scenario quotes a liquidity request with, in basis points. */
const defaultToleranceBps = 50;

export const quoteDeposit = (
  { client }: Session,
  { poolId }: PoolSummary,
  amount: string,
  toleranceBps = defaultToleranceBps,
) => client.depositRequests.quoteDeposit({ poolId, amount, side: 'base', slippageBps: toleranceBps });

export const quoteWithdrawal = ({ client }: Session, { poolId }: PoolSummary, lpAmount: string) =>
  client.withdrawalRequests.quoteWithdrawal({ poolId, lpAmount, toleranceBps: defaultToleranceBps });

/** Prepares the withdrawal and signs the hash the trader verified, as the web app does with the Snap. */
export async function signWithdrawal(trader: FundedTrader, requestId: string, quote: WithdrawalQuote) {
  const prepared = await trader.client.withdrawalRequests.prepareWithdrawal(requestId, quote);
  if (prepared.outcome !== 'prepared' || prepared.wallet !== 'snap') throw new Error(noSnapPreparationMessage);
  const { hash } = await verifyPreparedWithdrawal(prepared, quote, trader.partyId);
  return { prepared, signature: trader.wallet.sign(Buffer.from(hash).toString('base64')) };
}

/**
 * Signs the deposit and returns its submission, which hands it to Canton and returns the request Canton recorded. A
 * paused pool prepares no new request, so a scenario signs before the pause and submits after it.
 */
export async function signDepositSubmission(trader: FundedTrader, quote: DepositQuote) {
  const requestId = randomUUID();
  const { signature } = await signDeposit(trader, requestId, quote);
  return async (): Promise<SubmittedRequest> => {
    await expect(trader.client.depositRequests.submitDeposit(requestId, { signature })).resolves.toMatchObject({
      outcome: 'confirmed',
      requestId,
    });
    return { trader, kind: 'deposit', requestId };
  };
}

/** Signs the withdrawal and returns its submission, as `signDepositSubmission` does for a deposit. */
export async function signWithdrawalSubmission(trader: FundedTrader, quote: WithdrawalQuote) {
  const requestId = randomUUID();
  const { signature } = await signWithdrawal(trader, requestId, quote);
  return async (): Promise<SubmittedRequest> => {
    await expect(trader.client.withdrawalRequests.submitWithdrawal(requestId, { signature })).resolves.toMatchObject({
      outcome: 'confirmed',
      requestId,
    });
    return { trader, kind: 'withdrawal', requestId };
  };
}

/** Signs and submits the deposit, which Canton records, and returns the request. */
export const submitSignedDeposit = async (trader: FundedTrader, quote: DepositQuote) =>
  (await signDepositSubmission(trader, quote))();

/** Signs and submits the withdrawal, which Canton records, and returns the request. */
export const submitSignedWithdrawal = async (trader: FundedTrader, quote: WithdrawalQuote) =>
  (await signWithdrawalSubmission(trader, quote))();

/** The session's balances that a request still locks. */
export const listLockedBalances = async ({ client }: Session) =>
  (await client.faucet.listBalances()).filter(({ locked }) => decimalToUnits(locked) > 0n);

/** Expects the call to fail with this HTTP status and, when given, this problem code. Returns the problem detail. */
export async function expectProblem(call: () => Promise<unknown>, status: number, code?: string): Promise<string> {
  const failure = await call().then(
    () => undefined,
    (error: unknown) => error,
  );
  expect(failure, 'the call should have failed').toBeInstanceOf(DexClientError);
  const error = failure as DexClientError;
  expect({ status: error.status, code: error.problem?.code }).toEqual({ status, code });
  return error.problem?.detail ?? '';
}

/** Calls the participant's JSON Ledger API with the session's own token, as a wallet or script would. */
export async function requestLedger<T>(session: Pick<Session, 'accessToken'>, path: string, body?: object): Promise<T> {
  const response = await fetch(`${ledgerUrl}${path}`, {
    method: body ? 'POST' : 'GET',
    headers: { authorization: `Bearer ${session.accessToken}`, 'content-type': 'application/json' },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  if (!response.ok)
    throw new Error(`Ledger API ${path} answered HTTP ${String(response.status)}: ${await response.text()}`);
  return (await response.json()) as T;
}

interface ActiveContract {
  contractEntry?: {
    JsActiveContract?: {
      createdEvent: { templateId: string; contractId: string; createArgument: Record<string, unknown> };
    };
  };
}

/** Reads the party's active contracts from the participant with the trader's own token. */
export async function listActiveContracts(trader: Pick<Session, 'accessToken'>, party: string) {
  const { offset } = await requestLedger<{ offset: number }>(trader, '/v2/state/ledger-end');
  const contracts = await requestLedger<ActiveContract[]>(trader, '/v2/state/active-contracts', {
    activeAtOffset: offset,
    eventFormat: {
      verbose: true,
      filtersByParty: {
        [party]: {
          cumulative: [{ identifierFilter: { WildcardFilter: { value: { includeCreatedEventBlob: false } } } }],
        },
      },
    },
  });
  return contracts.flatMap(({ contractEntry }) =>
    contractEntry?.JsActiveContract ? [contractEntry.JsActiveContract.createdEvent] : [],
  );
}

/** A request a scenario submitted, as its trader follows it. */
export interface SubmittedRequest {
  trader: Session & { readonly partyId: string };
  kind: LiquidityRequestKind;
  requestId: string;
}

/** The request as its trader reads it. */
export const loadRequestStatus = ({ trader, kind, requestId }: SubmittedRequest) =>
  kind === 'deposit'
    ? trader.client.depositRequests.reconcileDeposit(requestId)
    : trader.client.withdrawalRequests.reconcileWithdrawal(requestId);

/**
 * How often a scenario reads the venue while it waits. The backend polls every second, and every scenario shares its
 * per-address rate limit.
 */
const pollIntervalMs = 2_000;
const waitTimeoutMs = 30_000;

/** Retries the check until it passes or the timeout ends, and returns its value. Concurrent scenarios can use it. */
export const waitUntil = <T>(check: () => Promise<T>, timeoutMs = waitTimeoutMs) =>
  vi.waitFor(check, { timeout: timeoutMs, interval: pollIntervalMs });

/** Waits until the request's result has the outcome, and returns that result. */
export const waitForResult = <O extends LiquidityRequestResult['outcome']>(
  request: SubmittedRequest,
  outcome: O,
  timeoutMs = settlementTimeoutMs,
) =>
  waitUntil(async () => {
    const status = await loadRequestStatus(request);
    const result = status.outcome === 'confirmed' ? status.result : undefined;
    if (result?.outcome !== outcome)
      throw new Error(
        `The ${request.kind} ${request.requestId} is ${result?.outcome ?? status.outcome}, not ${outcome}`,
      );
    // The check passed, which TypeScript cannot narrow by a generic.
    return result as Extract<LiquidityRequestResult, { outcome: O }>;
  }, timeoutMs);

/** Waits until the request closed unsettled for the reason and cause given, and its funds are back with the trader. */
export const waitForFundsReturned = (
  request: SubmittedRequest,
  { reason, cause }: { reason: CancelReason; cause: string },
  timeoutMs = settlementTimeoutMs,
) =>
  waitUntil(async () => {
    expect(await loadRequestStatus(request)).toMatchObject({
      outcome: 'confirmed',
      result: { outcome: 'not-settled', reason, cause, funds: 'returned' },
    });
  }, timeoutMs);

const TOKEN_ALLOCATION_TEMPLATE = ':OpenZeppelin.Token.Cip112.V1.Allocation:TokenAllocation';

interface AllocationState {
  state: { settlement: { id: string }; allocation: { nextIterationFunding: Record<string, string> | null } };
}

/**
 * The request's allocation of the instrument, as the trader's party sees it: its settlement names the request and its
 * funding names the instrument.
 */
export async function requireRequestAllocation({ trader, kind, requestId }: SubmittedRequest, instrumentId: string) {
  const allocation = (await listActiveContracts(trader, trader.partyId)).find(({ templateId, createArgument }) => {
    if (!templateId.endsWith(TOKEN_ALLOCATION_TEMPLATE)) return false;
    const { settlement, allocation } = (createArgument as unknown as AllocationState).state;
    return settlement.id.startsWith(`${kind}:${requestId}:`) && instrumentId in (allocation.nextIterationFunding ?? {});
  });
  if (!allocation) throw new Error(`The ${kind} ${requestId} locked no ${instrumentId} allocation`);
  return allocation;
}

/** Executes a transaction prepared for the trader's party with the trader's signature over its hash. */
export async function executePreparedSnapTransaction(
  trader: FundedTrader,
  preparedTransaction: string,
  signature: string,
) {
  await requestLedger(trader, '/v2/interactive-submission/executeAndWait', {
    preparedTransaction,
    partySignatures: {
      signatures: [
        {
          party: trader.partyId,
          signatures: [toLedgerSignature(trader.wallet.algorithm, signature, trader.wallet.fingerprint)],
        },
      ],
    },
    deduplicationPeriod: { Empty: {} },
    submissionId: randomUUID(),
    hashingSchemeVersion: PREPARED_TRANSACTION_HASHING_SCHEME,
  });
}

/** Prepares the commands for the trader's party on the venue synchronizer, signs the hash with the trader's key and executes them. */
export async function executeCommandsWithSnapKey(trader: FundedTrader, commands: readonly object[]) {
  const { preparedTransaction, preparedTransactionHash } = await requestLedger<{
    preparedTransaction: string;
    preparedTransactionHash: string;
  }>(trader, '/v2/interactive-submission/prepare', {
    userId: trader.subject,
    commandId: randomUUID(),
    actAs: [trader.partyId],
    synchronizerId: await loadSynchronizerId(),
    packageIdSelectionPreference: [],
    disclosedContracts: [],
    hashingSchemeVersion: PREPARED_TRANSACTION_HASHING_SCHEME,
    commands,
  });
  await executePreparedSnapTransaction(trader, preparedTransaction, trader.wallet.sign(preparedTransactionHash));
}

/** Decimal text as integer units, for comparing amounts. */
export const toUnits = (amount: unknown) => decimalToUnits(requireText(amount));
export const addAmounts = (left: string, right: string) => unitsToDecimal(toUnits(left) + toUnits(right));
export const subtractAmounts = (left: string, right: string) => unitsToDecimal(toUnits(left) - toUnits(right));
