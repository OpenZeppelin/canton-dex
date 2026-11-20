import { existsSync } from 'node:fs';
import { loadEnvFile } from 'node:process';

for (const file of ['.env.local', '.env', '.env.example']) {
  const path = new URL(`../../../${file}`, import.meta.url);
  if (existsSync(path)) loadEnvFile(path);
}

export const backendPort = Number(process.env.PORT ?? process.env.BACKEND_INTERNAL_PORT);
export const ledgerApiUrl = process.env.DEX_LEDGER_API_URL ??
  `http://127.0.0.1:${String(process.env.APP_PROVIDER_LEDGER_PORT)}`;
