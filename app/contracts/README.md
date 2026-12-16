# Canton DEX contracts

The on-ledger half of the venue: one `Pool` per instrument pair with its configuration and
funded reserve state, the DVV's delegation to the current operator, one access grant per
trader and pool, the trader's request choices, and the batch settlement and early return of
swaps, deposits and withdrawals over CIP-0112 V2 allocations.

| Field | Value |
|---|---|
| Package | `canton-dex-ri` |
| Modules | `Pool`, `PoolFactory`, `VenueDelegation`, `Lib.Swap`, `Lib.Liquidity`, `Lib.Tokens`, `Lib.Math`, `Errors` |
| Version | `0.1.0` |
| Status | Pre-release; unaudited |

The generated reference (see Build) carries every signature; this page names the symbols and
says what a consumer does with them. The [test-token faucet](demo/faucet/) is a separate
demo package, `canton-dex-test-faucet`, for LocalNet only: it is not part of the venue, is tested by
the same scripts, has its DAR written to `app/build/demo-dars/` so that deploying `app/build/dars/`
never uploads it, and is described in [`docs/contracts/flows/faucet.md`](../../docs/contracts/flows/faucet.md). Design rationale lives in [`docs/dex.md`](../../docs/dex.md),
the flows in [`docs/contracts/flows/`](../../docs/contracts/flows/), what a submitter must
disclose and prepare in [`integration-guide.md`](integration-guide.md), and what the backend
owes the contracts in the `OFF-n` list of `artifacts/03-invariants.md`.

## What it provides

- `PoolFactory`, `PoolProposal` (module `PoolFactory`): pool creation by proposal and acceptance.
  The proposal carries the seed; `PoolProposal_Accept` settles it and creates the pool funded.
- `Pool`, `PoolConfig`, `PoolState` (module `Pool`): the pool anchor with its tokens, reserve
  account and locked supply; the fee and the registries' factories; the reserves, LP supply and
  the one holding backing each reserve. The `Pool_Settle*` choices and `Pool_CancelRequest` are
  the settlement and cancel bodies.
- `VenueDelegation`: the DVV's standing authority to the current operator and the only entry
  point for grants, settlement and early cancel; `VenueDelegation_Revoke`,
  `VenueDelegation_Handover` and `VenueDelegation_AdoptPools` for the DVV.
- `PoolAccess` (module `Pool`): the per-trader, per-pool grant, signed by the DVV, with the three
  `PoolAccess_Request*` choices.
- `SwapReceipt`, `LiquidityReceipt` (module `Pool`): one per settled request and one for the
  seed, citing the state the batch consumed.
- `SwapTerms`, `DepositTerms`, `WithdrawalTerms`, `SeedTerms` and their ids `swapId`, `depositId`,
  `withdrawalId`, `seedId` (`Lib.Swap`, `Lib.Liquidity`): the terms a trader signs and how they
  bind the allocations.
- `SkipReason`, `CancelReason`, the metadata keys and `BatchResult` (`Lib.Tokens`, `Pool`): what
  the operator reads back from a batch and writes on a cancel.
- `calculateSwapOutput`, `liquidityRatio`, `initialLpSupply` (`Lib.Math`): the swap reference
  the operator attaches and the exact, directed rounding every amount uses.
- `Errors`: the message constant of every `assertMsg`, for matching failures by text.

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

5. The trader requests, with the three registries' rules, the `Pool` and its `PoolConfig`
   disclosed. A swap locks `amountIn` as a fixed leg and authorizes the output on a receipt
   allocation carrying `minOut`; `PoolAccess_RequestLiquidityDeposit` and
   `PoolAccess_RequestLiquidityWithdrawal` take the same shape with their own terms.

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

The DVV signs every venue contract except the proposal, which the operator signs, and is the
executor of every allocation. It submits acceptance, rejection, configuration updates and the
delegation's creation, revocation, handover and adoption, each externally signed and consortium
approved; it never submits a batch. The operator controls the delegation's grant, revoke, settle
and cancel choices and submits them alone, reading as the DVV. Each `Pool` settle and cancel
choice names the operator as a controller argument beside the DVV, so it is reachable only
through the delegation, which fills the argument from its own field; whatever operator a batch
names is replaced. A trader controls the three request choices on its grant and withdraws an
expired allocation at its registry without any venue contract.

A batch archives `PoolState` and creates its successor once; a batch in which every request is
skipped consumes nothing and returns the cited cid. `PoolConfig_Update` archives and recreates
`PoolConfig`. A handover archives and recreates the delegation, the factory and each listed
pool's configuration and state; adoption recreates the latter two; `VenueDelegation_Revoke`
archives the delegation only. Acceptance consumes the proposal and creates `Pool`, `PoolConfig`,
the funded `PoolState` and the seed's `LiquidityReceipt`. `Pool` is never recreated, so pending
allocations, which bind its cid, survive every change above. A grant is signed by the DVV and
keeps its cid across a handover; the current operator revokes it with the pool's current
configuration.

