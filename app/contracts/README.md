# Canton DEX contracts

The on-ledger half of the venue. A pool is created by proposal and acceptance and is funded from
its first moment. Traders request swaps, deposits and withdrawals through an access grant. The
operator settles the requests in batches, or returns them early, through a delegation that
carries the DVV's authority. Every asset moves through CIP-0112 V2 allocations.

| Field | Value |
|---|---|
| Package | `canton-dex-ri` |
| Modules | `Pool`, `PoolFactory`, `VenueDelegation`, `Lib.Swap`, `Lib.Liquidity`, `Lib.Tokens`, `Lib.Math`, `Errors` |
| Version | `0.1.0` |
| Status | Pre-release; unaudited |

| To find | Read |
|---|---|
| Why the venue is designed this way | [`docs/dex.md`](../../docs/dex.md) |
| Each flow, choice by choice | [`docs/contracts/flows/`](../../docs/contracts/flows/) |
| What a submitter must disclose and prepare | [`integration-guide.md`](integration-guide.md) |
| What the backend owes the contracts | the `OFF-n` list of [`artifacts/03-invariants.md`](../../artifacts/03-invariants.md) |
| Every signature | the generated reference (see [Build](#build)) |

The [test-token faucet](demo/faucet/) is a separate demo package, `canton-dex-test-faucet`, for
LocalNet only, described in [`docs/contracts/flows/faucet.md`](../../docs/contracts/flows/faucet.md).
It is not part of the venue: the same scripts test it, but its DAR goes to `app/build/demo-dars/`,
so deploying `app/build/dars/` never uploads it.

## What it provides

![Venue contracts and who acts on them](../../docs/contracts/images/contracts-overview.svg)

The DVV signs every template except `PoolProposal`, which the operator signs.

| Template (module) | What it is | Choices (controller) |
|---|---|---|
| `PoolFactory` (`PoolFactory`) | The entry point for proposing pools; names the current operator | `PoolFactory_ProposePool` (operator) |
| `PoolProposal` (`PoolFactory`) | Proposed settings and the seed, until accepted, rejected or withdrawn | `PoolProposal_Accept`, `PoolProposal_Reject` (DVV); `PoolProposal_Withdraw` (operator) |
| `Pool` (`Pool`) | The pool's fixed identity: its three tokens, its reserve account and the locked LP supply | `Pool_SettleSwaps`, `Pool_SettleDeposits`, `Pool_SettleWithdrawals`, `Pool_CancelRequest` (DVV and operator together) |
| `PoolConfig` (`Pool`) | The swap fee, the registries' factories and the current operator | `PoolConfig_Update` (DVV); `PoolConfig_GetPool` (operator) |
| `PoolState` (`Pool`) | The reserves, the LP supply and the one holding backing each reserve | none |
| `PoolAccess` (`Pool`) | One trader's grant for one pool | `PoolAccess_RequestSwap`, `PoolAccess_RequestLiquidityDeposit`, `PoolAccess_RequestLiquidityWithdrawal` (trader) |
| `VenueDelegation` (`VenueDelegation`) | The DVV's standing authority to the current operator | `VenueDelegation_GrantPoolAccess`, `_RevokePoolAccess`, `_SettleSwaps`, `_SettleDeposits`, `_SettleWithdrawals`, `_CancelRequest` (operator); `_Revoke`, `_Handover`, `_AdoptPools` (DVV) |
| `SwapReceipt`, `LiquidityReceipt` (`Pool`) | One per settled request and one for the seed, citing the state the batch consumed | none |

The library modules carry the rest:

- `Lib.Swap`, `Lib.Liquidity`: the terms a trader signs (`SwapTerms`, `DepositTerms`,
  `WithdrawalTerms`, `SeedTerms`) and the settlement ids that bind the allocations to them
  (`swapId`, `depositId`, `withdrawalId`, `seedId`).
- `Lib.Tokens`: `SkipReason`, `CancelReason` and the cancel-reason metadata key; with
  `BatchResult` in `Pool`, what the operator reads back from a batch and writes on a cancel. The
  keys that carry a request's minimums are in `Lib.Swap` and `Lib.Liquidity`.
- `Lib.Math`: `calculateSwapOutput`, `liquidityRatio` and `initialLpSupply`, the swap reference
  the operator attaches and the exact, directed rounding every amount uses.
- `Errors`: the message constant of every `assertMsg`, for matching failures by text.

## Requests

![Life of a swap, deposit or withdrawal request](../../docs/contracts/images/request-lifecycle.svg)

A request is a set of allocations the trader locks under terms it signs. The settlement id
encodes those terms and binds the allocations to the pool, with the DVV as their executor.

| | Swap | Deposit | Withdrawal |
|---|---|---|---|
| Choice on `PoolAccess` | `PoolAccess_RequestSwap` | `PoolAccess_RequestLiquidityDeposit` | `PoolAccess_RequestLiquidityWithdrawal` |
| Signed terms | direction, `amountIn`, `minOut` | `maxBaseAmount`, `maxQuoteAmount`, `minLpOut`, `minRatio`, `maxRatio` | `lpAmount`, `minBaseOut`, `minQuoteOut` |
| Allocations locked | input: a fixed leg of `amountIn` to the pool account; output: a receipt carrying `minOut` | base and quote: budgets up to the maximums; LP: a receipt carrying `minLpOut` | LP: a fixed leg of `lpAmount` to the burn account; base and quote: receipts carrying the minimums |
| At settlement | the operator attaches `amountOut`; the pool accepts it from `minOut` up to `calculateSwapOutput` | the pool computes the shares, rounded down, and their cost, rounded up; it checks `minLpOut` and the ratio band | the pool computes the pro-rata payouts, rounded down; it checks the minimums and the circulating supply |
| Settlement id | `swapId` | `depositId` | `withdrawalId` |

Each request's terms also carry a `requestId` and the `settlementDeadline`. A request that fails
one of its own checks is skipped and keeps its allocations; the `SkipReason` table is in the
[integration guide](integration-guide.md#settling-a-batch).

## Adopt it

The sequence is the lifecycle the test suite runs; every block mirrors
[`tests/daml/Fixtures.daml`](tests/daml/Fixtures.daml) and is Daml Script.

1. The DVV creates the factory and the delegation naming the operator.

   ```daml
   factoryCid <- submit dvv $ createCmd PoolFactory with dvv; venueOperator
   delegationCid <- submit dvv $ createCmd VenueDelegation with dvv; venueOperator
   ```

2. The seed provider, any party, locks both seed amounts at the reserve registries, each as a
   committed allocation with the full amount as budget, bound to the factory and the seed terms
   with the DVV as executor.

   ```daml
   let settlement = seedSettlement factoryCid settings terms
       account = basicAccount provider
       allocateSeed token budget inputHoldingCids = do
         requestedAt <- getTime
         result <- submit (actAs provider <> discloseMany disclosures) $
           exerciseCmd token.allocationFactory AI.AllocationFactory_Allocate with
             settlement; requestedAt; inputHoldingCids
             allocation = allocationSpec token account terms.settlementDeadline []
               (iterationFunding token budget) emptyMetadata
             actors = accountParties token.instrument.admin account; extraArgs = emptyArgs
         let AI.AllocationInstructionResult_Completed cid = result.output
         pure cid
   baseAllocation <- allocateSeed (tokenWith settings.baseToken settings.factories.base)
     terms.baseAmount [baseHoldingCid]
   quoteAllocation <- allocateSeed (tokenWith settings.quoteToken settings.factories.quote)
     terms.quoteAmount [quoteHoldingCid]
   let seed = PoolSeed with provider; terms; baseAllocation; quoteAllocation
   ```

3. The operator proposes, reading as the DVV so the seed allocations are visible; the DVV
   accepts with the reserve registries' issuer arguments and receives the pool, its
   configuration, its funded state and the seed receipt.

   ```daml
   proposalCid <- submit (actAs venueOperator <> readAs dvv) $
     exerciseCmd factoryCid PoolFactory_ProposePool with settings; seed
   pool <- submit (actAs dvv <> readAs [baseRegistrar, quoteRegistrar]) $
     exerciseCmd proposalCid PoolProposal_Accept with
       seedArgs = SeedTokenArgs with base = assetArgs; quote = assetArgs
   ```

4. The operator grants a trader access to the pool through the delegation.

   ```daml
   accessCid <- submit (actAs venueOperator <> readAs dvv) $
     exerciseCmd delegationCid VenueDelegation_GrantPoolAccess with
       configCid = pool.configCid; trader
   ```

5. The trader requests, with the rules of the registries the request touches, the `Pool` and its
   `PoolConfig` disclosed. The deposit and withdrawal choices take the same shape with their own
   terms.

   ```daml
   request <- submit (actAs trader <> discloseMany disclosures) $
     exerciseCmd accessCid PoolAccess_RequestSwap with
       configCid = pool.configCid; terms; inputHoldingCid
       inputAllocationArgs = emptyArgs; outputAllocationArgs = emptyArgs
   ```

6. The operator settles a batch through the delegation, alone, reading as the DVV, with the
   registries, the pool, the configuration and the two holdings of the cited state disclosed.
   For a swap it attaches the reference output. The result carries the successor state and one
   outcome per request, in order.

   ```daml
   let amountOut = calculateSwapOutput inputDecimals outputDecimals feeBps reserveIn reserveOut terms.amountIn
   result <- submit (actAs venueOperator <> readAs dvv <> discloseMany disclosures) $
     exerciseCmd delegationCid VenueDelegation_SettleSwaps with
       poolCid = pool.poolCid
       batch = Pool_SettleSwaps with
         venueOperator; configCid = pool.configCid; stateCid = pool.stateCid
         requests = [SwapBatchRequest with accessCid; request; amountOut; tokenArgs = swapArgs]
         meta = emptyMetadata
   ```

7. The operator returns a request early with one of the documented reasons, citing its
   settlement id and its remaining allocation cids. A swap cites its input and its receipt
   together.

   ```daml
   submit (actAs venueOperator <> readAs dvv <> discloseMany disclosures) $
     exerciseCmd delegationCid VenueDelegation_CancelRequest with
       poolCid = pool.poolCid
       cancel = Pool_CancelRequest with
         venueOperator; settlementId = swapId request.terms
         allocationCids = swapAllocations request; reason = Limit; cancelArgs = emptyArgs
   ```

8. The DVV replaces the operator in one transaction and brings a pool it left out under the
   new operator afterwards.

   ```daml
   result <- submit dvv $ exerciseCmd delegationCid VenueDelegation_Handover with
     newOperator; factoryCid
     pools = [PoolHandover with configCid = pool.configCid; stateCid = pool.stateCid]
   adopted <- submit dvv $ exerciseCmd result.delegationCid VenueDelegation_AdoptPools with
     pools = [PoolHandover with configCid = other.configCid; stateCid = other.stateCid]
   ```

## Authority and lifecycle

The DVV is the executor of every allocation. The `Pool` settle and cancel choices name the
operator as a controller argument beside the DVV. The delegation fills that argument from its own
field, whatever the batch names, so the operator reaches those choices only through the
delegation: it submits alone and reads as the DVV (`test_settle_requires_delegation`). A trader
acts only through the request choices on its grant, and after the deadline withdraws its
allocations at each registry without any venue contract. How the DVV signs its own transactions
is a deployment decision the package cannot enforce (see [Security caveats](#security-caveats)).

| Action | Archives | Creates |
|---|---|---|
| `PoolProposal_Accept` | the proposal; it settles the two seed allocations | `Pool`, `PoolConfig`, the funded `PoolState` and the seed's `LiquidityReceipt` |
| A batch that settles at least one request | `PoolState`, once | its successor and one receipt per settled request |
| A batch in which every request is skipped | nothing | nothing; the result returns the cited state cid |
| `PoolConfig_Update` | `PoolConfig` | its successor |
| `VenueDelegation_Handover` | the delegation, the factory and each listed pool's `PoolConfig` and `PoolState` | successors naming the new operator |
| `VenueDelegation_AdoptPools` | each listed pool's `PoolConfig` and `PoolState` | successors naming the delegation's operator |
| `VenueDelegation_Revoke` | the delegation | nothing |
| `VenueDelegation_RevokePoolAccess` | the grant | nothing |

`Pool` is never recreated, so pending allocations, which bind its cid, survive every action
above. A grant keeps its cid across a handover; the current operator revokes it with the pool's
current configuration.

The consumer supplies the issuer arguments (`ExtraArgs`) of each registry call, the output
amount of each swap, the cited configuration and state cids, and the disclosures listed in
[`integration-guide.md`](integration-guide.md).

## Limits

| Limit | Value |
|---|---|
| Requests in a batch | 1 to 20 (`maxSettlementBatchSize`), with no allocation twice |
| Swap fee | whole basis points from 0 to 9999 |
| Token precision | 0 to 10 decimals for base and quote; 10 for the LP token |
| Seed | each side below 10^14 and their product below 10^18, because the initial supply's square root is taken at 20 decimals (`Lib.Math.initialLpSupply`); a larger pool is seeded smaller and grown through deposits, which have no such limit |
| Trader | any party except the DVV and the pool's current operator |

## Compatibility

Daml SDK 3.7.1, `--target=2.4`. The package settles against the CIP-0112 Token Standard V2
interfaces (`splice-api-token-holding-v2`, `splice-api-token-allocation-v2`,
`splice-api-token-allocation-instruction-v2`, `splice-api-token-metadata-v1`,
`splice-token-standard-utils-2.0.0`), pinned by git ref in `daml.yaml`, and implements none of
them. The test suite runs against the OpenZeppelin CIP-0112 registry in `dars/`.

Upgrade policy: the first released DAR starts the `upgrades:` lineage; releases after it keep the
package name, append `Optional` fields only and must pass `dpm upgrade-check`, which CI does not
run yet. Until then template fields change freely.

## Build

```sh
make -C app build-contracts   # dpm build in a scratch copy; the DAR lands in app/build/dars/
make -C app test-contracts    # dpm test of app/contracts/tests against that DAR, and of the faucet
```

`multi-package.yaml` lists four packages: this one, its tests, the demo faucet and the faucet's
tests, so `dpm build --all` inside `app/contracts` builds them in place. Render the reference
from the doc comments after an in-place build, which creates the package database the generator
reads:

```sh
cd app/contracts
DAML_PACKAGE=. dpm build
dpm damlc docs --package-db .daml/package-database --output ../build/docs \
  --format markdown --doc-ext md $(find daml -name '*.daml')
```

## Depend on it

From a package directory under `app/`:

```yaml
data-dependencies:
  - ../build/dars/canton-dex-ri-0.1.0.dar
```

## Security caveats

Authority:

- The DVV's external signing keys are not bound by the pool choices; the consortium's confirmation
  threshold and its commitment to use them only for the listed transactions are the control.
- The ledger enforces neither one pool per `poolId` or instrument pair nor one active delegation
  per venue: two pools with one `poolId` both accept and share the LP instrument and account, so
  shares minted by one redeem against the other's reserves and the other pool's providers can no
  longer withdraw in full. The backend and the DVV's tooling enforce uniqueness before proposing
  and accepting.
- A cancel is not bound to a cause. `Pool_CancelRequest` checks the allocations and their
  settlement id, not the reason, the deadline or which operator the pool's configuration names:
  it cites no configuration, so any active delegation of the DVV can return any pending request
  with any of the six reasons. The reason is recorded on each cancelled allocation, so the trader
  and the DVV's hosts can check afterwards whether it was justified.
- `VenueDelegation_GrantPoolAccess` creates a new grant on every call, and settlement accepts any
  grant naming the pool, the DVV and the trader. The operator's backend, which issues the grants,
  is trusted not to issue two for the same trader and pool; revoking a trader means revoking
  every grant they hold for the pool.
- Pause exists only in the backend: a batch submitted while paused settles.

Settlement and cancel:

- The pool accepts any swap output from `minOut` up to the reference. An operator that attaches
  less than the reference leaves the difference in the reserves, with the liquidity providers
  (`test_swap_output_bounded`).
- A settle command names the `PoolState` it settles against and discloses that state's two
  reserve holdings. Every batch that settles a request replaces all three, so a command built
  from an older state is rejected: the contracts it names are already archived. Build each batch
  from the `stateCid` the previous result returned.
- An archived grant, allocation or holding in a batch aborts the whole batch at fetch; only a
  request's own checks skip. The reference backend therefore dry-runs each batch off ledger
  before submitting it and defers the requests the pool would skip. After a rejected submission
  it looks for the ended grant or archived allocation, drops that request and puts the others
  back in the queue.
- Cancel only cids a request choice returned. `cancelAllocations` admits an allocation whose
  reported admin is one of the pool's token admins and signed it, bound to the request's own
  settlement; any other cid fails `eAllocationAdminNotSignatory` or
  `eAllocationSettlementMismatch`. The pin exists because `Allocation_Cancel` runs the
  implementing template's code with the DVV's authority.
- The both-legs rule applies to swap cancels only; a deposit or withdrawal can be cancelled one
  allocation at a time. Cancel every allocation of it that is still active: once some are
  cancelled the request can no longer settle, and the rest stay locked until their deadline.

Pool creation and configuration:

- Factory cids in a proposal or a configuration update are exercised by the DVV through
  `PublicFetch` and checked against the instrument admin, nothing more; the DVV's tooling
  verifies they are the known registries' contracts before signing.
- `PoolProposal_Reject` and `PoolProposal_Withdraw` both leave the seed locked until its deadline.
  Rejection exercises no seed allocation, because the admins that would vouch for the allocations
  are named by the proposal itself; the provider recovers the seed with `Allocation_Withdraw`.

Registries and what the package leaves out:

- The suite relies on registry behaviour: one merged holding per settlement, budget refund in the
  same transaction, executor cancel, admin-signed allocations, template pinning at settlement. A
  registry with other behaviour needs its own run of the suite before listing.
- LP tokens are ordinary holdings of the DVV's registry; whether they transfer outside the venue
  is the adopter's policy.
- No auditor is implemented. The contracts provide the means: receipts citing the consumed state,
  skip lists in every result, reason codes under `cancelReasonKey`, and
  `excludedNoConfirmationKey` in a batch's `meta`, which nothing on ledger reads.
