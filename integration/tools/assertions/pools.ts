import type {
  PoolAccessRequest,
  PoolDetail,
  PoolProposal as Proposal,
  PoolSummary,
} from "@canton-dex/client";
import { expect } from "vitest";
import type { Trader } from "../actions/traders.js";
import type { Actor, Context, User } from "../support/context.js";
import { waitForPoolProposal } from "../actions/wait.js";
import { waitForPoolAccess } from "../actions/pool-scenarios.js";
import { expectAmount } from "../support/decimal.js";
import { at } from "../support/json.js";
import {
  KycAttestation,
  Pool,
  PoolAccess,
  PoolConfig,
  PoolState,
  PoolFactory,
  PoolProposal as ProposalTemplate,
  VenueDelegation,
  archivedContractIds,
  createdEvents,
  exercisedEvents,
  sameTemplate,
} from "../support/ledger.js";

export async function expectPendingPoolProposal(
  ctx: Context,
  pending: Proposal,
): Promise<void> {
  expect(pending).toMatchObject({
    status: "PENDING",
    poolId: null,
    decisionPending: false,
  });
  expect(pending.proposalCid).toBeTruthy();
  expect(pending.updateId).toBeTruthy();
  expect(
    await ctx.database.one(
      "SELECT status, proposal_cid, update_id, pool_id FROM pool_proposals WHERE id = $1",
      [pending.proposalId],
    ),
  ).toEqual({
    status: "PENDING",
    proposal_cid: pending.proposalCid,
    update_id: pending.updateId,
    pool_id: null,
  });
  await expectPoolPairReserved(ctx, pending.proposalId, null);
  const ledger = (
    await ctx.operator.ledger.activeContracts(
      ctx.operator.partyId,
      ProposalTemplate,
    )
  ).find((event) => event.contractId === pending.proposalCid);
  expect(ledger).toBeDefined();
  expect(ledger!.createArgument).toMatchObject({
    factoryCid: pending.factoryId,
    venueOperator: ctx.operator.partyId,
    settings: { dvv: ctx.dvv.partyId },
  });
  expect(
    at(ledger!.createArgument, "settings", "baseToken", "instrument"),
  ).toEqual(pending.settings.baseInstrumentId);
  expect(
    at(ledger!.createArgument, "settings", "quoteToken", "instrument"),
  ).toEqual(pending.settings.quoteInstrumentId);
  const update = await ctx.operator.ledger.transaction(pending.updateId!, [
    ctx.operator.partyId,
  ]);
  expect(
    createdEvents(update).filter(
      (event) => event.contractId === pending.proposalCid,
    ),
  ).toHaveLength(1);
}

export async function expectPoolProposalReleased(
  ctx: Context,
  pending: Proposal,
  expected: { status: "REJECTED" | "WITHDRAWN"; observer: Actor },
): Promise<void> {
  const current = await waitForPoolProposal(
    ctx.operator,
    pending.proposalId,
    expected.status,
  );
  expect(current.poolId).toBeNull();
  expect(
    await ctx.database.rows(
      "SELECT pair_key FROM pool_pair_claims WHERE proposal_id = $1",
      [pending.proposalId],
    ),
  ).toEqual([]);
  expect(
    (
      await expected.observer.ledger.activeContracts(
        expected.observer.partyId,
        ProposalTemplate,
      )
    ).map((event) => event.contractId),
  ).not.toContain(pending.proposalCid);
}

async function expectPoolPairReserved(
  ctx: Context,
  proposalId: string,
  poolId: string | null,
): Promise<void> {
  expect(
    await ctx.database.rows(
      "SELECT pool_id FROM pool_pair_claims WHERE proposal_id = $1",
      [proposalId],
    ),
  ).toEqual([{ pool_id: poolId }]);
}

