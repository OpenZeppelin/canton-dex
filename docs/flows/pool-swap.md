# Pool Swap

An approved `trader` requests a swap through the `PoolAccess` granted during [onboarding](onboarding.md); `venueOperator` later settles it with an active `VenueDelegation` signed by `dvv`.

## `template VenueDelegation`

Lets the operator settle swaps and return rejected funds with the pool authority's permission.

- **Signatory:** `dvv`.
- **Observer:** `venueOperator`.

| Choice | Controller | Action |
| --- | --- | --- |
| **`VenueDelegation_SettleBatch`** (nonconsuming) | `venueOperator`. | Calls `Pool_Swap` with this delegation and each trader's access evidence. |
| **`VenueDelegation_CancelRequest`** (nonconsuming) | `venueOperator`. | Uses `dvv`'s existing authorization to cancel both request allocations atomically through `Allocation_Cancel`, without requiring current access, KYC or another trader signature. |

## `template Pool`

Settles the batch against the current `PoolConfig` and `PoolState`.

- **Signatory:** `dvv`.
- **Observer:** `venueOperator`.

| Choice | Controller | Action |
| --- | --- | --- |
| **`Pool_Swap`** (nonconsuming) | `venueOperator`. | Verifies the active delegation and each trader's access and KYC, then prices each swap in order, checks `minOut` and the deadline, allocates the pool's legs, and settles both tokens through CIP-0112. |

The pool requires a delegation signed by its `dvv`, matching this pool and operator. Direct operator calls must supply the same delegation and access evidence; `dvv` alone cannot exercise the choice. The pool's signatory authorization covers the native token effects.

After `settlementDeadline`, the trader can exercise **`PoolAccess_RecoverAllocations`** on `PoolAccess` to recover unsettled allocations through `Allocation_Withdraw`. This requires current access and KYC.

`minOut` is signed in the input allocation metadata. The input reserves the swap amount; the output authorizes receipt. Both start without transfer legs, which settlement supplies in full after checking the minimum.

The transfers, one `SwapReceipt` per swap, and one replacement `PoolState` for the batch commit atomically.

## Early cancellation

Before the deadline, the backend schedules early cancellation for an identified request whose access/KYC screening fails or whose signed `minOut` cannot be met. It records a durable cancellation intent and marks the request `CANCELLING` before submitting `VenueDelegation_CancelRequest` as `venueOperator`. An unresolved settlement submission must be recovered first; it is not treated as a rejection.

The choice requires two distinct allocations for the same pool, settlement and authorizer. It calls `Allocation_Cancel` with `dvv` as actor and requires both cancellations to complete in one transaction. This returns the input to its original owner and closes the receipt authorization; it does not change reserves or `PoolState`, or create a `SwapReceipt`.

Native cancellation metadata carries only `SCREENING_FAILED` or `SLIPPAGE_EXCEEDED`.

The backend marks the request `CANCELLED` only after confirming both native cancellations. If the response is lost, it recovers or replays the same stored command ID. If command preparation fails or the first cancellation submission is definitively rejected, it clears the intent and returns the request to `BLOCKED`, or `EXPIRED` after its deadline. A replay rejection alone does not prove that the original submission failed. Other rejections do not automatically trigger early cancellation; the trader's expired-allocation recovery remains a separate path.

## `template SwapReceipt`

Records the settled terms, actual output, allocations, and batch reference.

- **Signatory:** `dvv`.
- **Observers:** `venueOperator` and `trader`.

Diagram source: [pool-swap.puml](pool-swap.puml). The DEX app renders it under Dev -> Docs -> Daml flows.