The consumer supplies the issuer arguments (`ExtraArgs`) of each registry call, the output
amount of each swap, the cited configuration and state cids, and the disclosures listed in
[`integration-guide.md`](integration-guide.md).

## Compatibility

Daml SDK 3.7.1, `--target=2.4`. The package settles against the CIP-0112 Token Standard V2
interfaces (`splice-api-token-holding-v2`, `splice-api-token-allocation-v2`,
`splice-api-token-allocation-instruction-v2`, `splice-api-token-metadata-v1`,
`splice-token-standard-utils-2.0.0`), pinned by git ref in `daml.yaml`, and implements none of
them. The test suite runs against the OpenZeppelin CIP-0112 registry in `dars/`.

Upgrade policy: the first released DAR starts the `upgrades:` lineage; releases after it keep the
package name, append `Optional` fields only and pass `dpm upgrade-check` in CI. Until then
template fields change freely.

## Build

```sh
make -C app build-contracts   # dpm build in a scratch copy; the DAR lands in app/build/dars/
make -C app test-contracts    # dpm test of app/contracts/tests against that DAR
```

`multi-package.yaml` lists both packages, so `dpm build` inside `app/contracts` builds them in
place. Render the reference from the doc comments after an in-place build, which creates the
package database the generator reads:

```sh
cd app/contracts
DAML_PACKAGE=. dpm build
dpm damlc docs --package-db .daml/package-database --output ../build/docs \
  --format markdown --doc-ext md $(find daml -name '*.daml')
```

## Depend on it

```yaml
data-dependencies:
  - ../build/dars/canton-dex-ri-0.1.0.dar
```

## Security caveats

- Cancel only cids a request choice returned. `cancelAllocations` admits an allocation whose
  reported admin is one of the pool's token admins and signed it, bound to the request's own
  settlement; any other cid fails `eAllocationAdminNotSignatory` or
  `eAllocationSettlementMismatch`. The pin exists because `Allocation_Cancel` runs the
  implementing template's code with the DVV's authority.
- Cite the latest `PoolState` and disclose its two holdings. A disclosed holding a previous batch
  consumed is rejected by the ledger; a stale state cid fails at fetch.
- An archived grant, allocation or holding in a batch aborts the whole batch at fetch; only a
  request's own checks skip. Simulate before submitting and cancel what can never settle.
- A fully skipped batch returns the cited state cid: nothing was consumed.
- The both-legs rule applies to swap cancels only; a deposit or withdrawal can be cancelled one
  allocation at a time. Cancel every allocation of it that is still active: once some are
  cancelled the request can no longer settle, and the rest stay locked until their deadline.
- `VenueDelegation_GrantPoolAccess` creates a new grant on every call, and settlement accepts any
  grant naming the pool, the DVV and the trader. Revoking a trader means revoking every grant
  they hold for the pool.
- The ledger enforces neither one pool per `poolId` or instrument pair nor one active delegation
  per venue: two pools with one `poolId` both accept and share the LP instrument and account, so
  shares minted by one redeem against the other's reserves and the other pool's providers can no
  longer withdraw in full. The backend and the DVV's tooling enforce uniqueness before proposing
  and accepting.
- Factory cids in a proposal or a configuration update are exercised by the DVV through
  `PublicFetch` and checked against the instrument admin, nothing more; the DVV's tooling
  verifies they are the known registries' contracts before signing.
- `PoolProposal_Reject` and `PoolProposal_Withdraw` both leave the seed locked until its deadline.
  Rejection exercises no seed allocation, because the admins that would vouch for the allocations
  are named by the proposal itself; the provider recovers the seed with `Allocation_Withdraw`.
- The DVV's external signing keys are not bound by the pool choices; the consortium's confirmation
  threshold and its commitment to use them only for the listed transactions are the control.
- Pause exists only in the backend: a batch submitted while paused settles.
- No auditor is implemented. The contracts provide the means: receipts citing the consumed state,
  skip lists in every result, reason codes under `cancelReasonKey`, and
  `excludedNoConfirmationKey` in a batch's `meta`, which nothing on ledger reads.
- LP tokens are ordinary holdings of the DVV's registry; whether they transfer outside the venue
  is the adopter's policy.
- A seed needs each side below 10^14 and their product below 10^18, because the initial supply's
  square root is taken at 20 decimals (`Lib.Math.initialLpSupply`). A larger pool is seeded
  smaller and grown through deposits, which have no such limit.
- The suite relies on registry behaviour: one merged holding per settlement, budget refund in the
  same transaction, executor cancel, admin-signed allocations, template pinning at settlement. A
  registry with other behaviour needs its own run of the suite before listing.
