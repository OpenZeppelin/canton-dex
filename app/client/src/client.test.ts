import { expect, it, vi } from 'vitest';
import { createDexClient } from '@canton-dex/client';
import { createJsonResponse, recordFetch } from './test-support.js';

it('keeps refreshed trader tokens and operator credentials attached to their concurrent requests', async () => {
  let resolveFirst!: (token: string) => void;
  let resolveSecond!: (token: string) => void;
  const firstToken = new Promise<string>((resolve) => {
    resolveFirst = resolve;
  });
  const secondToken = new Promise<string>((resolve) => {
    resolveSecond = resolve;
  });
  const loadTraderToken = vi
    .fn<() => Promise<string>>()
    .mockReturnValueOnce(firstToken)
    .mockReturnValueOnce(secondToken)
    .mockResolvedValue('latest');
  const { calls, fetchImpl } = recordFetch(({ url, headers }) =>
    createJsonResponse(200, { url, auth: headers['authorization'] }),
  );
  const trader = createDexClient({ baseUrl: '/trader', loadAccessToken: loadTraderToken, fetchImpl });
  const operator = createDexClient({ baseUrl: '/operator', loadAccessToken: () => 'operator', fetchImpl });
  const createSentRequest = (url: string, token: string) => ({ url, auth: `Bearer ${token}` });

  const first = trader.loadProfile();
  const second = trader.loadProfile();
  expect(calls).toHaveLength(0);
  await expect(operator.loadProfile()).resolves.toEqual(createSentRequest('/operator/v1/me', 'operator'));
  resolveSecond('refreshed');
  await expect(second).resolves.toEqual(createSentRequest('/trader/v1/me', 'refreshed'));
  resolveFirst('original');
  await expect(first).resolves.toEqual(createSentRequest('/trader/v1/me', 'original'));
  await expect(trader.loadProfile()).resolves.toEqual(createSentRequest('/trader/v1/me', 'latest'));
  expect(loadTraderToken).toHaveBeenCalledTimes(3);
  expect(calls).toHaveLength(4);
});
