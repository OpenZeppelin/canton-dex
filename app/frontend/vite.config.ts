import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { existsSync, readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import { loadEnv } from 'vite';
import { defineConfig } from 'vitest/config';

export default defineConfig(({ mode }) => {
  const defaultsFile = '../.env.example';
  const env = {
    ...(existsSync(defaultsFile) ? parseEnv(readFileSync(defaultsFile, 'utf8')) : {}),
    ...loadEnv(mode, '..', [
      'FRONTEND_',
      'BACKEND_INTERNAL_PORT',
      'DEX_API_ORIGIN',
      'KEYCLOAK_',
      'WALLET_GATEWAY_PORT',
      'VITE_',
    ]),
  };
  return {
    define: {
      'import.meta.env.VITE_WALLET_GATEWAY_URL': JSON.stringify(
        env.VITE_WALLET_GATEWAY_URL ||
          (mode === 'development' ? `http://localhost:${String(env.WALLET_GATEWAY_PORT)}/api/v0/dapp` : ''),
      ),
      'import.meta.env.VITE_KEYCLOAK_URL': JSON.stringify(
        env.VITE_KEYCLOAK_URL || `http://keycloak.localhost:${String(env.KEYCLOAK_PORT)}`,
      ),
      'import.meta.env.VITE_KEYCLOAK_REALM': JSON.stringify(env.VITE_KEYCLOAK_REALM || env.KEYCLOAK_REALM),
      'import.meta.env.VITE_KEYCLOAK_CLIENT_ID': JSON.stringify(env.VITE_KEYCLOAK_CLIENT_ID || env.KEYCLOAK_CLIENT_ID),
    },
    plugins: [
      tailwindcss(),
      react(),
      {
        name: 'print-local-url',
        configureServer(server) {
          server.printUrls = () => {
            for (const local of server.resolvedUrls?.local ?? []) {
              const url = new URL(local);
              if (env.FRONTEND_PUBLISHED_PORT) url.port = env.FRONTEND_PUBLISHED_PORT;
              server.config.logger.info(`  Local: ${url.href}`);
            }
          };
        },
      },
    ],
    resolve: { tsconfigPaths: true },
    server: {
      port: Number(env.FRONTEND_INTERNAL_PORT),
      strictPort: true,
      proxy: {
        '^/api([/?]|$)': {
          target: env.DEX_API_ORIGIN ?? `http://127.0.0.1:${String(env.BACKEND_INTERNAL_PORT)}`,
          rewrite: (path) => path.replace(/^\/api/, ''),
        },
      },
    },
    test: {
      environment: 'jsdom',
      setupFiles: ['./src/test/setup.ts'],
      restoreMocks: true,
    },
  };
});