async function expectCreatedPoolStored(
  ctx: Context,
  accepted: Proposal,
  pool: PoolDetail,
  initialRatio: string,
): Promise<void> {
  const saved = await ctx.database.one(
    "SELECT config_id, state_id, package_id, name, active FROM pools WHERE pool_id = $1",
    [pool.poolId],
  );
  expect(saved).toEqual({
    config_id: pool.configId,
    state_id: pool.stateId,
    package_id: pool.packageId,
    name: pool.name,
    active: true,
  });
  expect(
    await ctx.database.one(
      "SELECT status, pool_id, update_id FROM pool_proposals WHERE id = $1",
      [accepted.proposalId],
    ),
  ).toEqual({
    status: "CREATED",
    pool_id: pool.poolId,
    update_id: accepted.updateId,
  });
  await expectPoolPairReserved(ctx, accepted.proposalId, pool.poolId);
  expect(
    await ctx.database.rows(
      "SELECT action FROM pool_proposal_decisions WHERE proposal_id = $1",
      [accepted.proposalId],
    ),
  ).toEqual([]);
  const stored = await ctx.database.one<{ initial_ratio: string }>(
    "SELECT settings->>'initialRatio' AS initial_ratio FROM pools WHERE pool_id = $1",
    [pool.poolId],
  );
  expectAmount(stored.initial_ratio, initialRatio);
}

async function expectCreatedPoolContracts(
  ctx: Context,
  pending: Proposal,
  pool: PoolDetail,
  updateId: string,
): Promise<void> {
  const [update, operatorUpdate] = await Promise.all([
    ctx.dvv.ledger.transaction(updateId, [ctx.dvv.partyId]),
    ctx.operator.ledger.transaction(updateId, [ctx.operator.partyId]),
  ]);
  const components = createdEvents(update);
  expect(components).toHaveLength(3);
  expect(createdEvents(operatorUpdate)).toEqual(components);
  for (const template of [Pool, PoolConfig, PoolState])
    expect(
      components.filter((event) => sameTemplate(event.templateId, template)),
    ).toHaveLength(1);
  for (const event of components)
    expect(event.signatories).toEqual([ctx.dvv.partyId]);
  const config = components.find((event) =>
    sameTemplate(event.templateId, PoolConfig),
  )!;
  const state = components.find((event) =>
    sameTemplate(event.templateId, PoolState),
  )!;
  expect(components.map((event) => event.contractId).sort()).toEqual(
    [pool.poolId, config.contractId, pool.stateId].sort(),
  );
  for (const view of [update, operatorUpdate]) {
    expect(exercisedEvents(view)).toContainEqual({
      contractId: pending.proposalCid,
      choice: "PoolProposal_Accept",
      consuming: true,
      actingParties: [ctx.dvv.partyId],
      exerciseResult: {
        poolCid: pool.poolId,
        configCid: config.contractId,
        stateCid: state.contractId,
      },
    });
    expect(archivedContractIds(view)).toEqual(new Set([pending.proposalCid]));
  }
  expect(config.createArgument).toMatchObject({
    poolCid: pool.poolId,
    dvv: ctx.dvv.partyId,
    venueOperator: ctx.operator.partyId,
  });
  expect(config.observers).toContain(ctx.operator.partyId);
  expect(state.createArgument).toMatchObject({
    poolCid: pool.poolId,
    dvv: ctx.dvv.partyId,
    baseHoldingCids: [],
    quoteHoldingCids: [],
  });
  expect(new Date(pool.createdAt!).getTime()).toBe(
    new Date(
      components.find((event) => event.contractId === pool.poolId)!.createdAt,
    ).getTime(),
  );
  expect(
    (
      await ctx.operator.ledger.activeContracts(
        ctx.operator.partyId,
        ProposalTemplate,
      )
    ).map((event) => event.contractId),
  ).not.toContain(pending.proposalCid);
  expect(
    (
      await ctx.operator.ledger.activeContracts(
        ctx.operator.partyId,
        PoolFactory,
      )
    ).map((event) => event.contractId),
  ).toContain(pending.factoryId);
  const active = (
    await ctx.dvv.ledger.activeContracts(ctx.dvv.partyId, [
      Pool,
      PoolConfig,
      PoolState,
      VenueDelegation,
    ])
  ).filter(
    (event) =>
      event.contractId === pool.poolId ||
      at(event.createArgument, "poolCid") === pool.poolId,
  );
  const configurations = active.filter((event) =>
    sameTemplate(event.templateId, PoolConfig),
  );
  expect(configurations).toHaveLength(1);
  const currentConfig = configurations[0]!;
  expect(currentConfig.contractId).not.toBe(config.contractId);
  expect(currentConfig.createArgument).toEqual(config.createArgument);
  expect(currentConfig.signatories).toEqual(config.signatories);
  expect(currentConfig.observers).toEqual(config.observers);
  expect(
    active
      .filter((event) => !sameTemplate(event.templateId, VenueDelegation))
      .map((event) => event.contractId)
      .sort(),
  ).toEqual([pool.poolId, pool.configId, pool.stateId].sort());
  const grant = active.filter((event) =>
    sameTemplate(event.templateId, VenueDelegation),
  );
  expect(grant).toHaveLength(1);
  expect(grant[0]!.signatories).toEqual([ctx.dvv.partyId]);
  expect(grant[0]!.createArgument).toMatchObject({
    dvv: ctx.dvv.partyId,
    venueOperator: ctx.operator.partyId,
  });
  const delegation = await ctx.ledger.transaction(grant[0]!.offset, [
    ctx.dvv.partyId,
    ctx.operator.partyId,
  ]);
  expect(archivedContractIds(delegation)).toEqual(new Set([config.contractId]));
  const delegated = createdEvents(delegation);
  expect(delegated).toHaveLength(2);
  expect(delegated).toEqual(expect.arrayContaining([currentConfig, grant[0]!]));
}

