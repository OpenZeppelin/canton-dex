import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { expect, test } from 'vitest';

test('the compiled API listens and returns 404 for an unregistered route', async () => {
  const server = spawn(process.execPath, ['dist/main.js'], {
    env: { ...process.env, BACKEND_INTERNAL_PORT: '0' },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const output = createInterface({ input: server.stdout });
  const closed = once(server, 'close');
  try {
    const { value: address } = await output[Symbol.asyncIterator]().next();
    expect(typeof address).toBe('string');
    const response = await fetch(new URL('/unregistered', String(address)));
    expect(response.status).toBe(404);
  } finally {
    output.close();
    server.kill();
    await closed;
  }
});
