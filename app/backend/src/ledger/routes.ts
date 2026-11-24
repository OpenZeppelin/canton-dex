import type { FastifyInstance } from 'fastify';
import { getLedgerVersion } from '../canton/version.js';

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
