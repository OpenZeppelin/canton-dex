# Pool Creation

`venueOperator` proposes the pool's tokens, factories and fee; `dvv` approves it and sets the initial ratio (quote units per base unit).

In the webapp, the operator submits from **Pools** and DVV reviews from
**New pool proposals**. DVV enters an **Initial price** to accept, or rejects the
proposal. The backend submits with DVV's service identity and grants the operator
settlement authority after creation.

## `template PoolProposal`

Stores the proposed settings and factory reference.

- **Signatories:** `venueOperator`; also `settings.dvv` when accepted.
- **Observer:** `settings.dvv`.

| Choice | Controller | Action |
| --- | --- | --- |
| **`PoolProposal_Accept`** | `settings.dvv`. | Consumes the pending proposal, creates its accepted successor with the initial ratio, and calls `PoolFactory_CreatePool`. |
| **`PoolProposal_Reject`** | `settings.dvv`. | Consumes a pending proposal. |
| **`PoolProposal_Withdraw`** | `venueOperator`. | Consumes a pending proposal. |

## `template PoolFactory`

- **Signatory:** `dvv`.
- **Observer:** `venueOperator`.

| Choice | Controller | Action |
| --- | --- | --- |
| **`PoolFactory_ProposePool`** (nonconsuming) | `venueOperator`. | Validates settings and creates a pending `PoolProposal`. |
| **`PoolFactory_CreatePool`** (nonconsuming) | `dvv` and `venueOperator`, through `PoolProposal_Accept`. | Validates and archives the accepted proposal; creates `Pool`, `PoolConfig` and `PoolState` atomically. |

A per-pool [operator succession](pool-swap.md#operator-succession) preserves pool-creation authority. The legacy venue-wide CLI retires the previous operator's factories; pending proposals cannot be accepted through a retired factory.

Diagram source: [pool-creation.puml](pool-creation.puml). The DEX app renders it under Dev -> Docs -> Daml flows.

## Created pool contracts

### `template Pool`

Fixes the base, quote and LP instruments, their precision and CIP-0112 factories. The approved proposal's `poolId` determines the LP instrument ID (`lp:<poolId>`) and both reserve account IDs.

`baseAccount` and `quoteAccount` have `dvv` as owner and no provider. Base and quote retain their token issuers as admins; the LP instrument has `dvv` as admin and 10 decimals.

- **Signatory:** `dvv`.
- **Observers:** none.
- **Lifecycle:** Remains active across settlements, configuration changes and [operator changes](pool-swap.md#operator-succession).

| Choice | Controller | Action |
| --- | --- | --- |
| **`Pool_Settle`** (nonconsuming) | `venueOperator` argument. | Settles an ordered batch of [swaps](pool-swap.md), [deposits with LP minting](pool-provide-liquidity.md), or [LP redemption with burning](pool-withdraw-liquidity.md), and replaces `PoolState` once. |

`SettlementBatch` selects one operation family: `SettlementBatch_Swap`, `SettlementBatch_Deposit` or `SettlementBatch_Withdrawal`. A batch cannot mix families. The matching `SettlementResult` variant preserves that family's receipt IDs, actual swap outputs or liquidity outcomes, and replacement state.

The settlement choice requires that `PoolConfig` names the controlling operator and that an active delegation signed by `dvv` grants it this pool. It also requires current access and KYC from that operator for every trader. `VenueDelegation_Settle` forwards the batch and that evidence; direct operator calls undergo the same checks. Revoking the delegation prevents its use on either path. `dvv` alone cannot exercise the choice.

`dvv` remains the pool signatory and sole allocation executor, so its authorization covers the native token effects within the choice. This restriction applies to `Pool_Settle`; it does not change `dvv`'s permissions on the token registries.

### `template PoolConfig`

Stores the current operator, the swap fee and the initial ratio.

- **Signatory:** `dvv`.
- **Observer:** `venueOperator`, the current operator.

| Choice | Controller | Action |
| --- | --- | --- |
| **`PoolConfig_GetPool`** (nonconsuming) | `venueOperator`. | Returns the pool to `PoolAccess` choices, so only access from the current operator can read it. |
| **`PoolConfig_Update`** | `dvv`. | Replaces the configuration with a new fee, preserving the operator and initial ratio. |

[`VenueDelegationProposal_Accept`](pool-swap.md#operator-succession) replaces the configuration with a new operator, preserving the fee and initial ratio.

### `template PoolState`

Tracks reserves, their backing holding IDs and total LP supply. All amounts start at zero, with no holdings. The first [settled deposit](pool-provide-liquidity.md) creates the reserve holdings.

- **Signatory:** `dvv`.
- **Observers:** none.
- **Lifecycle:** Replaced once per swap batch or liquidity settlement.
