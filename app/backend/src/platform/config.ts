import { existsSync } from 'node:fs';
import { loadEnvFile } from 'node:process';

const DEFAULT_BACKEND_HOST = '127.0.0.1';

for (const file of ['.env.local', '.env', '.env.example']) {
  const path = new URL(`../../../${file}`, import.meta.url);
  if (existsSync(path)) loadEnvFile(path);
}

export const backendHost = process.env.BACKEND_HOST || DEFAULT_BACKEND_HOST;
export const backendPort = Number(process.env.BACKEND_INTERNAL_PORT);
export const ledgerApiUrl = process.env.DEX_LEDGER_API_URL ??
  `http://127.0.0.1:${String(process.env.APP_PROVIDER_LEDGER_PORT)}`;