async function expectPoolCatalogueStored(
  ctx: Context,
  catalogue: readonly PoolSummary[],
): Promise<void> {
  const available = await ctx.database.rows<{
    pool_id: string;
    name: string;
  }>("SELECT pool_id, name FROM pools WHERE active = true");
  expect(
    catalogue
      .map((item) => ({ pool_id: item.poolId, name: item.name }))
      .sort((a, b) => a.pool_id.localeCompare(b.pool_id)),
  ).toEqual(available.sort((a, b) => a.pool_id.localeCompare(b.pool_id)));
}

async function expectPoolCatalogueContracts(
  ctx: Context,
  visitor: User,
  details: readonly PoolDetail[],
): Promise<void> {
  const contracts = await ctx.dvv.ledger.activeContracts(ctx.dvv.partyId, [
    Pool,
    PoolConfig,
    PoolState,
  ]);
  for (const listed of details) {
    const detail = await visitor.client.pools.get(listed.poolId);
    expect(detail).toMatchObject({
      ...listed,
      updatedAt: expect.any(String),
    });
    const pool = contracts.find(
      (event) =>
        sameTemplate(event.templateId, Pool) &&
        event.contractId === listed.poolId,
    );
    const config = contracts.find(
      (event) =>
        sameTemplate(event.templateId, PoolConfig) &&
        event.contractId === listed.configId,
    );
    const state = contracts.find(
      (event) =>
        sameTemplate(event.templateId, PoolState) &&
        event.contractId === listed.stateId,
    );
    expect(pool).toBeDefined();
    expect(config).toBeDefined();
    expect(state).toBeDefined();
    expect(at(pool!.createArgument, "baseToken", "instrument")).toEqual(
      detail.settings.baseInstrumentId,
    );
    expect(at(pool!.createArgument, "quoteToken", "instrument")).toEqual(
      detail.settings.quoteInstrumentId,
    );
    expectAmount(
      String(at(config!.createArgument, "feeBps")),
      detail.settings.feeBps,
    );
    expectAmount(
      String(at(state!.createArgument, "baseReserve")),
      detail.settings.baseReserve,
    );
    expectAmount(
      String(at(state!.createArgument, "quoteReserve")),
      detail.settings.quoteReserve,
    );
    expectAmount(
      String(at(state!.createArgument, "lpTokenSupply")),
      detail.settings.lpTokenSupply,
    );
  }
}

export async function expectPendingPoolAccessRequest(
  ctx: Context,
  trader: Trader,
  first: PoolAccessRequest,
): Promise<void> {
  expect(
    await ctx.database.rows(
      "SELECT id, status, operator FROM pool_access_requests WHERE account_id = $1 AND pool_id = $2",
      [trader.onboarding.accountId, first.poolId],
    ),
  ).toEqual([{ id: first.id, status: "PENDING", operator: null }]);
}

