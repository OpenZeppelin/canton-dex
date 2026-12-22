# Pool Withdraw Liquidity

## `template PoolAccess`

| Choice | Controller | Action |
| --- | --- | --- |
| **`PoolAccess_RequestLiquidityWithdrawal`** (nonconsuming) | `trader` | Locks the LP amount for burning and authorizes receipt of base and quote under the signed minimum payouts; the settlement id (`withdrawalId`) encodes the signed terms. |

## `template VenueDelegation`

| Choice | Controller | Action |
| --- | --- | --- |
| **`VenueDelegation_SettleWithdrawals`** (nonconsuming) | `venueOperator` | Exercises `Pool_SettleWithdrawals` with this delegation's operator. |

## `template Pool`

| Choice | Controller | Action |
| --- | --- | --- |
| **`Pool_SettleWithdrawals`** (nonconsuming) | `dvv` and `venueOperator`, supplied by the delegation | Settles a batch of withdrawals: for each, pays both reserves pro rata (rounded down), burns the LP and shrinks the reserves; one `LiquidityReceipt` per settled request. |

*Notes*:

- Payouts are proportional to the LP redeemed. The seed's locked supply is never redeemable: a withdrawal may burn at most the circulating supply above it, and one above that is skipped (`ExceedsSupply`).
- Each queued request names the trader's `PoolAccess`; a grant that does not match skips the request and an archived grant fails the batch. A withdrawal whose payout is zero or below a signed minimum is skipped (`BelowMinPayout`), as is one with altered terms, an expired deadline or a mismatched allocation. The backend retries a skipped withdrawal or returns its LP through `VenueDelegation_CancelRequest`.
- Expired allocations are recovered directly through CIP-0112 `Allocation_Withdraw`, without a grant.

Tests: `test_liquidity_lifecycle_mints_refunds_burns`, `test_withdrawal_batch_skips_below_min_payout`, `test_withdrawal_limits_supply_and_dust`, `test_withdrawal_terms_rejected_at_request`, `test_expired_requests_skip_and_recover`.

How a trader signs the request on each wallet path: [architecture, who signs what](../../architecture.md#3-who-signs-what).

![Pool withdrawal flow](images/pool-withdraw-liquidity.png)
