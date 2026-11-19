import { app } from './platform/server.js';

const address = await app.listen({ host: '0.0.0.0', port: Number(process.env.PORT ?? 8080) });
console.log(address);