async function expectPoolAccessGranted(
  ctx: Context,
  trader: Trader,
  targetPoolId: string,
): Promise<void> {
  const contracts = await ctx.operator.ledger.activeContracts(
    ctx.operator.partyId,
    [PoolAccess, KycAttestation],
  );
  const grants = contracts.filter(
    (event) =>
      sameTemplate(event.templateId, PoolAccess) &&
      at(event.createArgument, "trader") === trader.partyId &&
      at(event.createArgument, "poolCid") === targetPoolId,
  );
  expect(grants).toHaveLength(1);
  const attestation = contracts.find(
    (event) =>
      sameTemplate(event.templateId, KycAttestation) &&
      event.contractId === at(grants[0]!.createArgument, "attestationCid"),
  );
  expect(attestation).toBeDefined();
  expect(attestation!.createArgument).toMatchObject({
    venueOperator: ctx.operator.partyId,
    trader: trader.partyId,
    pools: [targetPoolId],
  });
  expect(grants[0]!.signatories).toEqual([ctx.operator.partyId]);
}

export async function expectConfiguredPool(
  ctx: Context,
  proposal: Proposal,
  accepted: Proposal,
  expected: { name: string; feeBps: string; initialRatio: string },
): Promise<void> {
  expect(accepted.status).toBe("CREATED");
  if (!accepted.poolId || !accepted.updateId)
    throw new Error("Created proposal lacks ledger confirmation");
  // Refresh the public catalogue before comparing its cached CIDs with active contracts.
  await ctx.operator.client.admin.listPools();
  const pool = await ctx.operator.client.pools.get(accepted.poolId);
  expect(pool.name).toBe(expected.name);
  expect(pool.settings.baseInstrumentId).toEqual(
    proposal.settings.baseInstrumentId,
  );
  expect(pool.settings.quoteInstrumentId).toEqual(
    proposal.settings.quoteInstrumentId,
  );
  expectAmount(pool.settings.feeBps, expected.feeBps);
  expectAmount(pool.settings.initialRatio, expected.initialRatio);
  expectAmount(pool.settings.baseReserve, "0");
  expectAmount(pool.settings.quoteReserve, "0");
  expectAmount(pool.settings.lpTokenSupply, "0");
  await expectCreatedPoolStored(ctx, accepted, pool, expected.initialRatio);
  await expectCreatedPoolContracts(ctx, proposal, pool, accepted.updateId);
  expect(
    (await ctx.operator.client.pools.list()).map((item) => item.poolId),
  ).toContain(pool.poolId);
}

export async function expectConfirmedPoolCatalogue(
  ctx: Context,
  visitor: User,
  catalogue: readonly PoolSummary[],
): Promise<void> {
  await expectPoolCatalogueStored(ctx, catalogue);
  const details = await ctx.operator.client.admin.listPools();
  expect(details.map((pool) => pool.poolId).sort()).toEqual(
    catalogue.map((pool) => pool.poolId).sort(),
  );
  await expectPoolCatalogueContracts(ctx, visitor, details);
}

export async function expectApprovedPoolAccess(
  ctx: Context,
  trader: Trader,
  request: PoolAccessRequest,
): Promise<void> {
  const access = await waitForPoolAccess(trader, request.poolId);
  expect(access).toMatchObject({
    hasAccess: true,
    request: { id: request.id, status: "APPROVED" },
  });
  expect(
    await ctx.database.rows(
      "SELECT id, status, operator, trader FROM pool_access_requests WHERE account_id = $1 AND pool_id = $2 ORDER BY created_at",
      [trader.onboarding.accountId, request.poolId],
    ),
  ).toEqual([
    {
      id: request.id,
      status: "APPROVED",
      operator: ctx.operator.partyId,
      trader: trader.partyId,
    },
  ]);
  await expectPoolAccessGranted(ctx, trader, request.poolId);
}

export async function expectSinglePoolReservation(
  ctx: Context,
  results: readonly PromiseSettledResult<Proposal>[],
): Promise<void> {
  const accepted = results.filter((result) => result.status === "fulfilled");
  const conflicts = results.filter((result) => result.status === "rejected");
  expect(accepted).toHaveLength(1);
  expect(conflicts).toHaveLength(1);
  expect(() => {
    throw conflicts[0]!.reason;
  }).toThrow(
    "HTTP 409: A pool or pending proposal already exists for this pair",
  );
  const pending = await waitForPoolProposal(
    ctx.operator,
    accepted[0]!.value.proposalId,
    "PENDING",
  );
  await expectPendingPoolProposal(ctx, pending);
}
