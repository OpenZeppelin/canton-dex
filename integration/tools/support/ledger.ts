import { randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import type { PartyPreparation } from "@canton-dex/client";
import { units } from "./decimal.js";
import { items, record, text } from "./json.js";
import { walletSignature, type KeyPair } from "./signing.js";

const dex = (module: string, entity = module): string =>
  `#canton-dex-ri:${module}:${entity}`;
const token = (module: string, entity: string): string =>
  `#openzeppelin-token-cip112-v1:OpenZeppelin.Token.Cip112.V1.${module}:${entity}`;
export const Pool = dex("Pool");
export const PoolConfig = dex("Pool", "PoolConfig");
export const PoolState = dex("Pool", "PoolState");
export const PoolAccess = dex("PoolAccess");
export const KycAttestation = dex("KycAttestation");
export const PoolFactory = dex("PoolFactory");
export const PoolProposal = dex("PoolFactory", "PoolProposal");
export const VenueDelegation = dex("VenueDelegation");
export const VenueDelegationProposal = dex(
  "VenueDelegation",
  "VenueDelegationProposal",
);
export const SwapReceipt = dex("Pool", "SwapReceipt");
export const LiquidityReceipt = dex("Pool", "LiquidityReceipt");
export const TokenHolding = token("Holding", "TokenHolding");
export const TokenRules = token("Registry", "TokenRules");
export const TokenAllocation = token("Allocation", "TokenAllocation");
export const AllocationInterface =
  "#splice-api-token-allocation-v2:Splice.Api.Token.AllocationV2:Allocation";
const EMPTY_EXTRA_ARGS = { context: { values: {} }, meta: { values: {} } };
const PAGE_SIZE = 200;
const MINIMUM_LIQUIDITY = units("0.0000001");

export interface CreatedEvent {
  offset: bigint;
  contractId: string;
  templateId: string;
  createArgument: unknown;
  signatories: string[];
  observers: string[];
  createdAt: string;
}

export interface ExercisedEvent {
  contractId: string;
  choice: string;
  consuming: boolean;
  actingParties: string[];
  exerciseResult: unknown;
}

export interface Transaction {
  updateId: string;
  events: (
    | { created: CreatedEvent }
    | { exercised: ExercisedEvent }
    | { archived: { contractId: string; templateId: string } }
  )[];
}

export interface Snapshot {
  activeAllocationIds: ReadonlySet<string>;
  fundedAllocationIds: ReadonlySet<string>;
  available: ReadonlyMap<string, bigint>;
  locked: ReadonlyMap<string, bigint>;
}

export class LedgerError extends Error {
  constructor(
    readonly status: number,
    readonly code?: string,
    readonly reason?: string,
  ) {
    super(
      `Ledger API returned HTTP ${status}${code ? ` ${code}` : ""}${reason ? `: ${reason}` : ""}`,
    );
  }
}

/** Participant validation errors are useful evidence; opaque blobs and credentials are not. */
function failureReason(source: string): string {
  let message = source;
  try {
    const response = record(parse(source));
    message =
      typeof response.cause === "string"
        ? response.cause
        : typeof response.message === "string"
          ? response.message
          : source;
  } catch {
    /* HTTP request decoding failures are plain text. */
  }
  for (const [name, value] of Object.entries(process.env)) {
    if (/password|secret|token/i.test(name) && value && value.length >= 4)
      message = message.replaceAll(value, "[redacted]");
  }
  return message
    .replace(
      /eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g,
      "[redacted token]",
    )
    .replace(/\b[A-Za-z0-9+/=_-]{80,}\b/g, "[redacted blob]")
    .slice(0, 2_000);
}

/** Package names select contracts; events carry the package's hash. */
export function sameTemplate(actual: string, template: string): boolean {
  return (
    actual.split(":").slice(1).join(":") ===
    template.split(":").slice(1).join(":")
  );
}

export function exercise(
  templateId: string,
  contractId: string,
  choice: string,
  choiceArgument: unknown,
): Record<string, unknown> {
  return {
    ExerciseCommand: { templateId, contractId, choice, choiceArgument },
  };
}

export function createdEvents(tx: Transaction): CreatedEvent[] {
  return tx.events.flatMap((event) =>
    "created" in event ? [event.created] : [],
  );
}

export function exercisedEvents(tx: Transaction): ExercisedEvent[] {
  return tx.events.flatMap((event) =>
    "exercised" in event ? [event.exercised] : [],
  );
}

/** ACS deltas use ArchivedEvent; ledger effects represent the same archive as a consuming exercise. */
export function archivedContractIds(tx: Transaction): ReadonlySet<string> {
  return new Set(
    tx.events.flatMap((event) => {
      if ("archived" in event) return [event.archived.contractId];
      return "exercised" in event && event.exercised.consuming
        ? [event.exercised.contractId]
        : [];
    }),
  );
}

function offset(value: unknown): bigint {
  if (typeof value === "bigint" && value >= 0n) return value;
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0)
    return BigInt(value);
  if (typeof value === "string" && /^\d+$/.test(value)) return BigInt(value);
  throw new Error("Ledger offset is not an exact nonnegative integer");
}

