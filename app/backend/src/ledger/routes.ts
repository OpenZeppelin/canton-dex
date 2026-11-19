import type { FastifyInstance } from 'fastify';
import { getLedgerVersion } from '../canton/version.js';

export function registerLedgerRoutes(app: FastifyInstance) {
  app.get('/v1/ledger/version', async (_request, reply) => {
    reply.header('cache-control', 'no-store');
    const version = await getLedgerVersion().catch(() => undefined);
    if (!version) return reply.code(503).send({ message: 'Ledger version unavailable' });
    return { version };
  });
}
