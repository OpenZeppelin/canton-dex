import react from '@vitejs/plugin-react';
import { loadEnv } from 'vite';
import { defineConfig } from 'vitest/config';

export default defineConfig(({ mode }) => ({
  plugins: [
    react(),
    {
      name: 'print-local-url',
      configureServer(server) {
        server.printUrls = () => {
          for (const url of server.resolvedUrls?.local ?? []) {
            server.config.logger.info(`  Local: ${url}`);
          }
        };
      },
    },
  ],
  resolve: { tsconfigPaths: true },
  server: {
    port: 5180,
    strictPort: true,
    proxy: {
      '/api': {
        target: loadEnv(mode, '.', 'DEX_API_ORIGIN').DEX_API_ORIGIN ?? 'http://127.0.0.1:8080',
        rewrite: (path) => path.replace(/^\/api/, ''),
      },
    },
  },
  test: {
    environment: 'jsdom',
  },
}));