function parse(source: string): unknown {
  // Node 24 supplies the original numeric literal to the reviver, retaining every int64 digit.
  return JSON.parse(
    source,
    (_key, value: unknown, context?: { source: string }) =>
      typeof value === "number" &&
      !Number.isSafeInteger(value) &&
      context &&
      /^-?\d+$/.test(context.source)
        ? BigInt(context.source)
        : value,
  );
}

function encode(body: unknown): string {
  const json = JSON as typeof JSON & { rawJSON(source: string): unknown };
  return JSON.stringify(body, (_key, value: unknown) =>
    typeof value === "bigint" ? json.rawJSON(value.toString()) : value,
  );
}

function strings(value: unknown): string[] {
  return items(value ?? []).map((item) => text(item));
}

function created(value: unknown): CreatedEvent {
  const event = record(value);
  return {
    offset: offset(event.offset),
    contractId: text(event.contractId),
    templateId: text(event.templateId),
    createArgument: event.createArgument,
    signatories: strings(event.signatories),
    observers: strings(event.observers),
    createdAt: text(event.createdAt),
  };
}

function transaction(value: unknown): Transaction {
  const tx = record(value);
  return {
    updateId: text(tx.updateId),
    events: items(tx.events ?? []).map((raw) => {
      const event = record(raw);
      if (event.CreatedEvent !== undefined)
        return { created: created(event.CreatedEvent) };
      if (event.ExercisedEvent !== undefined) {
        const value = record(event.ExercisedEvent);
        if (typeof value.consuming !== "boolean")
          throw new Error("Exercised event has no consuming flag");
        return {
          exercised: {
            contractId: text(value.contractId),
            choice: text(value.choice),
            consuming: value.consuming,
            actingParties: strings(value.actingParties),
            exerciseResult: value.exerciseResult,
          },
        };
      }
      return {
        archived: {
          contractId: text(event.ArchivedEvent, "contractId"),
          templateId: text(event.ArchivedEvent, "templateId"),
        },
      };
    }),
  };
}

function eventFormat(parties: readonly string[]): Record<string, unknown> {
  return {
    filtersByParty: Object.fromEntries(
      parties.map((party) => [
        party,
        {
          cumulative: [
            {
              identifierFilter: {
                WildcardFilter: { value: { includeCreatedEventBlob: false } },
              },
            },
            {
              identifierFilter: {
                InterfaceFilter: {
                  value: {
                    interfaceId: AllocationInterface,
                    includeInterfaceView: true,
                    includeCreatedEventBlob: false,
                  },
                },
              },
            },
          ],
        },
      ]),
    ),
    verbose: true,
  };
}

function transactionFormat(
  parties: readonly string[],
): Record<string, unknown> {
  return {
    eventFormat: eventFormat(parties),
    transactionShape: "TRANSACTION_SHAPE_LEDGER_EFFECTS",
  };
}

/** Independent JSON Ledger API reader and authorized direct-action client. Never retries submissions. */
export class Ledger {
  private readonly baseUrl: URL;

