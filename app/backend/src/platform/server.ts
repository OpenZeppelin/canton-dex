import rateLimit from '@fastify/rate-limit';
import Fastify from 'fastify';
import { registerLedgerRoutes } from '../ledger/routes.js';

export const app = Fastify();
await app.register(rateLimit);
registerLedgerRoutes(app);
// TODO: Register pool routes.
