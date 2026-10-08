import type {
  Onboarding,
  PartyPreparation,
  PoolSnapshot,
  SettlementPolicy,
  Swap,
} from "@canton-dex/client";
import { randomUUID } from "node:crypto";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Trader } from "../actions/index.js";
import { stateDirectory, type Context } from "./context.js";
import { Ledger } from "./ledger.js";
import { restoreKey, serializeKey } from "./signing.js";

interface SavedRestartTrader {
  name: string;
  privateKey: string;
  party: PartyPreparation;
  onboarding: Onboarding;
}

export interface RestartState extends SavedRestartTrader {
  poolId: string;
  policies: SettlementPolicy[];
  poolBefore: PoolSnapshot;
  availableBefore: Record<string, string>;
  full: Swap;
  partial: Swap;
  pendingTrader: SavedRestartTrader;
  pending: Swap;
  fullWithdrawalUpdateId?: string;
  offlineComplete?: boolean;
}

export interface RestartVenue {
  trader: Trader;
  poolId: string;
  full: Swap;
  partial: Swap;
  pendingTrader: Trader;
  pending: Swap;
}

const statePath = (): string => join(stateDirectory(), "restart.json");

/** Private phase state is written atomically with owner-only access and never exported. */
export function saveRestartState(state: RestartState): void {
  const target = statePath();
  const temporary = join(dirname(target), `restart-${randomUUID()}.tmp`);
  try {
    writeFileSync(temporary, JSON.stringify(state), {
      flag: "wx",
      mode: 0o600,
    });
    renameSync(temporary, target);
  } finally {
    rmSync(temporary, { force: true });
  }
}

export function saveRestartPreparation(
  trader: Trader,
  pendingTrader: Trader,
  prepared: {
    poolId: string;
    policies: SettlementPolicy[];
    poolBefore: PoolSnapshot;
    availableBefore: ReadonlyMap<string, bigint>;
    full: Swap;
    partial: Swap;
    pending: Swap;
  },
): void {
  saveRestartState({
    ...saveTrader(trader),
    poolId: prepared.poolId,
    policies: prepared.policies,
    poolBefore: prepared.poolBefore,
    availableBefore: Object.fromEntries(
      [...prepared.availableBefore].map(([id, amount]) => [
        id,
        amount.toString(),
      ]),
    ),
    full: prepared.full,
    partial: prepared.partial,
    pendingTrader: saveTrader(pendingTrader),
    pending: prepared.pending,
  });
}

function saveTrader(trader: Trader): SavedRestartTrader {
  return {
    name: trader.name,
    privateKey: serializeKey(trader.key),
    party: trader.party,
    onboarding: trader.onboarding,
  };
}

export function loadRestartState(): RestartState {
  return JSON.parse(readFileSync(statePath(), "utf8")) as RestartState;
}

/** Restore the same trader and its token; never re-onboard or impersonate a service actor. */
async function restoreRestartTrader(
  ctx: Context,
  state: SavedRestartTrader,
): Promise<Trader> {
  const user = await ctx.login(state.name);
  return {
    ...user,
    key: restoreKey(state.privateKey),
    party: state.party,
    partyId: state.party.partyId,
    onboarding: state.onboarding,
    ledger: new Ledger({ token: () => user.token() }),
  };
}

export async function restartingVenue(ctx: Context): Promise<RestartVenue> {
  const state = loadRestartState();
  const [trader, pendingTrader] = await Promise.all([
    restoreRestartTrader(ctx, state),
    restoreRestartTrader(ctx, state.pendingTrader),
  ]);
  return {
    trader,
    poolId: state.poolId,
    full: state.full,
    partial: state.partial,
    pendingTrader,
    pending: state.pending,
  };
}
