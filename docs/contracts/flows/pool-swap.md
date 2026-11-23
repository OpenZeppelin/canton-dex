# Pool Swap

## `template PoolAccess`

| Choice | Controller | Action |
| --- | --- | --- |
| **`PoolAccess_RequestSwap`** (nonconsuming) | `trader` | Locks `amountIn` as a fixed sender leg at the input registry and creates a receipt-only allocation at the output registry carrying `minOut` in its metadata; both share the settlement id (`swapId`) that encodes the signed direction, amounts and deadline. |

## `template VenueDelegation`

| Choice | Controller | Action |
| --- | --- | --- |
| **`VenueDelegation_SettleSwaps`** (nonconsuming) | `venueOperator` | Exercises `Pool_SettleSwaps` with this delegation's operator. |
| **`VenueDelegation_CancelRequest`** (nonconsuming) | `venueOperator` | Exercises `Pool_CancelRequest`; refuses the reason `rejected`. |

## `template Pool`

| Choice | Controller | Action |
| --- | --- | --- |
| **`Pool_SettleSwaps`** (nonconsuming) | `dvv` and `venueOperator`, supplied by the delegation | Settles a batch of swaps in arrival order. For each, checks the output the operator attached against the trader's `minOut` and the curve on the live reserves, takes the full input into the pool account, pays the output from the pool's reserve holding and books `(+amountIn, −amountOut)`; one `SwapReceipt` per settled swap, citing the state the batch consumed. |
| **`Pool_CancelRequest`** (nonconsuming) | `dvv` and `venueOperator`, supplied by the delegation | Cancels a request's remaining allocations as executor with the reason under `cancelReasonKey`; a swap cites its input and its receipt together. |

*Notes*:

- The operator attaches `amountOut = calculateSwapOutput inputDecimals outputDecimals feeBps reserveIn reserveOut amountIn`, the floored constant-product output after the fee on the input. The pool accepts any output at or below that reference and at or above `minOut`; above the reference or off the output grid is skipped `OutputOffCurve`, below `minOut` is `BelowMinOut`, zero is `OutputNotPositive`. The LP supply is untouched.
- Swaps in one batch price one after another on the reserves the previous one left; a skipped swap keeps its position in the result and its allocations.
- A swap skipped for a transient cause is requeued by the backend and cancelled with `limit` after the retry cap; one skipped for a non-transient cause (grant, terms, deadline) is cancelled at once. A cancel returns the input and releases the receipt permission without touching reserves. After the deadline the trader withdraws both allocations at the registries without any grant.

Tests: `test_swaps_settle_sequentially_at_reference`, `test_swap_output_bounded`, `test_swap_request_validates_terms_binds_allocations`, `test_swap_cancelled_or_recovered`, `test_swap_cancelled_as_pair`, `test_skipped_request_keeps_batch_order`, `test_cancel_refuses_foreign_allocation`, `test_swap_reference_rounds_down`.

![Swap flow](images/pool-swap.png)
