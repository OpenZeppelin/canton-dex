import {
  createDexClient,
  type FaucetPreparation,
  type PrepareFaucetClaimInput,
  type RegisteredInstrument,
} from "@canton-dex/client";
import { setTimeout as delay } from "node:timers/promises";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPool } from "../../tools/actions/pools.js";
import {
  fundTrader,
  onboardTrader,
  type Trader,
} from "../../tools/actions/traders.js";
import { waitForStatus } from "../../tools/actions/wait.js";
import { createContext, type Context } from "../../tools/support/context.js";
import { expectAmount, units } from "../../tools/support/decimal.js";
import { record, text } from "../../tools/support/json.js";
import { TokenHolding } from "../../tools/support/ledger.js";
import { signature } from "../../tools/support/signing.js";

const TestTokenGrant =
  "#canton-dex-test-faucet:TestTokenFaucet.Faucet:TestTokenGrant";
const TestTokenReceipt =
  "#canton-dex-test-faucet:TestTokenFaucet.Faucet:TestTokenReceipt";

let ctx: Context;
let poolId: string;

beforeAll(async () => {
  ctx = await createContext();
  ({ poolId } = await createPool(ctx));
});
afterAll(async () => ctx?.close());

async function trader(): Promise<Trader> {
  return onboardTrader(ctx, { poolIds: [poolId] });
}

function requested(
  tokens: readonly RegisteredInstrument[],
  amounts: Readonly<Record<string, string>>,
): PrepareFaucetClaimInput {
  return {
    amounts: Object.entries(amounts).map(([symbol, amount]) => {
      const matches = tokens.filter((token) => token.symbol === symbol);
      expect(matches).toHaveLength(1);
      const token = matches[0]!;
      return { instrument: { admin: token.admin, id: token.id }, amount };
    }),
  };
}

function expectTerms(
  prepared: FaucetPreparation,
  input: PrepareFaucetClaimInput,
): void {
  expect(prepared.amounts).toHaveLength(input.amounts.length);
  for (const wanted of input.amounts) {
    const actual = prepared.amounts.find(
      (token) =>
        token.instrument.admin === wanted.instrument.admin &&
        token.instrument.id === wanted.instrument.id,
    );
    expect(actual).toBeDefined();
    expectAmount(actual!.amount, wanted.amount);
  }
}

async function expectFunds(
  owner: Trader,
  expected: Readonly<Record<string, string>>,
  holdings: number,
  receipts: number,
): Promise<void> {
  const balances = await owner.client.tokens.balances();
  const snapshot = await owner.ledger.snapshot(owner.partyId);
  for (const [symbol, amount] of Object.entries(expected)) {
    const balance = balances.balances.find((token) => token.symbol === symbol);
    expect(balance).toBeDefined();
    expectAmount(balance!.available, amount);
    expectAmount(balance!.locked, "0");
    expectAmount(balance!.total, amount);
    expect(snapshot.available.get(balance!.instrument.id) ?? 0n).toBe(
      units(amount),
    );
    expect(snapshot.locked.get(balance!.instrument.id) ?? 0n).toBe(0n);
  }
  expect(
    await owner.ledger.activeContracts(owner.partyId, TokenHolding),
  ).toHaveLength(holdings);
  expect(
    await owner.ledger.activeContracts(owner.partyId, TestTokenReceipt),
  ).toHaveLength(receipts);
  expect(
    await owner.ledger.activeContracts(owner.partyId, TestTokenGrant),
  ).toHaveLength(0);
}

async function completed(owner: Trader, preparationId: string) {
  return waitForStatus(
    () => owner.client.tokens.faucetStatus({ preparationId }),
    ["COMPLETED"],
    [],
    `faucet preparation ${preparationId}`,
  );
}

