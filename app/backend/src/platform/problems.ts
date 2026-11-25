import { STATUS_CODES } from 'node:http';
import type { FastifyReply } from 'fastify';

export const TOKEN_REQUIRED = 'A valid access token is required';
export const FORBIDDEN = 'This account cannot perform that operation';
export const REQUEST_FAILED = 'The request could not be completed';

/** Sends `detail`, `status`, `title` and, when present, `code`. Omits an empty detail. */
export function sendProblem(reply: FastifyReply, status: number, detail: string, code?: string): FastifyReply {
  const body = {
    ...(detail === '' ? {} : { detail }),
    status,
    title: STATUS_CODES[status],
    ...(code === undefined ? {} : { code }),
  };
  return reply
    .code(status)
    .header('content-type', 'application/problem+json')
    .send(Buffer.from(JSON.stringify(body)));
}

/** Sends a JSON response with the supplied status; the caller owns body validation. */
export function sendJson(reply: FastifyReply, status: number, body: unknown): FastifyReply {
  return reply.code(status).type('application/json').send(body);
}
