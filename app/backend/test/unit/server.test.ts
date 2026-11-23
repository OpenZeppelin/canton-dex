import { format } from 'node:url';
import { expect, test, vi } from 'vitest';
import { backendHost, backendPort } from '../../src/platform/config.js';
import type * as server from '../../src/platform/server.js';

test('the compiled API responds on its configured host and port', async () => {
  const { app } = await vi.importActual<typeof server>('../../dist/platform/server.js');
  const instanceId = crypto.randomUUID();
  app.server.prependListener('request', (_request, response) => response.setHeader('x-test-instance', instanceId));
  try {
    await vi.importActual('../../dist/main.js');
    const port = backendPort || new URL(app.listeningOrigin).port;
    const url = format({ protocol: 'http', hostname: backendHost, port });
    const response = await fetch(url, { redirect: 'manual' });
    expect(response.headers.get('x-test-instance')).toBe(instanceId);
    expect(response.status).toBeLessThan(500);
  } finally {
    await app.close();
  }
});
