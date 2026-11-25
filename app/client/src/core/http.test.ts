import { describe, expect, it, vi } from 'vitest';
import { DexClientError } from '../errors.js';
import { jsonResponse, recordFetch } from '../test-support.js';
import { createSend } from './http.js';

const TOKEN = 'header.payload.signature';

function sendWith(
  reply: () => Response | Promise<Response>,
  overrides: Partial<Parameters<typeof createSend>[0]> = {},
) {
  const { calls, fetchImpl } = recordFetch(reply);
  return {
    calls,
    send: createSend({ baseUrl: 'https://venue.example.com', getAccessToken: () => TOKEN, fetchImpl, ...overrides }),
  };
}

function unreadableResponse(status: number) {
  const response = new Response(null, { status });
  response.text = () => Promise.reject(new TypeError('The connection dropped'));
  return response;
}

describe('request destination', () => {
  it.each([
    ['https://venue.example.com', 'https://venue.example.com/x'],
    ['https://venue.example.com/dex/', 'https://venue.example.com/dex/x'],
    ['/api', '/api/x'],
    ['/', '/x'],
    ['', '/x'],
  ])('joins %j without changing its origin or prefix', async (baseUrl, expected) => {
    const { send, calls } = sendWith(() => jsonResponse(200, {}), { baseUrl });
    await send({ method: 'GET', path: '/x', query: {} });
    expect(calls[0]?.url).toBe(expected);
  });

  it.each([
    'venue.example.com:8080', '//venue.example.com', '///venue.example.com',
    '/\\unexpected.test', '/api/\\unexpected.test', '/api\nx', '/api\tx',
    'https://', 'https://venue.example.com/dex?tenant=a', '/api#section',
  ])('rejects unsafe base %j at construction, before any request can send credentials', (baseUrl) => {
    const getAccessToken = vi.fn(() => TOKEN);
    const { calls, fetchImpl } = recordFetch(() => jsonResponse(200, {}));
    expect(() => createSend({ baseUrl, getAccessToken, fetchImpl })).toThrow(TypeError);
    expect(getAccessToken).not.toHaveBeenCalled();
    expect(calls).toHaveLength(0);
  });

  it('requires an injected fetch when the runtime has none', () => {
    vi.stubGlobal('fetch', undefined);
    try {
      expect(() => createSend({ baseUrl: '/api', getAccessToken: () => TOKEN })).toThrow(TypeError);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('encodes query values, stringifies numbers, and omits undefined values', async () => {
    const { send, calls } = sendWith(() => jsonResponse(200, []));
    await send({ method: 'GET', path: '/x', query: { pool: 'a&status=active', limit: 25, status: undefined } });
    expect(calls[0]?.url).toBe('https://venue.example.com/x?pool=a%26status%3Dactive&limit=25');
  });
});

describe('request credentials and body', () => {
  it.each([undefined, { legalName: 'Acme' }])('sends only explicit headers and body for %j', async (body) => {
    const { send, calls } = sendWith(() => jsonResponse(200, {}));
    const signal = new AbortController().signal;
    await send({ method: 'POST', path: '/x', body }, { signal });
    expect(calls).toEqual([{
      url: 'https://venue.example.com/x', method: 'POST', body: JSON.stringify(body),
      headers: {
        accept: 'application/json, application/problem+json', authorization: `Bearer ${TOKEN}`,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      credentials: 'omit', redirect: 'error', signal,
    }]);
  });

  const expired = new Error('Session expired');
  it.each<[string, () => string | null | Promise<string>, Error | undefined]>([
    ['returns null', () => null, undefined],
    ['returns a blank token', () => '   ', undefined],
    ['fails', () => Promise.reject(expired), expired],
  ])('reports authentication without sending when the token provider %s', async (_name, getAccessToken, cause) => {
    const { send, calls } = sendWith(() => jsonResponse(200, {}), { getAccessToken });
    await expect(send({ method: 'GET', path: '/x' })).rejects.toMatchObject({ kind: 'authentication', cause });
    expect(calls).toHaveLength(0);
  });
});

describe('response failures', () => {
  it('preserves Problem Details and validation fields without adding request credentials', async () => {
    const problem = {
      type: 'about:blank', title: 'Conflict', status: 409,
      detail: 'This application already has a different review', instance: '/x',
      code: 'REVIEW_CONFLICT', field: 'decision',
    };
    const { send, calls } = sendWith(() => jsonResponse(409, problem, 'application/problem+json'));
    const error: unknown = await send({ method: 'POST', path: '/x', body: {} }).catch((failure: unknown) => failure);
    expect(error).toBeInstanceOf(DexClientError);
    expect(error).toMatchObject({ kind: 'http', status: 409, problem, message: `HTTP 409: ${problem.detail}` });
    expect(JSON.stringify(error)).not.toContain(TOKEN);
    expect(calls).toHaveLength(1);
  });

  it.each([
    [401, () => new Response('<html>gateway</html>', { status: 401 })],
    [403, () => jsonResponse(403, null)],
    [404, () => new Response('', { status: 404 })],
    [500, () => new Response('{"detail":', { status: 500 })],
    [503, () => unreadableResponse(503)],
  ] as const)('preserves HTTP %i even without a usable problem body', async (status, reply) => {
    const { send } = sendWith(reply);
    await expect(send({ method: 'GET', path: '/x', nullable: true, empty: true })).rejects.toMatchObject({
      kind: 'http', status, problem: undefined, message: `HTTP ${String(status)}`,
    });
  });

  it.each([
    ['empty', () => new Response('')],
    ['HTML', () => new Response('<html>ok</html>')],
    ['malformed JSON', () => new Response('{"id":')],
    ['a primitive', () => jsonResponse(200, 'ok')],
    ['unreadable', () => unreadableResponse(200)],
  ] as const)('rejects a successful response whose body is %s', async (_name, reply) => {
    const { send } = sendWith(reply);
    await expect(send({ method: 'GET', path: '/x' })).rejects.toMatchObject({ kind: 'response' });
  });

  it('accepts no content only when the route explicitly permits it', async () => {
    const { send } = sendWith(() => new Response(null, { status: 204 }));
    await expect(send({ method: 'GET', path: '/x' })).rejects.toMatchObject({ kind: 'response' });
    await expect(send({ method: 'PUT', path: '/x', empty: true })).resolves.toBeUndefined();
  });

  it.each(['GET', 'POST'] as const)('reports a network failure without retrying %s', async (method) => {
    const cause = new TypeError('Failed to fetch');
    const { send, calls } = sendWith(() => Promise.reject(cause));
    await expect(send({ method, path: '/x', body: method === 'POST' ? {} : undefined })).rejects.toMatchObject({
      kind: 'network', status: undefined, cause,
    });
    expect(calls).toHaveLength(1);
  });
});

describe('cancellation', () => {
  const reason = new Error('Caller left');

  it('preserves an existing abort without invoking auth or fetch', async () => {
    const getAccessToken = vi.fn(() => TOKEN);
    const { send, calls } = sendWith(() => jsonResponse(200, {}), { getAccessToken });
    await expect(send({ method: 'GET', path: '/x' }, { signal: AbortSignal.abort(reason) })).rejects.toBe(reason);
    expect(getAccessToken).not.toHaveBeenCalled();
    expect(calls).toHaveLength(0);
  });

  it.each([
    ['returns a token', () => Promise.resolve(TOKEN)],
    ['returns no token', () => Promise.resolve(null)],
    ['rejects', () => Promise.reject(new Error('Session expired'))],
  ] as const)('preserves the abort when the token provider %s', async (_name, answer) => {
    const controller = new AbortController();
    const { send, calls } = sendWith(() => jsonResponse(200, {}), {
      getAccessToken: () => { controller.abort(reason); return answer(); },
    });
    await expect(send({ method: 'GET', path: '/x' }, { signal: controller.signal })).rejects.toBe(reason);
    expect(calls).toHaveLength(0);
  });

  it.each(['fetch', 'body'] as const)('preserves the abort over a %s read failure', async (stage) => {
    const controller = new AbortController();
    const fail = () => { controller.abort(reason); return Promise.reject(new TypeError('Connection dropped')); };
    const { send, calls } = sendWith(() => {
      if (stage === 'fetch') return fail();
      const response = new Response('{}');
      response.text = fail;
      return response;
    });
    await expect(send({ method: 'GET', path: '/x' }, { signal: controller.signal })).rejects.toBe(reason);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.signal).toBe(controller.signal);
  });
});
