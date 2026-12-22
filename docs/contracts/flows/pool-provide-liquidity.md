# Pool Provide Liquidity

## `template PoolAccess`

| Choice | Controller | Action |
| --- | --- | --- |
| **`PoolAccess_RequestLiquidityDeposit`** (nonconsuming) | `trader` | Locks the base and quote budgets and authorizes LP receipt under `minLpOut`; the settlement id (`depositId`) encodes the signed terms. |

## `template VenueDelegation`

| Choice | Controller | Action |
| --- | --- | --- |
| **`VenueDelegation_SettleDeposits`** (nonconsuming) | `venueOperator` | Exercises `Pool_SettleDeposits` with this delegation's operator. |

## `template Pool`

| Choice | Controller | Action |
| --- | --- | --- |
| **`Pool_SettleDeposits`** (nonconsuming) | `dvv` and `venueOperator`, supplied by the delegation | Settles a batch of deposits: for each, takes the proportional amounts (rounded up), refunds the rest of the budgets, mints the shares (rounded down) and grows the reserves; one `LiquidityReceipt` per settled request. |

*Notes*:

- Every deposit meets a funded pool: the seed settled at acceptance is the locked supply, so there is no first deposit and no initial-ratio clamp. Shares are `min(base / baseReserve, quote / quoteReserve) · lpTokenSupply` rounded down; the amounts charged for them round up to each token's precision.
- Each queued request names the trader's `PoolAccess`; a grant that does not match skips the request and an archived grant fails the batch. A deposit below `minLpOut` or outside the signed ratio band is skipped (`BelowMinLpOut`, `RatioOutOfBand`), as is one with altered terms, an expired deadline or a mismatched allocation. The backend retries a skipped deposit or returns its funds through `VenueDelegation_CancelRequest`.
- Expired allocations are recovered directly through CIP-0112 `Allocation_Withdraw`, without a grant.

Tests: `test_liquidity_lifecycle_mints_refunds_burns`, `test_rounding_favours_pool`, `test_deposit_batch_skips_below_min_lp`, `test_ratio_bounds_enforced_at_settlement`, `test_deposit_terms_rejected_at_request`, `test_duplicate_pool_id_lets_shares_redeem_across_pools`.

How a trader signs the request on each wallet path: [architecture, who signs what](../../architecture.md#3-who-signs-what).

![Provide liquidity flow](images/pool-provide-liquidity.png)
