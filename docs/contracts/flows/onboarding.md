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
| **`PoolAccess_RequestSwap`** (nonconsuming) | `trader` | Locks the input as a fixed leg of the full amount and creates the receipt allocation for the output, which carries `minOut`. |
| **`PoolAccess_RequestLiquidityDeposit`** (nonconsuming) | `trader` | Creates base and quote deposit allocations with the signed budgets and an LP receipt allocation carrying `minLpOut`. |
| **`PoolAccess_RequestLiquidityWithdrawal`** (nonconsuming) | `trader` | Locks the LP amount for burning and creates base and quote receipt allocations carrying the signed minimum payouts. |

Each choice receives a `PoolConfig` and checks that its pool and `dvv` match `PoolAccess`. The three registries' rules, the `Pool` and the `PoolConfig` are disclosed to the trader's submission.

Settlement checks the grant again: every queued request names the grant it was made under, and `Pool_SettleSwaps`, `Pool_SettleDeposits` and `Pool_SettleWithdrawals` settle it only if that grant names the request's trader, this pool and its `dvv`. A grant that does not match skips the request (`AccessMismatch`); an archived grant fails the batch. After an operator handover the same grant, with the same contract id, works for new and pending requests.

Archiving a `PoolAccess` through `VenueDelegation_RevokePoolAccess`, which the current operator exercises with the pool's current configuration, therefore blocks new requests and the settlement of pending ones. Revoking a trader entirely means archiving each of their grants. Funds locked by a blocked request return through the operator's early cancel (`VenueDelegation_CancelRequest`, reason `access`) or, after the deadline, through CIP-0112 `Allocation_Withdraw`, which the trader exercises directly at each token registry without any grant.

Tests: `test_access_granted_by_operator_used_by_trader`, `test_access_revoked_blocks_pool_only`, `test_access_requires_matching_configuration`, `test_grant_must_match_request`, `test_revoked_grant_blocks_settlement`.

Where an adopter's KYC/KYB and screening systems connect to this flow: [architecture, compliance](../../architecture.md#6-compliance).

![Onboarding flow](images/onboarding.png)
