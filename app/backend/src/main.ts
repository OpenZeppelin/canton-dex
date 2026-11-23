import { backendHost, backendPort } from './platform/config.js';
import { app } from './platform/server.js';

const address = await app.listen({ host: backendHost, port: backendPort });
console.log(address);
