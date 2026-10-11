import { describe, expect, it } from 'vitest';
import { createDexClient } from '../../client.js';
import { BALANCES, FAUCET_PREPARATION, jsonResponse, recordFetch } from '../../test-support.js';
import type { FaucetResult, PrepareFaucetClaimInput } from '../../types/token.js';

const BASE = 'https://venue.example.com';
const SIGNATURE = 'MEQCIBEiM0RVZneImaq7zN3u/wACIDNEVWZ3iJmqu8zd7v8AESIz';
const CLAIM: PrepareFaucetClaimInput = {
  amounts: FAUCET_PREPARATION.amounts.map(({ instrument, amount }) => ({ instrument, amount })),
};
const AVAILABLE: FaucetResult = {
  status: 'AVAILABLE',
  claimId: null,
  preparationId: null,
  amounts: [],
  tokens: FAUCET_PREPARATION.amounts.map(({ instrument, symbol, decimals }) => ({
    ...instrument,
    symbol,
    decimals,
  })),
  updateId: null,
  errorCode: null,
  error: null,
};

function clientWith(body: unknown, status = 200) {
  const recorder = recordFetch(() => jsonResponse(status, body));
  const client = createDexClient({
    baseUrl: BASE,
    getAccessToken: () => 'token',
    fetchImpl: recorder.fetchImpl,
  });
  return { client, calls: recorder.calls };
}

describe('balances', () => {
  it('reads the caller’s own holdings, with locked funds kept apart from available', async () => {
    const { client, calls } = clientWith(BALANCES);

    const held = await client.tokens.balances();

    expect(calls[0]?.method).toBe('GET');
    expect(calls[0]?.url).toBe(`${BASE}/v1/balances`);
    const usdc = held.balances.find((balance) => balance.symbol === 'USDC');
    expect(usdc).toEqual({
      instrument: { admin: 'issuer::1220iss', id: 'USDC' },
      symbol: 'USDC',
      decimals: 6,
      available: '9500',
      locked: '500',
      total: '10000',
    });
    expect(held.asOfOffset).toBe(4821);
  });
});

describe('the development faucet', () => {
  it('reads the claim’s standing without asking for anything', async () => {
    const { client, calls } = clientWith(AVAILABLE);

    const result = await client.tokens.faucetStatus();

    expect(calls[0]?.method).toBe('GET');
    expect(calls[0]?.url).toBe(`${BASE}/v1/dev/faucet`);
    expect(result.status).toBe('AVAILABLE');
    expect(result.tokens).toEqual(AVAILABLE.tokens);
  });

  it('reads a specific preparation with its query encoded and request signal preserved', async () => {
    const { client, calls } = clientWith({
      ...AVAILABLE,
      status: 'COMPLETED',
      claimId: 'claim-1',
      preparationId: 'preparation / 1',
      amounts: FAUCET_PREPARATION.amounts,
      updateId: 'update-1',
    } satisfies FaucetResult);
    const controller = new AbortController();

    const result = await client.tokens.faucetStatus(
      { preparationId: 'preparation / 1' },
      { signal: controller.signal },
    );

    expect(calls[0]?.url).toBe(`${BASE}/v1/dev/faucet?preparationId=preparation+%2F+1`);
    expect(calls[0]?.signal).toBe(controller.signal);
    expect(result.claimId).toBe('claim-1');
    expect(result.amounts).toEqual(FAUCET_PREPARATION.amounts);
  });

  it('prepares the requested amounts, and returns the exact amounts the wallet will sign', async () => {
    const { client, calls } = clientWith(FAUCET_PREPARATION);

    const prepared = await client.tokens.prepareFaucetClaim(CLAIM);

    expect(calls[0]?.method).toBe('POST');
    expect(calls[0]?.url).toBe(`${BASE}/v1/dev/faucet/prepare`);
    expect(JSON.parse(calls[0]!.body!)).toEqual(CLAIM);
    expect(calls[0]?.headers['content-type']).toBe('application/json');
    expect(prepared.amounts.map((amount) => `${amount.amount} ${amount.symbol}`)).toEqual(['10000 USDC', '0.1 BTC']);
    expect(prepared.hashEncoding).toBe('base64');
  });

  it('sends another claim with independently chosen amounts', async () => {
    const { client, calls } = clientWith(FAUCET_PREPARATION);
    const custom: PrepareFaucetClaimInput = {
      amounts: [{ instrument: CLAIM.amounts[0]!.instrument, amount: '25.125' }],
    };

    await client.tokens.prepareFaucetClaim(CLAIM);
    await client.tokens.prepareFaucetClaim(custom);

    expect(calls).toHaveLength(2);
    expect(JSON.parse(calls[1]!.body!)).toEqual(custom);
  });

  it('omits the body when requesting the deployment default amounts', async () => {
    const { client, calls } = clientWith(FAUCET_PREPARATION);

    await client.tokens.prepareFaucetClaim();

    expect(calls[0]?.body).toBeUndefined();
    expect(calls[0]?.headers['content-type']).toBeUndefined();
  });

  it('submits the signature the wallet produced, and nothing about the key', async () => {
    const { client, calls } = clientWith({
      ...AVAILABLE,
      status: 'SUBMITTING',
      claimId: 'claim-1',
      preparationId: FAUCET_PREPARATION.preparationId,
      amounts: FAUCET_PREPARATION.amounts,
    } satisfies FaucetResult);

    const result = await client.tokens.submitFaucetClaim({
      preparationId: FAUCET_PREPARATION.preparationId,
      signature: SIGNATURE,
    });

    expect(calls[0]?.url).toBe(`${BASE}/v1/dev/faucet/submit`);
    expect(JSON.parse(calls[0]!.body!)).toEqual({
      preparationId: FAUCET_PREPARATION.preparationId,
      signature: SIGNATURE,
    });
    expect(result.status).toBe('SUBMITTING');
  });
});