describe("Faucet claims", () => {
  it("keeps omitted amounts compatible with the configured funding bundle", async () => {
    const owner = await trader();
    const configured = await ctx.database.rows<{
      symbol: string;
      instrument_id: string;
      initial_claim_amount: string;
    }>(
      "SELECT symbol,instrument_id,initial_claim_amount FROM test_token_instruments",
    );
    const result = await fundTrader(owner);
    expect(result.amounts).toHaveLength(configured.length);
    for (const token of configured) {
      const granted = result.amounts.find(
        (item) => item.instrument.id === token.instrument_id,
      );
      expect(granted).toBeDefined();
      expectAmount(granted!.amount, token.initial_claim_amount);
    }
    await expectFunds(
      owner,
      Object.fromEntries(
        configured.map((token) => [token.symbol, token.initial_claim_amount]),
      ),
      configured.length,
      1,
    );
  });

  it("mints chosen amounts and allows another completed claim for the same party", async () => {
    const owner = await trader();
    const { tokens } = await owner.client.tokens.faucetStatus();
    const first = await fundTrader(
      owner,
      requested(tokens, {
        BTC: "2.12345678",
        ETH: "20.1234567890",
        USDC: "1000000.123456",
      }),
    );
    await expectFunds(
      owner,
      { BTC: "2.12345678", ETH: "20.123456789", USDC: "1000000.123456" },
      3,
      1,
    );

    const second = await fundTrader(
      owner,
      requested(tokens, { BTC: "3.00000001", USDC: "1.5" }),
    );

    expect(first.claimId).not.toBeNull();
    expect(second.claimId).not.toBe(first.claimId);
    expect(second.preparationId).not.toBe(first.preparationId);
    expect(second.updateId).not.toBe(first.updateId);
    await expectFunds(
      owner,
      { BTC: "5.12345679", ETH: "20.123456789", USDC: "1000001.623456" },
      5,
      2,
    );
    const rows = await ctx.database.rows(
      "SELECT grant_id,preparation_id,status,update_id FROM dev_faucet_claims WHERE party_id=$1",
      [owner.partyId],
    );
    expect(rows).toHaveLength(2);
    expect(new Set(rows.map((row) => row.grant_id)).size).toBe(2);
    expect(rows.every((row) => row.status === "COMPLETED")).toBe(true);
  });

  it("reuses preparations and keeps an old signed retry isolated from later claims", async () => {
    const owner = await trader();
    const { tokens } = await owner.client.tokens.faucetStatus();
    const input = requested(tokens, { BTC: "0.25" });
    const prepared = await owner.client.tokens.prepareFaucetClaim(input);
    expectTerms(prepared, input);
    expect(await owner.client.tokens.prepareFaucetClaim(input)).toEqual(
      prepared,
    );
    const submission = signature(owner.key, prepared);
    await owner.client.tokens.submitFaucetClaim(submission);
    const first = await completed(owner, prepared.preparationId);
    expect(await owner.client.tokens.submitFaucetClaim(submission)).toEqual(
      first,
    );

    const nextInput = requested(tokens, { BTC: "0.5" });
    const next = await owner.client.tokens.prepareFaucetClaim(nextInput);
    expectTerms(next, nextInput);
    expect(next.preparationId).not.toBe(prepared.preparationId);
    expect(await owner.client.tokens.submitFaucetClaim(submission)).toEqual(
      first,
    );
    const nextStatus = await owner.client.tokens.faucetStatus({
      preparationId: next.preparationId,
    });
    expect(nextStatus.status).toBe("PREPARED");
    expect(nextStatus.preparationId).toBe(next.preparationId);
    const before = await owner.ledger.snapshot(owner.partyId);
    expect(before.available.get(input.amounts[0]!.instrument.id)).toBe(
      units("0.25"),
    );

    await owner.client.tokens.submitFaucetClaim(signature(owner.key, next));
    await completed(owner, next.preparationId);
    expect(await owner.client.tokens.submitFaucetClaim(submission)).toEqual(
      first,
    );
    expect(
      await owner.client.tokens.faucetStatus({
        preparationId: prepared.preparationId,
      }),
    ).toEqual(first);
    await expectFunds(owner, { BTC: "0.75", ETH: "0", USDC: "0" }, 2, 2);
  });

  it("settles a time-dependent mint signed near the wallet deadline", async () => {
    const owner = await trader();
    const { tokens } = await owner.client.tokens.faucetStatus();
    const prepared = await owner.client.tokens.prepareFaucetClaim(
      requested(tokens, { USDC: "42.123456" }),
    );
    const remaining = Date.parse(prepared.expiresAt) - Date.now();
    expect(remaining).toBeGreaterThan(5_000);
    expect(remaining).toBeLessThanOrEqual(45_000);

    await delay(remaining - 5_000);
    await owner.client.tokens.submitFaucetClaim(signature(owner.key, prepared));
    await completed(owner, prepared.preparationId);
    await expectFunds(owner, { BTC: "0", ETH: "0", USDC: "42.123456" }, 1, 1);
  });

  it("expires a signed claim and prepares the same grant again without another mint", async () => {
    const owner = await trader();
    const { tokens } = await owner.client.tokens.faucetStatus();
    const input = requested(tokens, { USDC: "123.456789" });
    const prepared = await owner.client.tokens.prepareFaucetClaim(input);
    const submission = signature(owner.key, prepared);
    const grants = await owner.ledger.activeContracts(
      owner.partyId,
      TestTokenGrant,
    );
    expect(grants).toHaveLength(1);
    const remaining = Date.parse(prepared.expiresAt) - Date.now();
    expect(remaining).toBeGreaterThan(0);
    expect(remaining).toBeLessThanOrEqual(45_000);

    await delay(remaining + 250);
    await expect(
      owner.client.tokens.submitFaucetClaim(submission),
    ).rejects.toMatchObject({
      kind: "http",
      status: 409,
      problem: { code: "PREPARATION_EXPIRED" },
    });
    expect(
      await owner.ledger.activeContracts(owner.partyId, TokenHolding),
    ).toHaveLength(0);
    expect(
      await owner.ledger.activeContracts(owner.partyId, TestTokenReceipt),
    ).toHaveLength(0);

    const next = await owner.client.tokens.prepareFaucetClaim(input);
    expect(next.preparationId).not.toBe(prepared.preparationId);
    expect(next.preparedTransactionHash).not.toBe(
      prepared.preparedTransactionHash,
    );
    expectTerms(next, input);
    const sameGrants = await owner.ledger.activeContracts(
      owner.partyId,
      TestTokenGrant,
    );
    expect(sameGrants.map((event) => event.contractId)).toEqual(
      grants.map((event) => event.contractId),
    );
    await owner.client.tokens.submitFaucetClaim(signature(owner.key, next));
    await completed(owner, next.preparationId);
    await expectFunds(owner, { BTC: "0", ETH: "0", USDC: "123.456789" }, 1, 1);
    expect(
      await ctx.database.rows(
        "SELECT grant_id FROM dev_faucet_claims WHERE party_id=$1",
        [owner.partyId],
      ),
    ).toHaveLength(1);
  });

  it("concurrent preparations and signed submissions mint one grant", async () => {
    const owner = await trader();
    const { tokens } = await owner.client.tokens.faucetStatus();
    const input = requested(tokens, { BTC: "0.00000001" });
    const attempts = await Promise.allSettled([
      owner.client.tokens.prepareFaucetClaim(input),
      owner.client.tokens.prepareFaucetClaim(input),
    ]);
    const successful = attempts.filter(
      (result) => result.status === "fulfilled",
    );
    expect(successful.length).toBeGreaterThan(0);
    const prepared = successful[0]!.value;
    for (const attempt of attempts) {
      if (attempt.status === "fulfilled")
        expect(attempt.value).toEqual(prepared);
      else expect(attempt.reason).toMatchObject({ kind: "http", status: 409 });
    }
    expect(await owner.client.tokens.prepareFaucetClaim(input)).toEqual(
      prepared,
    );
    await expect(
      owner.client.tokens.prepareFaucetClaim(
        requested(tokens, { BTC: "0.00000002" }),
      ),
    ).rejects.toMatchObject({ kind: "http", status: 409 });
    const submission = signature(owner.key, prepared);
    await Promise.all([
      owner.client.tokens.submitFaucetClaim(submission),
      owner.client.tokens.submitFaucetClaim(submission),
    ]);
    await completed(owner, prepared.preparationId);
    const rows = await ctx.database.rows(
      "SELECT grant_id FROM dev_faucet_claims WHERE party_id=$1",
      [owner.partyId],
    );
    expect(rows).toHaveLength(1);
    await expectFunds(owner, { BTC: "0.00000001", ETH: "0", USDC: "0" }, 1, 1);
  });

  it("recovers a lost HTTP submission response without minting again", async () => {
    const owner = await trader();
    const { tokens } = await owner.client.tokens.faucetStatus();
    const prepared = await owner.client.tokens.prepareFaucetClaim(
      requested(tokens, { USDC: "54321.123456" }),
    );
    const submission = signature(owner.key, prepared);
    let responseLost = false;
    const losingClient = createDexClient({
      baseUrl: process.env.DEX_TEST_BASE_URL ?? "http://backend:8080",
      getAccessToken: owner.token,
      fetchImpl: async (input, init) => {
        const response = await fetch(input, {
          ...init,
          signal: AbortSignal.timeout(90_000),
        });
        if (
          !responseLost &&
          response.ok &&
          String(input).endsWith("/v1/dev/faucet/submit")
        ) {
          await response.arrayBuffer();
          responseLost = true;
          throw new Error("Submission response lost after dispatch");
        }
        return response;
      },
    });

    await expect(
      losingClient.tokens.submitFaucetClaim(submission),
    ).rejects.toMatchObject({ kind: "network" });
    expect(responseLost).toBe(true);
    const recovered = await completed(owner, prepared.preparationId);
    expect(await owner.client.tokens.submitFaucetClaim(submission)).toEqual(
      recovered,
    );
    await expectFunds(
      owner,
      { BTC: "0", ETH: "0", USDC: "54321.123456" },
      1,
      1,
    );
    const receipts = await owner.ledger.activeContracts(
      owner.partyId,
      TestTokenReceipt,
    );
    expect(text(record(receipts[0]!.createArgument).grantId)).toBe(
      recovered.claimId,
    );
  });

  it("rejects invalid quantities and unapproved instruments before issuing a grant", async () => {
    const owner = await trader();
    const { tokens } = await owner.client.tokens.faucetStatus();
    const valid = requested(tokens, { BTC: "1" });
    const btc = valid.amounts[0]!.instrument;
    const invalid: PrepareFaucetClaimInput[] = [
      { amounts: [] },
      requested(tokens, { BTC: "0" }),
      requested(tokens, { BTC: "-1" }),
      requested(tokens, { BTC: "invalid" }),
      requested(tokens, { BTC: "1e3" }),
      requested(tokens, { BTC: "0.000000001" }),
      requested(tokens, { USDC: "0.0000001" }),
      requested(tokens, { ETH: "0.00000000001" }),
      requested(tokens, { BTC: "1000000000000000000000000000000" }),
      { amounts: [{ instrument: { ...btc, id: "UNKNOWN" }, amount: "1" }] },
      {
        amounts: [
          { instrument: { ...btc, admin: "unknown-issuer" }, amount: "1" },
        ],
      },
      { amounts: [...valid.amounts, ...valid.amounts] },
    ];
    for (const input of invalid) {
      await expect(
        owner.client.tokens.prepareFaucetClaim(input),
      ).rejects.toMatchObject({ kind: "http", status: 400 });
    }
    expect(
      await ctx.database.rows(
        "SELECT grant_id FROM dev_faucet_claims WHERE party_id=$1",
        [owner.partyId],
      ),
    ).toHaveLength(0);
    expect(
      await owner.ledger.activeContracts(owner.partyId, TestTokenGrant),
    ).toHaveLength(0);
    await expectFunds(owner, { BTC: "0", ETH: "0", USDC: "0" }, 0, 0);
    expect((await owner.client.tokens.faucetStatus()).status).toBe("AVAILABLE");
  });
});
