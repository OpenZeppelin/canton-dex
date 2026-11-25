import type { FastifyInstance } from 'fastify';
import { getLedgerVersion } from '../canton/version.js';

/**
 * Registers GET /v1/ledger/version, the public, uncached version check.
 * Participant failures return 503 without exposing the underlying error.
 */
export function registerLedgerRoutes(app: FastifyInstance) {
  app.get('/v1/ledger/version', async (request, reply) => {
    reply.header('cache-control', 'no-store');
    try {
      return { version: await getLedgerVersion() };
    } catch (err) {
      request.log.warn({ err }, 'Ledger version unavailable');
      return reply.code(503).send({ message: 'Ledger version unavailable' });
    }
  });
}