  constructor(
    private readonly options: {
      url?: string;
      token: () => Promise<string>;
      userId?: string;
      observationParty?: string;
    },
  ) {
    this.baseUrl = new URL(
      options.url ??
        process.env.DEX_LEDGER_API_URL ??
        "http://application-participant:7575",
    );
  }

  async call(
    method: string,
    path: string,
    body?: unknown,
    query?: Readonly<Record<string, string | number>>,
    timeoutMs = 10_000,
  ): Promise<unknown> {
    const url = new URL(path, this.baseUrl);
    for (const [name, value] of Object.entries(query ?? {}))
      url.searchParams.set(name, String(value));
    const response = await fetch(url, {
      method,
      headers: {
        authorization: `Bearer ${await this.options.token()}`,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: encode(body) }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const source = await response.text();
    if (!response.ok) {
      let code: string | undefined;
      try {
        const answer = record(parse(source));
        if (typeof answer.code === "string") code = answer.code;
      } catch {
        /* Non-JSON participant failure. */
      }
      throw new LedgerError(response.status, code, failureReason(source));
    }
    return source === "" ? undefined : parse(source);
  }

  async ledgerEnd(): Promise<bigint> {
    return offset(
      record(await this.call("GET", "/v2/state/ledger-end")).offset ?? 0,
    );
  }

  async activeContracts(
    party: string,
    templates: string | readonly string[],
    at?: bigint,
  ): Promise<CreatedEvent[]> {
    const cumulative = (
      typeof templates === "string" ? [templates] : templates
    ).map((templateId) => ({
      identifierFilter: {
        TemplateFilter: {
          value: { templateId, includeCreatedEventBlob: false },
        },
      },
    }));
    assert(cumulative.length > 0, "Active-contract queries require a template");
    const activeAtOffset = at ?? (await this.ledgerEnd());
    const contracts: CreatedEvent[] = [];
    let continuation: string | undefined;
    let size = PAGE_SIZE;
    for (;;) {
      const page = await this.page(
        "/v2/state/active-contracts",
        {
          activeAtOffset,
          eventFormat: {
            filtersByParty: { [party]: { cumulative } },
            verbose: true,
          },
          ...(continuation === undefined
            ? {}
            : { streamContinuationToken: continuation }),
        },
        size,
      );
      size = page.size;
      for (const item of page.items) {
        const entry = record(item.contractEntry);
        if (entry.JsActiveContract !== undefined)
          contracts.push(created(record(entry.JsActiveContract).createdEvent));
      }
      const last = page.items.at(-1);
      if (page.items.length < size || !last) return contracts;
      const next = text(last.streamContinuationToken);
      if (next === continuation)
        throw new Error("Active-contract page did not advance");
      continuation = next;
    }
  }

  private async page(
    path: string,
    body: unknown,
    size: number,
  ): Promise<{ items: Record<string, unknown>[]; size: number }> {
    for (let limit = size; ; limit = Math.floor(limit / 2)) {
      try {
        return {
          items: items(
            await this.call(
              "POST",
              path,
              body,
              { limit, stream_idle_timeout_ms: 35_000 },
              30_000,
            ),
          ).map((value) => record(value)),
          size: limit,
        };
      } catch (error) {
        if (
          !(
            error instanceof LedgerError &&
            error.code === "JSON_API_MAXIMUM_LIST_ELEMENTS_NUMBER_REACHED"
          ) ||
          limit <= 1
        )
          throw error;
      }
    }
  }

  async transaction(
    reference: string | bigint,
    parties: readonly string[],
  ): Promise<Transaction> {
    const byId = typeof reference === "string";
    const response = await this.call(
      "POST",
      `/v2/updates/update-by-${byId ? "id" : "offset"}`,
      {
        ...(byId ? { updateId: reference } : { offset: reference }),
        updateFormat: { includeTransactions: transactionFormat(parties) },
      },
      undefined,
      20_000,
    );
    const value = record(
      record(record(record(response).update).Transaction).value,
    );
    const result = transaction(value);
    assert.equal(byId ? result.updateId : offset(value.offset), reference);
    return result;
  }

  async snapshot(
    party: string,
    allocationCids: readonly string[] = [],
  ): Promise<Snapshot> {
    const end = await this.ledgerEnd();
    const contracts = await this.activeContracts(
      party,
      [TokenHolding, TokenAllocation],
      end,
    );
    const holdings = contracts.filter((event) =>
      sameTemplate(event.templateId, TokenHolding),
    );
    const allocations = contracts.filter((event) =>
      sameTemplate(event.templateId, TokenAllocation),
    );
    const available = new Map<string, bigint>();
    const locked = new Map<string, bigint>();
    const lockedHoldingIds = new Set<string>();
    for (const event of holdings) {
      const holding = record(record(event.createArgument).holding);
      const account = record(holding.account);
      if (
        account.owner !== party ||
        account.provider !== null ||
        account.id !== ""
      )
        continue;
      const amount = units(text(holding.amount));
      assert(amount > 0n, "Holding amount must be positive");
      const isLocked = holding.lock !== null && holding.lock !== undefined;
      const totals = isLocked ? locked : available;
      const id = text(holding.instrumentId, "id");
      totals.set(id, (totals.get(id) ?? 0n) + amount);
      if (isLocked) lockedHoldingIds.add(event.contractId);
    }
    const active = new Set<string>();
    const funded = new Set<string>();
    for (const event of allocations) {
      if (allocationCids.length && !allocationCids.includes(event.contractId))
        continue;
      const value = record(record(event.createArgument).state);
      assert.deepEqual(record(value.allocation).authorizer, {
        owner: party,
        provider: null,
        id: "",
      });
      active.add(event.contractId);
      const ids = strings(value.lockedHoldingCids);
      if (ids.length) funded.add(event.contractId);
      for (const id of ids)
        assert(
          lockedHoldingIds.has(id),
          `Allocation references a missing locked holding ${id}`,
        );
    }
    return {
      available,
      locked,
      activeAllocationIds: active,
      fundedAllocationIds: funded,
    };
  }

  async withdraw(
    party: PartyPreparation,
    key: KeyPair,
    allocationCid: string,
  ): Promise<Transaction> {
    if (
      !party.confirmed ||
      !party.synchronizerId ||
      !party.publicKeyFingerprint
    )
      throw new Error(
        "A confirmed external party is required for direct withdrawal",
      );
    const user = record(
      record(
        await this.call("GET", "/v2/authenticated-user", undefined, {
          "identity-provider-id": "dex-users",
        }),
      ).user,
    );
    assert.equal(user.identityProviderId, "dex-users");
    const userId = text(user.id);
    assert.deepEqual(
      record(
        await this.call(
          "GET",
          `/v2/users/${encodeURIComponent(userId)}/rights`,
        ),
      ).rights,
      [{ kind: { CanActAs: { value: { party: party.partyId } } } }],
    );
    assert(
      (await this.activeContracts(party.partyId, TokenAllocation)).some(
        (event) => event.contractId === allocationCid,
      ),
      "Allocation is not active",
    );
    const prepared = record(
      await this.call(
        "POST",
        "/v2/interactive-submission/prepare",
        {
          userId,
          commandId: randomUUID(),
          commands: [
            exercise(
              AllocationInterface,
              allocationCid,
              "Allocation_Withdraw",
              { actors: [party.partyId], extraArgs: EMPTY_EXTRA_ARGS },
            ),
          ],
          actAs: [party.partyId],
          synchronizerId: party.synchronizerId,
          hashingSchemeVersion: "HASHING_SCHEME_VERSION_V3",
          disclosedContracts: [],
          packageIdSelectionPreference: [],
          maxRecordTime: new Date(Date.now() + 45_000).toISOString(),
        },
        undefined,
        30_000,
      ),
    );
    assert.equal(prepared.hashingSchemeVersion, "HASHING_SCHEME_VERSION_V3");
    const hash = Buffer.from(text(prepared.preparedTransactionHash), "base64");
    assert.equal(hash.length, 32);
    const result = record(
      await this.call(
        "POST",
        "/v2/interactive-submission/executeAndWaitForTransaction",
        {
          preparedTransaction: text(prepared.preparedTransaction),
          partySignatures: {
            signatures: [
              {
                party: party.partyId,
                signatures: [
                  {
                    signature: walletSignature(key, hash),
                    signedBy: party.publicKeyFingerprint,
                    format: "SIGNATURE_FORMAT_DER",
                    signingAlgorithmSpec:
                      "SIGNING_ALGORITHM_SPEC_EC_DSA_SHA_256",
                  },
                ],
              },
            ],
          },
          submissionId: randomUUID(),
          userId,
          deduplicationPeriod: { Empty: {} },
          hashingSchemeVersion: "HASHING_SCHEME_VERSION_V3",
          transactionFormat: transactionFormat([party.partyId]),
        },
        undefined,
        60_000,
      ),
    );
    const tx = transaction(result.transaction);
    assert(
      exercisedEvents(tx).some(
        (event) =>
          event.contractId === allocationCid &&
          event.choice === "Allocation_Withdraw" &&
          !event.consuming &&
          event.actingParties.includes(party.partyId),
      ),
      "Transaction has no authorized Allocation_Withdraw exercise",
    );
    return tx;
  }

  /** Reserves and circulating LP are independently counted from token holdings at one offset. */
  async backing(poolId: string): Promise<void> {
    const end = await this.ledgerEnd();
    const visible = this.options.observationParty;
    assert(visible, "Backing verification requires an observation party");
    const configs = (
      await this.activeContracts(visible, PoolConfig, end)
    ).filter((event) => record(event.createArgument).poolCid === poolId);
    assert.equal(configs.length, 1, "Expected one active pool configuration");
    const dvv = text(configs[0]!.createArgument, "dvv");
    const contracts = await this.activeContracts(
      dvv,
      [Pool, PoolState, TokenHolding],
      end,
    );
    const pools = contracts.filter(
      (event) =>
        sameTemplate(event.templateId, Pool) && event.contractId === poolId,
    );
    assert.equal(pools.length, 1, "Expected one active pool");
    const pool = record(pools[0]!.createArgument);
    const states = contracts.filter(
      (event) =>
        sameTemplate(event.templateId, PoolState) &&
        record(event.createArgument).poolCid === poolId,
    );
    assert.equal(states.length, 1, "Expected one active pool state");
    const state = record(states[0]!.createArgument);
    const holdings = contracts.filter((event) =>
      sameTemplate(event.templateId, TokenHolding),
    );
    for (const side of ["base", "quote"] as const) {
      const ids = strings(state[`${side}HoldingCids`]);
      assert.equal(
        new Set(ids).size,
        ids.length,
        "Reserve holding IDs must be unique",
      );
      const selected = holdings.filter((event) =>
        ids.includes(event.contractId),
      );
      assert.equal(selected.length, ids.length, "Reserve holdings are missing");
      let total = 0n;
      for (const event of selected) {
        const holding = record(record(event.createArgument).holding);
        assert.deepEqual(holding.account, pool[`${side}Account`]);
        assert.deepEqual(
          holding.instrumentId,
          record(pool[`${side}Token`]).instrument,
        );
        assert.equal(holding.lock ?? null, null);
        total += units(text(holding.amount));
      }
      assert.equal(
        total,
        units(text(state[`${side}Reserve`])),
        `${side} reserve differs from actual holdings`,
      );
    }
    const lp = record(record(pool.lpToken).instrument);
    const circulating = holdings.reduce((sum, event) => {
      const holding = record(record(event.createArgument).holding);
      const instrument = record(holding.instrumentId);
      return instrument.admin === lp.admin && instrument.id === lp.id
        ? sum + units(text(holding.amount))
        : sum;
    }, 0n);
    const supply = units(text(state.lpTokenSupply));
    assert.equal(
      circulating + (supply > 0n ? MINIMUM_LIQUIDITY : 0n),
      supply,
      "LP supply differs from circulating holdings and permanently locked liquidity",
    );
  }
}
