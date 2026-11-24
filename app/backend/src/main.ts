import { backendHost, backendPort } from './platform/config.js';
import { app } from './platform/server.js';

await app.listen({ host: backendHost, port: backendPort });
