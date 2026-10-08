import type { Trader } from "./traders.js";

/** Withdraw directly as the allocation's owner, independently of the backend. */
export function withdrawAllocation(trader: Trader, allocationCid: string) {
  return trader.ledger.withdraw(trader.party, trader.key, allocationCid);
}
