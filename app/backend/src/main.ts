import { backendPort } from './platform/config.js';
import { app } from './platform/server.js';

const address = await app.listen({ host: '0.0.0.0', port: backendPort });
console.log(address);
