import { describe, expect, it, vi } from 'vitest';
import { DexClientError } from './client.js';
import { createClientAnswering, createJsonResponse } from './test-support.js';

const TOKEN = 'header.payload.signature';
const APPLICATION = { legalName: 'Acme', countryCode: 'PT', documents: [] };

function createUnreadableResponse(status: number) {
  const response = new Response(null, { status });
  response.text = () => Promise.reject(new TypeError('The connection dropped'));
  return response;
}

describe('request destination, credentials and body', () => {
  it.each([
    ['https://venue.example.com', 'https://venue.example.com/v1/me'],
    ['https://venue.example.com/dex/', 'https://venue.example.com/dex/v1/me'],
    ['/api', '/api/v1/me'],
    ['', '/v1/me'],
  ])('joins %j without changing its origin or prefix', async (baseUrl, expected) => {
    const { client, calls } = createClientAnswering(() => createJsonResponse(200, {}), { baseUrl });
    await client.loadProfile();
    expect(calls[0]?.url).toBe(expected);
  });

  it.each(['GET', 'POST'] as const)('sends only explicit headers and body on %s', async (method) => {
    const { client, calls } = createClientAnswering(() => createJsonResponse(200, {}), {
      loadAccessToken: () => TOKEN,
    });
    const signal = new AbortController().signal;
    await (method === 'GET'
      ? client.loadProfile({ signal })
      : client.onboarding.submitApplication(APPLICATION, { signal }));
    expect(calls).toEqual([
      {
        url: `https://venue.example.com/v1/${method === 'GET' ? 'me' : 'onboardings'}`,
        method,
        body: method === 'GET' ? undefined : JSON.stringify(APPLICATION),
        headers: {
          accept: 'application/json, application/problem+json',
          authorization: `Bearer ${TOKEN}`,
          ...(method === 'GET' ? {} : { 'content-type': 'application/json' }),
        },
        credentials: 'omit',
        redirect: 'error',
        signal,
      },
    ]);
  });

  it.each<[string, () => string | null]>([
    ['returns null', () => null],
    ['returns a blank token', () => '   '],
  ])('reports authentication without sending when the token provider %s', async (_name, loadAccessToken) => {
    const { client, calls } = createClientAnswering(() => createJsonResponse(200, {}), { loadAccessToken });
    await expect(client.loadProfile()).rejects.toMatchObject({ kind: 'authentication' });
    expect(calls).toHaveLength(0);
  });

  it('reports a network failure without sending when the token provider cannot refresh the token', async () => {
    const cause = new Error('Failed to fetch');
    const { client, calls } = createClientAnswering(() => createJsonResponse(200, {}), {
      loadAccessToken: () => Promise.reject(cause),
    });
    await expect(client.loadProfile()).rejects.toMatchObject({
      kind: 'network',
      message: 'Could not refresh the access token',
      cause,
    });
    expect(calls).toHaveLength(0);
  });
});

describe('response failures', () => {
  it('keeps the recognized Problem Details fields without adding request credentials', async () => {
    const problem = {
      title: 'Conflict',
      status: 409,
      detail: 'This application already has a different review',
      code: 'REVIEW_CONFLICT',
    };
    const { client, calls } = createClientAnswering(
      () =>
        createJsonResponse(
          409,
          { ...problem, type: 'about:blank', code: problem.code, extra: 1 },
          'application/problem+json',
        ),
      { loadAccessToken: () => TOKEN },
    );
    const error: unknown = await client.onboarding.submitApplication(APPLICATION).catch((failure: unknown) => failure);
    expect(error).toBeInstanceOf(DexClientError);
    expect(error).toMatchObject({ kind: 'http', status: 409, problem, message: `HTTP 409: ${problem.detail}` });
    expect(JSON.stringify(error)).not.toContain(TOKEN);
    expect(calls).toHaveLength(1);
  });

  it.each([
    [401, () => new Response('<html>gateway</html>', { status: 401 })],
    [403, () => createJsonResponse(403, null)],
    [404, () => new Response('', { status: 404 })],
    [500, () => new Response('{"detail":', { status: 500 })],
    [503, () => createUnreadableResponse(503)],
  ] as const)('preserves HTTP %i even without a usable problem body', async (status, reply) => {
    const { client } = createClientAnswering(reply);
    await expect(client.onboarding.loadOwnOnboarding()).rejects.toMatchObject({
      kind: 'http',
      status,
      problem: undefined,
      message: `HTTP ${String(status)}`,
    });
  });

  it.each([
    ['empty', () => new Response('')],
    ['HTML', () => new Response('<html>ok</html>')],
    ['malformed JSON', () => new Response('{"id":')],
    ['a primitive', () => createJsonResponse(200, 'ok')],
    ['no content', () => new Response(null, { status: 204 })],
    ['unreadable', () => createUnreadableResponse(200)],
  ] as const)('rejects a successful response whose body is %s', async (_name, reply) => {
    const { client } = createClientAnswering(reply);
    await expect(client.loadProfile()).rejects.toMatchObject({ kind: 'response' });
  });

  it.each(['GET', 'POST'] as const)('reports a network failure without retrying %s', async (method) => {
    const cause = new TypeError('Failed to fetch');
    const { client, calls } = createClientAnswering(() => Promise.reject(cause));
    await expect(
      method === 'GET' ? client.loadProfile() : client.onboarding.submitApplication(APPLICATION),
    ).rejects.toMatchObject({
      kind: 'network',
      status: undefined,
      cause,
    });
    expect(calls).toHaveLength(1);
  });
});

