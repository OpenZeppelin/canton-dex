import { existsSync } from 'node:fs';
import { loadEnvFile } from 'node:process';

const DEFAULT_BACKEND_HOST = '127.0.0.1';

for (const file of ['.env.local', '.env', '.env.example']) {
  const path = new URL(`../../../${file}`, import.meta.url);
  if (existsSync(path)) loadEnvFile(path);
}

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

function port(name: string): number {
  const value = Number(required(name));
  if (!Number.isInteger(value) || value < 0 || value > 65535) {
    throw new Error(`${name} must be a port number between 0 and 65535`);
  }
  return value;
}

export const backendHost = process.env.BACKEND_HOST || DEFAULT_BACKEND_HOST;
export const backendPort = port('BACKEND_INTERNAL_PORT');
export const ledgerApiUrl = process.env.DEX_LEDGER_API_URL ??
  `http://127.0.0.1:${String(port('APP_PROVIDER_LEDGER_PORT'))}`;
