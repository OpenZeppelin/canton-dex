# Onboarding

## `template PoolAccess`

`PoolAccess` is the trader's main entry point to the pool, following the [Vault Access pattern](https://github.com/Moonsong-Labs/canton-vaults/tree/main/patterns/01-vault-access).
The operator creates one per trader and pool through `VenueDelegation_GrantPoolAccess` once the trader has passed KYC off-ledger, so the grant is the on-ledger record of that approval.
Approved traders use its choices to request swaps and to deposit or withdraw liquidity while the grant remains active.

- **Signatory:** `dvv`.
- **Observer:** `trader`.

*Note*: All choices validate pool access.

| Choice | Controller | Action |
| --- | --- | --- |
| **`PoolAccess_RequestSwap`** (nonconsuming) | `trader` | Creates swap input and receipt allocations. |
| **`PoolAccess_RequestLiquidityDeposit`** (nonconsuming) | `trader` | Creates base and quote deposit allocations and an LP receipt allocation. |
| **`PoolAccess_RequestLiquidityWithdrawal`** (nonconsuming) | `trader` | Locks LP and authorizes receipt of base and quote. |

Each choice receives a `PoolConfig` and checks that its pool and `dvv` match `PoolAccess`.

Settlement checks the grant again: every queued request names the grant it was made under, and `Pool_SettleDeposits` and `Pool_SettleWithdrawals` settle it only if that grant is active and names the request's trader, this pool and its `dvv`. After an operator handover, the same grant works for new and pending requests.

Archiving a `PoolAccess` through `VenueDelegation_RevokePoolAccess` therefore blocks new requests and the settlement of pending ones. Revoking a trader entirely means archiving each of their grants. Funds locked by a blocked request return after its deadline through CIP-0112 `Allocation_Withdraw`, which the trader exercises directly at each token registry without any grant.

![Onboarding flow](images/onboarding.png)