describe('cancellation', () => {
  const reason = new Error('Caller left');

  it('preserves an existing abort without invoking auth or fetch', async () => {
    const loadAccessToken = vi.fn(() => TOKEN);
    const { client, calls } = createClientAnswering(() => createJsonResponse(200, {}), { loadAccessToken });
    await expect(client.loadProfile({ signal: AbortSignal.abort(reason) })).rejects.toBe(reason);
    expect(loadAccessToken).not.toHaveBeenCalled();
    expect(calls).toHaveLength(0);
  });

  it.each([
    ['returns a token', () => Promise.resolve(TOKEN)],
    ['returns no token', () => Promise.resolve(null)],
    ['rejects', () => Promise.reject(new Error('Session expired'))],
  ] as const)('preserves the abort when the token provider %s', async (_name, answer) => {
    const controller = new AbortController();
    const { client, calls } = createClientAnswering(() => createJsonResponse(200, {}), {
      loadAccessToken: () => {
        controller.abort(reason);
        return answer();
      },
    });
    await expect(client.loadProfile({ signal: controller.signal })).rejects.toBe(reason);
    expect(calls).toHaveLength(0);
  });

  it.each(['fetch', 'body'] as const)('preserves the abort over a %s read failure', async (stage) => {
    const controller = new AbortController();
    const fail = () => {
      controller.abort(reason);
      return Promise.reject(new TypeError('Connection dropped'));
    };
    const { client, calls } = createClientAnswering(() => {
      if (stage === 'fetch') return fail();
      const response = new Response('{}');
      response.text = fail;
      return response;
    });
    await expect(client.loadProfile({ signal: controller.signal })).rejects.toBe(reason);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.signal).toBe(controller.signal);
  });
});

