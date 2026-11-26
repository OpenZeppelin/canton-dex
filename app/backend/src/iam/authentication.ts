import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { errors, jwtVerify, type JWTPayload, type JWTVerifyGetKey } from 'jose';
import type { Role } from '@canton-dex/shared';
import { dexAudience } from '../platform/config.js';
import type { Db } from '../platform/database.js';
import { AccessDenied, FORBIDDEN, sendProblem } from '../platform/errors.js';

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
export type RouteAccess = 'authenticated' | Role;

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

/**
 * Loads the account for a validated token, creating it as a TRADER on first use. Roles come from
 * the database; token claims cannot change them. Concurrent first requests create one account.
 */
export async function findOrCreateAccount(
  db: Db,
  issuer: string,
  subject: string,
  displayName: string | undefined,
): Promise<Account> {
  await db
    .insertInto('accounts')
    .values({
      id: randomUUID(),
      issuer,
      subject,
      display_name: displayName?.trim() ? displayName : subject,
      role: 'TRADER',
    })
    .onConflict((conflict) => conflict.columns(['issuer', 'subject']).doNothing())
    .execute();
  return db
    .selectFrom('accounts')
    .select(['id', 'issuer', 'subject', 'display_name as displayName', 'role'])
    .where('issuer', '=', issuer)
    .where('subject', '=', subject)
    .executeTakeFirstOrThrow();
}

/** Reads the account's party binding, or null when unbound. The account must exist. */
export async function accountParty(db: Db, accountId: string): Promise<string | null> {
  const { partyId } = await db
    .selectFrom('accounts')
    .select('party_id as partyId')
    .where('id', '=', accountId)
    .executeTakeFirstOrThrow();
  return partyId;
}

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

function deny(request: FastifyRequest, reply: FastifyReply): FastifyReply {
  return request.caller
    ? sendProblem(reply, 403, FORBIDDEN)
    : sendProblem(reply, 401, 'A valid access token is required');
}

/** Returns the caller set by the authentication hook. Every listed route has one. */
export function requireCaller(request: FastifyRequest): Caller {
  if (!request.caller) throw new AccessDenied();
  return request.caller;
}

/** Installs token validation and checks each route's declared `access` against the account's stored role. */
export function registerAuthentication(app: FastifyInstance, options: AuthenticationOptions): void {
  async function verifiedClaims(token: string): Promise<JWTPayload | undefined> {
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
      const claims = token === undefined ? undefined : await verifiedClaims(token);
      // jose checks that `sub` is present, not that it is text.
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
