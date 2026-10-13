import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const script = fileURLToPath(new URL('./healthcheck.sh', import.meta.url));

async function endpoint(t, respond) {
  const sockets = new Set();
  const requests = [];
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    socket.once('data', (request) => {
      requests.push(request.toString());
      respond(socket);
    });
  });
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    url: 'http://127.0.0.1:' + server.address().port + '/health?probe=1',
    sockets,
    requests,
    server,
  };
}

async function probe(url, seconds = '1') {
  const child = spawn('sh', [script, url, seconds], {
    // A local healthcheck must not be redirected through environment proxies.
    env: {
      ...process.env,
      http_proxy: 'http://127.0.0.1:1',
      HTTP_PROXY: 'http://127.0.0.1:1',
      ALL_PROXY: 'http://127.0.0.1:1',
      NO_PROXY: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', (data) => {
    output += data;
  });
  child.stderr.on('data', (data) => {
    output += data;
  });
  const [code, signal] = await once(child, 'close');
  assert.equal(signal, null, output);
  return code;
}

for (const status of [200, 204, 206, 299]) {
  test('accepts a complete ' + status + ' response without waiting for keep-alive', { timeout: 5000 }, async (t) => {
    const body = status === 204 ? '' : 'OK';
    const target = await endpoint(t, (socket) =>
      socket.write(
        'HTTP/1.1 ' + status + ' Test\r\nContent-Length: ' + body.length + '\r\nConnection: keep-alive\r\n\r\n' + body,
      ),
    );
    assert.equal(await probe(target.url), 0);
    assert.match(target.requests[0], /^GET \/health\?probe=1 HTTP\/1\.1/);
    assert.equal(target.requests.length, 1);
  });
}

for (const status of [302, 304, 400, 401, 500, 503]) {
  test('rejects ' + status + ' without following or retrying', { timeout: 5000 }, async (t) => {
    const target = await endpoint(t, (socket) =>
      socket.end('HTTP/1.1 ' + status + ' Test\r\nContent-Length: 0\r\nLocation: /other\r\n\r\n'),
    );
    assert.equal(await probe(target.url), 1);
    assert.equal(target.requests.length, 1);
  });
}

for (const [name, response] of [
  ['truncated content length', 'HTTP/1.1 200 OK\r\nContent-Length: 10\r\n\r\nOK'],
  ['truncated chunked body', 'HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n2\r\nOK\r\n'],
  ['empty socket', ''],
]) {
  test('rejects ' + name, { timeout: 5000 }, async (t) => {
    const target = await endpoint(t, (socket) => socket.end(response));
    assert.equal(await probe(target.url), 1);
  });
}

for (const [name, response] of [
  ['headers', ''],
  ['body', 'HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nO'],
]) {
  test('times out stalled ' + name + ' and closes the socket', { timeout: 5000 }, async (t) => {
    const target = await endpoint(t, (socket) => {
      if (response) socket.write(response);
    });
    assert.equal(await probe(target.url, '0.1'), 1);
    for (const socket of target.sockets) await once(socket, 'close');
    assert.equal(target.sockets.size, 0);
  });
}

test('rejects a refused connection', { timeout: 5000 }, async (t) => {
  const target = await endpoint(t, () => {});
  await new Promise((resolve) => target.server.close(resolve));
  assert.equal(await probe(target.url), 1);
});