describe('problem details', () => {
  it.each([
    [400, 'INVALID_REQUEST', 'body/legalName must NOT have more than 120 characters'],
    [401, undefined, 'A valid access token is required'],
    [403, undefined, 'This account cannot perform that operation'],
    [404, undefined, 'Resource not found'],
    [409, 'PARTY_ALREADY_EXISTS', 'This party is already registered on the synchronizer'],
    [500, undefined, 'The request could not be completed'],
    [503, 'PARTY_ALLOCATION_UNCONFIRMED', 'The participant has not confirmed this party'],
  ] as const)('exposes the status, code and detail of HTTP %i', async (status, code, detail) => {
    const { client, calls } = createClientAnswering(() =>
      createJsonResponse(status, { status, detail, ...(code ? { code } : {}) }, 'application/problem+json'),
    );
    const error: unknown = await client.onboarding.submitApplication(APPLICATION).catch((failure: unknown) => failure);
    expect(error).toBeInstanceOf(DexClientError);
    expect(error).toMatchObject({ kind: 'http', status, message: `HTTP ${String(status)}: ${detail}` });
    expect((error as DexClientError).problem).toEqual({ status, detail, ...(code ? { code } : {}) });
    // A failed POST is never repeated: the caller decides.
    expect(calls).toHaveLength(1);
  });

  it('describes the failure with the title when the problem has no detail', async () => {
    const { client } = createClientAnswering(() => createJsonResponse(404, { title: 'Not Found', status: 404 }));
    await expect(client.loadProfile()).rejects.toMatchObject({
      message: 'HTTP 404: Not Found',
      problem: { title: 'Not Found' },
    });
  });

  it.each([
    ['fields of the wrong type', { title: 5, detail: ['leaked'], code: null, status: '409' }],
    ['an array', [{ detail: 'not a problem' }]],
    ['a string', 'Conflict'],
    ['an empty object', {}],
  ])('ignores a problem body made of %s', async (_name, body) => {
    const { client } = createClientAnswering(() => createJsonResponse(409, body));
    await expect(client.loadProfile()).rejects.toMatchObject({
      kind: 'http',
      status: 409,
      problem: undefined,
      message: 'HTTP 409',
    });
  });

  it('keeps the well-typed fields of a partly malformed problem', async () => {
    const { client } = createClientAnswering(() =>
      createJsonResponse(400, { detail: 7, code: 'INVALID_REQUEST', status: 400 }),
    );
    const error: unknown = await client.loadProfile().catch((failure: unknown) => failure);
    expect((error as DexClientError).problem).toEqual({ code: 'INVALID_REQUEST', status: 400 });
    expect((error as DexClientError).message).toBe('HTTP 400');
  });
});

describe('token provider and base URL corner cases', () => {
  it('reports authentication for an empty token', async () => {
    const { client, calls } = createClientAnswering(() => createJsonResponse(200, {}), { loadAccessToken: () => '' });
    await expect(client.loadProfile()).rejects.toMatchObject({
      kind: 'authentication',
      message: 'No access token is available',
    });
    expect(calls).toHaveLength(0);
  });

  it('reports a network failure when the token provider throws synchronously', async () => {
    const cause = new Error('Keycloak is not initialised');
    const { client, calls } = createClientAnswering(() => createJsonResponse(200, {}), {
      loadAccessToken: () => {
        throw cause;
      },
    });
    await expect(client.loadProfile()).rejects.toMatchObject({ kind: 'network', cause });
    expect(calls).toHaveLength(0);
  });

  it('reads the token again for every request', async () => {
    const loadAccessToken = vi.fn<() => string>().mockReturnValueOnce('first').mockReturnValueOnce('second');
    const { client, calls } = createClientAnswering(() => createJsonResponse(200, {}), { loadAccessToken });
    await client.loadProfile();
    await client.loadProfile();
    expect(calls.map((call) => call.headers.authorization)).toEqual(['Bearer first', 'Bearer second']);
  });

  it.each([
    ['  /api//  ', '/api/v1/me'],
    ['https://venue.example.com///', 'https://venue.example.com/v1/me'],
    ['/', '/v1/me'],
  ])('trims whitespace and trailing slashes from %j', async (baseUrl, expected) => {
    const { client, calls } = createClientAnswering(() => createJsonResponse(200, {}), { baseUrl });
    await client.loadProfile();
    expect(calls[0]?.url).toBe(expected);
  });
});

describe('successful bodies', () => {
  it.each([
    ['an object', { accountId: 'a' }],
    ['an array', [{ poolId: 'p', name: 'BASE/QUOTE' }]],
    ['an empty array', []],
  ])('returns %s unchanged', async (_name, body) => {
    const { client } = createClientAnswering(() => createJsonResponse(200, body));
    await expect(client.loadProfile()).resolves.toEqual(body);
  });

  it.each([
    ['a number', 0],
    ['a boolean', false],
    ['an empty string', ''],
  ])('rejects %s as a response', async (_name, body) => {
    const { client } = createClientAnswering(() => createJsonResponse(200, body));
    await expect(client.loadProfile()).rejects.toMatchObject({ kind: 'response' });
    await expect(client.onboarding.loadOwnOnboarding()).rejects.toMatchObject({ kind: 'response' });
  });

  it('accepts any 2xx status', async () => {
    const { client } = createClientAnswering(() => createJsonResponse(201, { id: 'created' }));
    await expect(client.onboarding.submitApplication(APPLICATION)).resolves.toEqual({ id: 'created' });
  });
});
