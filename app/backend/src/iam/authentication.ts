import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { errors, jwtVerify, type JWTPayload, type JWTVerifyGetKey } from 'jose';
import { dexAudience } from '../platform/config.js';
import { AccessDenied } from '../platform/errors.js';
import { FORBIDDEN, sendProblem, TOKEN_REQUIRED } from '../platform/problems.js';
import type { Account, Role } from './accounts.js';

const BEARER = /^bearer (?<token>[a-zA-Z0-9\-._~+/]+=*)$/i;
const INVALID_TOKEN_CODES = new Set([
  'ERR_JWT_EXPIRED',
  'ERR_JWT_CLAIM_VALIDATION_FAILED',
  'ERR_JWT_INVALID',
  'ERR_JWS_INVALID',
  'ERR_JWS_SIGNATURE_VERIFICATION_FAILED',
  'ERR_JWKS_NO_MATCHING_KEY',
  'ERR_JWKS_MULTIPLE_MATCHING_KEYS',
  'ERR_JOSE_ALG_NOT_ALLOWED',
  'ERR_JOSE_NOT_SUPPORTED',
]);

/** The verified token belongs to this request and is never stored with the account. */
export interface Caller {
  readonly account: Account;
  readonly accessToken: string;
}

declare module 'fastify' {
  interface FastifyRequest {
    caller: Caller | null;
  }
}

export interface AuthenticationOptions {
  readonly issuer: string;
  readonly keys: JWTVerifyGetKey;
  /** Loads or creates the account for verified claims and returns its stored role. */
  readonly authenticate: (issuer: string, subject: string, name: string | undefined) => Promise<Account>;
}

type Access = 'public' | 'authenticated' | Role | 'deny';

function requestPath(url: string): string {
  const path = url.split('?')[0] ?? '';
  try {
    return decodeURI(path);
  } catch {
    return path;
  }
}

function accessRule(path: string): Access {
  const under = (prefix: string) => path === prefix || path.startsWith(`${prefix}/`);
  if (path === '/v1/ledger/version') return 'public';
  if (path === '/v1/me' || path === '/v1/pools') return 'authenticated';
  if (under('/v1/admin/onboardings')) return 'OPERATOR';
  if (under('/v1/onboardings')) return 'TRADER';
  return 'deny';
}

function deny(request: FastifyRequest, reply: FastifyReply): FastifyReply {
  return request.caller ? sendProblem(reply, 403, FORBIDDEN) : sendProblem(reply, 401, TOKEN_REQUIRED);
}

/** Returns the caller set by the authentication hook, or throws AccessDenied when absent. */
export function requireCaller(request: FastifyRequest): Caller {
  if (!request.caller) throw new AccessDenied();
  return request.caller;
}

/**
 * Installs token validation and route access checks using the account's stored role.
 * Unlisted routes are denied. Supplied bearer tokens are checked even on public routes.
 */
export function registerAuthentication(app: FastifyInstance, options: AuthenticationOptions): void {
  async function verify(token: string): Promise<JWTPayload | undefined> {
    try {
      const { payload } = await jwtVerify(token, options.keys, {
        issuer: options.issuer,
        audience: dexAudience,
        algorithms: ['RS256'],
        requiredClaims: ['sub', 'exp'],
        clockTolerance: 60,
      });
      return payload;
    } catch (error) {
      if (error instanceof errors.JOSEError && INVALID_TOKEN_CODES.has(error.code)) return undefined;
      throw error;
    }
  }

  app.decorateRequest('caller', null);
  app.addHook('onRequest', async (request, reply) => {
    const authorization = request.headers.authorization;
    if (authorization?.toLowerCase().startsWith('bearer')) {
      const token = BEARER.exec(authorization)?.groups?.token;
      const claims = token === undefined ? undefined : await verify(token);
      if (token === undefined || claims?.iss === undefined || typeof claims.sub !== 'string' || !claims.sub.trim()) {
        return deny(request, reply);
      }
      const name = typeof claims.name === 'string' ? claims.name : undefined;
      request.caller = { account: await options.authenticate(claims.iss, claims.sub, name), accessToken: token };
    }
    const access = accessRule(requestPath(request.url));
    if (access === 'public') return;
    if (request.caller && (access === 'authenticated' || access === request.caller.account.role)) return;
    return deny(request, reply);
  });
  app.setNotFoundHandler(deny);
}
