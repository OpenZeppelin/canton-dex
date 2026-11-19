import Fastify from 'fastify';
import { registerLedgerRoutes } from '../ledger/routes.js';

export const app = Fastify();
registerLedgerRoutes(app);
// TODO: Register pool routes.
