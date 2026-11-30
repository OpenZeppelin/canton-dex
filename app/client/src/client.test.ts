import { expect, it, vi } from 'vitest';
import { createDexClient } from '@canton-dex/client';
import { jsonResponse, recordFetch } from './test-support.js';

it('keeps refreshed trader tokens and operator credentials attached to their concurrent requests', async () => {
  let resolveFirst!: (token: string) => void;
  let resolveSecond!: (token: string) => void;
  const firstToken = new Promise<string>((resolve) => {
    resolveFirst = resolve;
  });
  const secondToken = new Promise<string>((resolve) => {
    resolveSecond = resolve;
  });
  const getTraderToken = vi
    .fn<() => Promise<string>>()
    .mockReturnValueOnce(firstToken)
    .mockReturnValueOnce(secondToken)
    .mockResolvedValue('latest');
  const { calls, fetchImpl } = recordFetch(({ url, headers }) =>
    jsonResponse(200, { url, auth: headers['authorization'] }),
  );
  const trader = createDexClient({ baseUrl: '/trader', getAccessToken: getTraderToken, fetchImpl });
  const operator = createDexClient({ baseUrl: '/operator', getAccessToken: () => 'operator', fetchImpl });
  const sent = (url: string, token: string) => ({ url, auth: `Bearer ${token}` });

  const first = trader.me();
  const second = trader.me();
  expect(calls).toHaveLength(0);
  await expect(operator.me()).resolves.toEqual(sent('/operator/v1/me', 'operator'));
  resolveSecond('refreshed');
  await expect(second).resolves.toEqual(sent('/trader/v1/me', 'refreshed'));
  resolveFirst('original');
  await expect(first).resolves.toEqual(sent('/trader/v1/me', 'original'));
  await expect(trader.me()).resolves.toEqual(sent('/trader/v1/me', 'latest'));
  expect(getTraderToken).toHaveBeenCalledTimes(3);
  expect(calls).toHaveLength(4);
});
