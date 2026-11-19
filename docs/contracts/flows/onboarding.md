# Onboarding

## `template PoolAccess`

`PoolAccess` is the trader's main entry point to the pool, following the [Vault Access pattern](https://github.com/Moonsong-Labs/canton-vaults/tree/main/patterns/01-vault-access).
The operator creates one per trader and pool once the trader has passed KYC off-ledger, so the grant is the on-ledger record of that approval.
Approved traders use its choices to request swaps and to deposit or withdraw liquidity while the grant remains active.

- **Signatory:** `venueOperator`.
- **Observer:** `trader`.

*Note*: All choices validate pool access and the current operator.

| Choice | Controller | Action |
| --- | --- | --- |
| **`PoolAccess_RequestSwap`** (nonconsuming) | `trader` | Creates swap input and receipt allocations. |
| **`PoolAccess_RequestLiquidityDeposit`** (nonconsuming) | `trader` | Creates base and quote deposit allocations and an LP receipt allocation. |
| **`PoolAccess_RequestLiquidityWithdrawal`** (nonconsuming) | `trader` | Locks LP and authorizes receipt of base and quote. |

Each choice receives a `PoolConfig` and checks that its pool and operator match `PoolAccess`.

Settlement checks the grant again: every queued request names the grant it was made under, and `Pool_SettleDeposits` and `Pool_SettleWithdrawals` fail unless that grant is active and names the request's trader, this pool and its operator.

Archiving a `PoolAccess` therefore blocks new requests and the settlement of pending ones. Revoking a trader entirely means archiving each of their grants. Funds locked by a blocked request return after its deadline through CIP-0112 `Allocation_Withdraw`, which the trader exercises directly at each token registry without any grant.

![Onboarding flow](images/onboarding.png)
