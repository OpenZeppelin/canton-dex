# Pool Swap

An approved `trader` requests a swap through the `PoolAccess` granted during [onboarding](onboarding.md); the pool's current `venueOperator` later settles it with an active `VenueDelegation` signed by `dvv`.

## `template VenueDelegation`

Lets the operator settle swaps and return rejected funds with the pool authority's permission.

- **Signatory:** `dvv`.
- **Observer:** `venueOperator`.

| Choice | Controller | Action |
| --- | --- | --- |
| **`VenueDelegation_Settle`** (nonconsuming) | `venueOperator`. | Checks each trader's access and KYC, then calls `Pool_Settle` with `SettlementBatch_Swap` and the grant's DVV authorization. |
| **`VenueDelegation_CancelRequest`** (nonconsuming) | `venueOperator`. | Uses `dvv`'s existing authorization to cancel the request's remaining allocations atomically through `Allocation_Cancel`, without requiring current access, KYC or another trader signature. |
| **`VenueDelegation_ProposeSuccessor`** | `dvv`. | Consumes this grant and creates a [`VenueDelegationProposal`](#operator-succession) for a successor. |
| **`VenueDelegation_Revoke`** | `dvv`. | Consumes this grant without changing the pool or its allocations. |

## `template Pool`

Settles the batch against the current `PoolConfig` and `PoolState`.

- **Signatory:** `dvv`.
- **Observers:** none.

| Choice | Controller | Action |
| --- | --- | --- |
| **`Pool_Settle`** (nonconsuming) | `dvv` and the `venueOperator` argument. | For `SettlementBatch_Swap`, verifies the operator in `PoolConfig`, prices each swap in order, checks `minOut` and the deadline, allocates the pool's legs, and settles both tokens through CIP-0112. |

`SettlementBatch_Swap` contains the batch ID and ordered swap requests; access evidence passed to `VenueDelegation_Settle` follows the same request order. The choice returns `SettlementResult_Swap` with the replacement state, swap receipt IDs and actual output amounts.

An operator acting alone must use an active `VenueDelegation` and pass its access and KYC checks. Direct `Pool_Settle` calls require both `dvv` and the configured operator, and do not run those delegation checks; neither party alone can exercise the choice. DVV authorization covers the native token effects.

After `settlementDeadline`, the trader can exercise **`PoolAccess_RecoverAllocations`** on `PoolAccess` to recover unsettled allocations through `Allocation_Withdraw`. This requires current access and KYC from the operator that `PoolConfig` names.

`PoolAccess_RequestSwap` derives tokens, reserve accounts and settlement executors from the pool authenticated through `PoolConfig` and the trader's access. The caller supplies signed terms, not a route.

`minOut` is signed in the input allocation metadata. The input reserves the swap amount; the output authorizes receipt. Both start without transfer legs, which settlement supplies in full after checking the minimum.

The transfers, one `SwapReceipt` per swap, and one replacement `PoolState` for the batch commit atomically.

## Early cancellation

Before the deadline, the backend schedules early cancellation for an identified request whose access/KYC screening fails or whose signed `minOut` cannot be met. It records a durable cancellation intent and marks the request `CANCELLING` before submitting `VenueDelegation_CancelRequest` as `venueOperator`. An unresolved settlement submission must be recovered first; it is not treated as a rejection.

The choice accepts a nonempty list of at most three distinct allocation IDs, covering the request's remaining allocations. They must share this pool, settlement and authorizer, with `dvv` as sole executor. It calls `Allocation_Cancel` with `dvv` as actor and requires every submitted cancellation to complete in one transaction. For a swap, this returns any remaining input to its original owner and closes any remaining receipt authorization; it does not change reserves or `PoolState`, or create a `SwapReceipt`.

Native cancellation metadata carries only `SCREENING_FAILED`, `SLIPPAGE_EXCEEDED` or, after an [operator change](#operator-succession), `OPERATOR_CHANGED`.

The backend marks the request `CANCELLED` only after ledger evidence confirms release of both allocations. It combines prior native withdrawals with matching cancellations and submits only allocations without confirmed release. Absence from the active contract set is not release evidence. If the response is lost, it recovers or replays the same stored command ID. If command preparation fails or the first cancellation submission is definitively rejected, it clears the intent and returns the request to `BLOCKED`, or `EXPIRED` after its deadline. A replay rejection alone does not prove that the original submission failed. Other rejections do not automatically trigger early cancellation; the trader's expired-allocation recovery remains a separate path.

## `template SwapReceipt`

Records the settled terms, actual output, allocations, and batch reference.

- **Signatory:** `dvv`.
- **Observers:** `venueOperator` and `trader`.

## Operator succession

`dvv` can replace the operator through a proposal for each pool. The pool, its reserves and LP supply stay in place. The handover applies to swap and liquidity requests alike.

### `template VenueDelegationProposal`

Offers the operation of one pool to a successor.

- **Signatory:** `dvv`.
- **Observer:** `successor`.

| Choice | Controller | Action |
| --- | --- | --- |
| **`VenueDelegationProposal_Accept`** | `successor`. | Requires that the current `PoolConfig` names `previousOperator`. Replaces it with the successor, preserving the fee and initial ratio, and creates the successor's `VenueDelegation` in the same transaction. |
| **`VenueDelegationProposal_Reject`** | `successor`. | Consumes the proposal. |
| **`VenueDelegationProposal_Withdraw`** | `dvv`. | Consumes the proposal. |

`VenueDelegation_ProposeSuccessor` consumes the current grant when it creates the proposal, so the previous operator cannot settle or cancel through that grant. If the grant is already revoked, `dvv` creates the proposal directly. Rejection or withdrawal does not restore the grant.

Until acceptance, `PoolConfig` names the previous operator, so its `PoolAccess` remains valid, including for recovery. After acceptance, only `PoolAccess` and `KycAttestation` from the successor are valid. The successor approves each trader again.

The backend pauses the selected pool before proposing. After acceptance, it confirms settlements and native allocation releases that already committed for that pool. It then cancels the remaining allocations of each unresolved request with `VenueDelegation_CancelRequest` on the successor's grant and `OPERATOR_CHANGED`. The successor does not settle requests of the previous operator. A request becomes `CANCELLED` only after the ledger confirms the release of all its allocations. The pool can resume only after no request of the previous operator remains. Other pools keep their operators and continue operating.

DVV proposes from each row in **Active pools** and can withdraw that pool's active proposals, including earlier duplicates. The nominated operator opens **Succession invitation** from its notification to accept, decline and track the handover; it does not see the DVV panel. Acceptance is confirmed on the ledger before backend activation; `operatorReady` reports that activation separately. Different pools can have different operators. The legacy CLI retains its all-pools flow.

Before creating a proposal, the backend checks for an active proposal and replaces the selected pool's `PoolConfig` with identical values in the same transaction, so competing proposals cannot both commit. New trader quotes and transaction preparations use the pool's current operator; submission resolves the pool from its stored preparation. Persisted commands retain their original signing identity during recovery, including after a restart; their authorization is not rewritten for the successor.

Diagram source: [pool-swap.puml](pool-swap.puml). The DEX app renders it under Docs → Daml flows.
