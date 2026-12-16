import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { errors, jwtVerify, type JWTPayload, type JWTVerifyGetKey } from 'jose';
import type { Role } from '@canton-dex/shared';
import { dexAudience } from '../platform/config.js';
import { AccessDenied, FORBIDDEN_MESSAGE, sendProblem } from '../platform/errors.js';

/** The DEX account for a token's issuer and subject. Its stored role controls access to routes. */
export interface Account {
  readonly id: string;
  readonly issuer: string;
  readonly subject: string;
  readonly displayName: string;
  readonly role: Role;
}

/** The verified token belongs to this request and is never stored with the account. */
export interface Caller {
  readonly account: Account;
  readonly accessToken: string;
}

/** Who may call a route. A route that declares nothing is denied to everyone. */
type RouteAccess = 'authenticated' | Role;

declare module 'fastify' {
  interface FastifyRequest {
    caller: Caller | null;
  }
  interface FastifyContextConfig {
    access?: RouteAccess;
  }
}

export interface AuthenticationOptions {
  readonly issuer: string;
  readonly keys: JWTVerifyGetKey;
  /** Loads or creates the account for verified claims and returns its stored role. */
  readonly findOrCreateAccount: (issuer: string, subject: string, displayName: string | undefined) => Promise<Account>;
}

const CLOCK_TOLERANCE_SECONDS = 60;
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

/** Sends 401 for an anonymous request or 403 when the caller lacks access. */
function deny(request: FastifyRequest, reply: FastifyReply): FastifyReply {
  return request.caller
    ? sendProblem(reply, 403, FORBIDDEN_MESSAGE)
    : sendProblem(reply, 401, 'A valid access token is required');
}

/** Returns the caller set by the authentication hook. Every listed route has one. */
export function requireCaller(request: FastifyRequest): Caller {
  if (!request.caller) throw new AccessDenied();
  return request.caller;
}

/** Installs token validation and checks each route's declared `access` against the account's stored role. */
export function registerAuthentication(app: FastifyInstance, options: AuthenticationOptions): void {
  /** Returns the verified claims, or undefined for an invalid token. Other errors reach the server's error handler. */
  async function loadVerifiedClaims(token: string): Promise<JWTPayload | undefined> {
    try {
      const { payload } = await jwtVerify(token, options.keys, {
        issuer: options.issuer,
        audience: dexAudience,
        algorithms: ['RS256'],
        requiredClaims: ['sub', 'exp'],
        clockTolerance: CLOCK_TOLERANCE_SECONDS,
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
      const claims = token === undefined ? undefined : await loadVerifiedClaims(token);
      // jose checks that the token has a subject. The account lookup needs a nonblank string.
      if (token === undefined || claims?.iss === undefined || typeof claims.sub !== 'string' || !claims.sub.trim()) {
        return deny(request, reply);
      }
      const displayName = typeof claims.name === 'string' ? claims.name : undefined;
      request.caller = {
        account: await options.findOrCreateAccount(claims.iss, claims.sub, displayName),
        accessToken: token,
      };
    }
    const { access } = request.routeOptions.config;
    if (request.caller && (access === 'authenticated' || access === request.caller.account.role)) return;
    return deny(request, reply);
  });
  app.setNotFoundHandler(deny);
}
