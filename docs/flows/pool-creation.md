# Pool Creation

`venueOperator` proposes the pool's tokens, factories and fee; `dvv` approves it and sets the initial ratio (quote units per base unit).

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

Diagram source: [pool-creation.puml](pool-creation.puml). The DEX app renders it under Dev -> Docs -> Daml flows.

## Created pool contracts

### `template Pool`

Fixes the base, quote and LP instruments, their precision and CIP-0112 factories. The approved proposal's `poolId` determines the LP instrument ID (`lp:<poolId>`) and both reserve account IDs.

`baseAccount` and `quoteAccount` have `dvv` as owner and no provider. Base and quote retain their token issuers as admins; the LP instrument has `dvv` as admin and 10 decimals.

- **Signatory:** `dvv`.
- **Observer:** `venueOperator`.
- **Lifecycle:** Remains active across settlements and configuration changes.

| Choice | Controller | Action |
| --- | --- | --- |
| **`Pool_Swap`** (nonconsuming) | `venueOperator`. | Settles a [swap batch](pool-swap.md) and replaces `PoolState`. |
| **`Pool_AddLiquidity`** (nonconsuming) | `venueOperator`. | Settles [deposits](pool-provide-liquidity.md), mints LP tokens and replaces `PoolState`. |
| **`Pool_WithdrawLiquidity`** (nonconsuming) | `venueOperator`. | Settles [LP redemption](pool-withdraw-liquidity.md), burns LP tokens and replaces `PoolState`. |

Each settlement choice requires an active delegation signed by `dvv` for this pool and operator, plus current access and KYC for every trader. `VenueDelegation` forwards that evidence; direct operator calls undergo the same checks. Revoking the delegation prevents its use on either path. `dvv` alone cannot exercise these choices.

`dvv` remains the pool signatory and sole allocation executor, so its authorization covers the native token effects within each choice. This restriction applies to the pool choices; it does not change `dvv`'s permissions on the token registries.

### `template PoolConfig`

Stores the swap fee and initial ratio.

- **Signatory:** `dvv`.
- **Observer:** `venueOperator`.

| Choice | Controller | Action |
| --- | --- | --- |
| **`PoolConfig_Update`** | `dvv`. | Replaces the configuration with a new fee, preserving the initial ratio. |

### `template PoolState`

Tracks reserves, their backing holding IDs and total LP supply. All amounts start at zero, with no holdings. The first [settled deposit](pool-provide-liquidity.md) creates the reserve holdings.

- **Signatory:** `dvv`.
- **Observer:** `venueOperator`.
- **Lifecycle:** Replaced once per swap batch or liquidity settlement.
