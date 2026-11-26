import { describe, expect, it, vi } from 'vitest';
import { DexClientError } from './client.js';
import { clientAnswering, jsonResponse } from './test-support.js';

const TOKEN = 'header.payload.signature';
const APPLICATION = { legalName: 'Acme', countryCode: 'PT', documents: [] };

function unreadableResponse(status: number) {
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
    const { client, calls } = clientAnswering(() => jsonResponse(200, {}), { baseUrl });
    await client.me();
    expect(calls[0]?.url).toBe(expected);
  });

  it.each(['GET', 'POST'] as const)('sends only explicit headers and body on %s', async (method) => {
    const { client, calls } = clientAnswering(() => jsonResponse(200, {}), { getAccessToken: () => TOKEN });
    const signal = new AbortController().signal;
    await (method === 'GET' ? client.me({ signal }) : client.onboarding.submitApplication(APPLICATION, { signal }));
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

  const expired = new Error('Session expired');
  it.each<[string, () => string | null | Promise<string>, Error | undefined]>([
    ['returns null', () => null, undefined],
    ['returns a blank token', () => '   ', undefined],
    ['fails', () => Promise.reject(expired), expired],
  ])('reports authentication without sending when the token provider %s', async (_name, getAccessToken, cause) => {
    const { client, calls } = clientAnswering(() => jsonResponse(200, {}), { getAccessToken });
    await expect(client.me()).rejects.toMatchObject({ kind: 'authentication', cause });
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
    const { client, calls } = clientAnswering(
      () =>
        jsonResponse(
          409,
          { ...problem, type: 'about:blank', code: problem.code, extra: 1 },
          'application/problem+json',
        ),
      { getAccessToken: () => TOKEN },
    );
    const error: unknown = await client.onboarding.submitApplication(APPLICATION).catch((failure: unknown) => failure);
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
    const { client } = clientAnswering(reply);
    await expect(client.onboarding.mine()).rejects.toMatchObject({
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
    ['a primitive', () => jsonResponse(200, 'ok')],
    ['no content', () => new Response(null, { status: 204 })],
    ['unreadable', () => unreadableResponse(200)],
  ] as const)('rejects a successful response whose body is %s', async (_name, reply) => {
    const { client } = clientAnswering(reply);
    await expect(client.me()).rejects.toMatchObject({ kind: 'response' });
  });

  it.each(['GET', 'POST'] as const)('reports a network failure without retrying %s', async (method) => {
    const cause = new TypeError('Failed to fetch');
    const { client, calls } = clientAnswering(() => Promise.reject(cause));
    await expect(
      method === 'GET' ? client.me() : client.onboarding.submitApplication(APPLICATION),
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
    const getAccessToken = vi.fn(() => TOKEN);
    const { client, calls } = clientAnswering(() => jsonResponse(200, {}), { getAccessToken });
    await expect(client.me({ signal: AbortSignal.abort(reason) })).rejects.toBe(reason);
    expect(getAccessToken).not.toHaveBeenCalled();
    expect(calls).toHaveLength(0);
  });

  it.each([
    ['returns a token', () => Promise.resolve(TOKEN)],
    ['returns no token', () => Promise.resolve(null)],
    ['rejects', () => Promise.reject(new Error('Session expired'))],
  ] as const)('preserves the abort when the token provider %s', async (_name, answer) => {
    const controller = new AbortController();
    const { client, calls } = clientAnswering(() => jsonResponse(200, {}), {
      getAccessToken: () => {
        controller.abort(reason);
        return answer();
      },
    });
    await expect(client.me({ signal: controller.signal })).rejects.toBe(reason);
    expect(calls).toHaveLength(0);
  });

  it.each(['fetch', 'body'] as const)('preserves the abort over a %s read failure', async (stage) => {
    const controller = new AbortController();
    const fail = () => {
      controller.abort(reason);
      return Promise.reject(new TypeError('Connection dropped'));
    };
    const { client, calls } = clientAnswering(() => {
      if (stage === 'fetch') return fail();
      const response = new Response('{}');
      response.text = fail;
      return response;
    });
    await expect(client.me({ signal: controller.signal })).rejects.toBe(reason);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.signal).toBe(controller.signal);
  });
});
