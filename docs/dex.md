# Privacy-preserving DEX reference architecture

This document describes the design of the constant-product automated market
maker decentralized exchange (DEX) implemented in this repository: why it is
shaped this way on Canton, and which rules its contracts and its backend
enforce. It settles against the Canton Network Token Standard V2 (CIP-0112)
and integrates with OpenZeppelin's implementation of that standard in
[`OpenZeppelin/canton-contracts`](https://github.com/OpenZeppelin/canton-contracts).

| Related document | What it covers |
|---|---|
| [Contracts README](../app/contracts/README.md) | What the Daml package provides, how to adopt it, and its security caveats |
| [Integration guide](../app/contracts/integration-guide.md) | Disclosures per command, settling, cancelling, and replacing the operator |
| [Contract flows](contracts/flows/) | One page per flow, with the choices involved and a diagram |
| [Invariants](../artifacts/03-invariants.md) | The numbered on-ledger (`INV-n`) and off-ledger (`OFF-n`) properties |
| [User stories](user-stories.md) | What each user of the venue can do |

## 1. Product Definition

This report specifies a privacy-preserving DEX for the Canton Network. The design uses a **constant-product automated market maker (AMM)**: a pool holds reserves of two assets, `x` and `y`, and prices every trade from the invariant `x · y = k`. A trader deposits some amount `Δx` of one asset and withdraws whatever `Δy` keeps the product unchanged, i.e.
`(x + Δx) · (y − Δy) = k`. The price is thus implied by the ratio of the
reserves rather than quoted by an order book: the pool can always fill a trade, at a price that moves further along the curve the larger the trade is. The reserves themselves come from **liquidity providers**: they deposit both assets in proportion to the current reserves and receive LP tokens - proportional, redeemable claims on the reserves - whose redemption value grows as swap fees accrue into the pool.

To ensure high throughput, the venue is operator-run - a single organization operates the off-ledger backend that serves pool state, sequences, and submits - yet the design is decentralized across the following four axes: **custody** (the operator never takes custody: in-flight funds stay locked on-ledger with a trader-controlled exit), **correctness** (the swap math is enforced on-ledger, not by operator discretion), **authority** (the venue's executor power is held by a decentralized venue validation party (`dvv`) hosted across multiple participant nodes (ideally of independent organizations)), and **infrastructure** (the venue runs on the decentralized Global Synchronizer, governed by super-validator vote). No single organization can move funds or bypass the rules.

The design suits any adopter that wants to operate a compliant, non-custodial
venue - independent trading firms and crypto-native operators included - with
**financial institutions** as the target adopters: banks,
broker-dealers, asset managers, and regulated trading venues operating this
kind of exchange for their clients. It assumes an accountable operator
organization, integrates the KYC/KYB and compliance systems adopters
already run, and
keeps positions and swaps private by default.

For such a trading venue to work, the trader and the pool must be able to swap funds atomically: neither leg of the trade completes unless the other does (atomicity), and no intermediary holds the assets along the way (non-custodial). Therefore, the swapping architecture centers on the
[CIP-0112 - Canton Network Token Standard V2 (TSv2)](https://github.com/canton-foundation/cips/blob/6f37c896a5a76ec3bc1aa67bc045623ae5df41e5/cip-0112/cip-0112.md),
specifically its support for
[atomic settlement](https://github.com/canton-foundation/cips/blob/6f37c896a5a76ec3bc1aa67bc045623ae5df41e5/cip-0112/cip-0112.md#416-committed-allocations-for-prefunded-trading-and-iterated-settlement).
The core building block is the **atomic delivery-versus-payment (DvP) swap**:
two committed, short-lived allocations - the trader's input leg and the pool's
output leg - are settled in one all-or-nothing transaction. Each leg's amount is
pinned on-ledger to a signed allocation side - the input exactly, the output
bounded below by a signed `minOut` (to account for slippage) - so a trade either completes within the
trader's signed bounds or reverts entirely.

The design settles exclusively against the CIP-0112 / Splice Token Standard V2
interfaces, so it interoperates with any conformant token registry. It is
built and tested against the
[`openzeppelin-token-cip112-v1`](https://github.com/OpenZeppelin/canton-contracts/tree/main/packages/token/token-cip112-v1)
registry, which `dvv` also uses to issue each pool's LP token.

**Status.** The design is implemented in this repository: the Daml package
([`app/contracts`](../app/contracts/)), the operator's backend
([`app/backend`](../app/backend/)), the wallet client
([`app/client`](../app/client/)) and the demo front end
([`app/frontend`](../app/frontend/)). This document describes that
implementation.

### Operational Scope and Boundaries

The target architecture keeps the core **deliberately small** - one pool
template, one settlement boundary, one swap entry point - so authorization flow and
transaction shapes stay easy to audit. We also propose several future extensions, such as
alternative curves over the same settlement mechanism
([extension points](#extension-points)), and per-venue behavior changes through
configuration ([consumption and customization](#consumption-and-customization)).
The tables below distinguish its core design from adjacent architectural
concerns.

| Feature Category | In-Scope Architectural Components |
|---|---|
| Market Structure | A **spot** exchange whose enabling primitive is the **atomic DvP swap**. The venue built out in full is a constant-product AMM with a single liquidity pool per instrument pair (`x · y = k`). |
| Core Flows | Four flows (parties defined in [party topology](#party-and-role-model-topology)) modeled over one settlement boundary: **pool creation** (the `dvv` party instantiates a `Pool`), **liquidity provision / removal** (depositing both instruments mints LP tokens; burning LP tokens returns proportional reserves), **swap execution** (two-leg atomic settlement), and **fee collection** (a percentage (`feeBps`) of each swap accrues into reserves, raising LP-token redemption value). |
| Asset Representation | Fungible digital assets compliant with the CIP-0112 Token Standard V2 holding interfaces. LP tokens represent pool-share ownership and are minted/burned via CIP-0112. |
| Compliance & Control | D1: the venue backend runs custom operator-defined checks on every settlement before submission - enforced off-ledger. D2: lock-and-sweep seizure is registry-level and optional - each traded instrument's registry, and the LP-token registry for pool shares, may implement it ([seizure](#d2-seizure)). D3: identity established at off-ledger onboarding. D4: every privileged action traces to a named party; the operator's authority is a delegation that `dvv` grants, transfers and revokes ([authority transfer](#d4-authority-and-privilege-transfer)). |
| Trust Topology | Validation-anchored venue: the `Pool` is signed by the `dvv` party, which also holds the pool's reserves and issues the LP token, and swap correctness is enforced on-ledger by the swap choice rather than by operator discretion. The full party topology and submission model is documented in [party topology](#party-and-role-model-topology). |
| Component Integration | Direct reuse of the CIP-0112 Splice interfaces and of OpenZeppelin's CIP-0112 token registry ([`openzeppelin-token-cip112-v1`](https://github.com/OpenZeppelin/canton-contracts/tree/main/packages/token/token-cip112-v1)), as well as patterns from the [`OpenZeppelin/canton-token-template`](https://github.com/OpenZeppelin/canton-token-template) and [`OpenZeppelin/canton-stablecoin`](https://github.com/OpenZeppelin/canton-stablecoin) codebases. |

| Feature Category | Out-of-Scope Architectural Components |
|---|---|
| Derivative Instruments | Perpetuals, futures, traditional options, and any synthetic asset deriving value from an external non-spot reference. |
| Leverage Facilities | Margin trading, undercollateralized lending, dynamic funding rates, and any protocol-enshrined leverage. |
| External Oracles | Dynamic pricing oracles dictating the pool's internal exchange rate. The AMM uses the constant-product invariant to determine price. |
| Token Standard V1 | Mixed-version settlement and V1-specific allocation paths. The design targets the V2 APIs. |
| Cross-Synchronizer Operation | Cross-synchronizer settlement and identity are out of scope. The design assumes one synchronizer. |

### Target Ecosystem Participants

- **Institutional DEX Operators** can establish compliant trading facilities with the access controls that regulated venues require, gating access through the KYC/KYB and compliance systems they already run.
- **Protocol Architects and Engineers** can evaluate the component and authority
  boundaries before implementing a venue or another AMM curve.
- **Wallet and Client Integrators** can identify the allocation, authorization,
  and projection assumptions their implementation must support.

### Background: How to Think About Building a DEX on Canton

In traditional EVM AMMs, smart contracts are autonomous, globally visible state
machines holding aggregate pool balances. Any trader's transaction updates this
global state directly, and all network nodes validate the invariant math off an
identical public state tree. Privacy is non-existent by design, and
front-running / MEV extraction can happen via the public mempool.
Building this venue on Canton means rethinking two EVM assumptions, and each
one leads to a design decision.

**Privacy by default.** The venue's positions and flows should be private, and Canton's per-party projection provides that: a contract is visible only to its signatories and observers. A
DEX therefore cannot, and should not, expose a pool contract that any anonymous
actor reads and mutates. The design **fractures settlement into per-authorizer
allocations**: a trader's intent meets the `Pool`'s logic, but the asset
movement rides on per-party `Allocation` contracts (the
CIP-0112 Token Standard V2 interfaces), and each counterparty observes only the legs it is involved in. Prices are computed client-side from reserves served by the
operator's API rather than read on-ledger.

**No in-place mutation.** State changes by archive-and-recreate, therefore changing `contractId`s. Two things follow. First, the pool
needs an identity that survives each recreate: the design keeps one
long-lived `Pool` contract as the anchor and moves the figures that change
(reserves, LP supply, the reserve holdings) into a separate `PoolState`
contract, so the `Pool` contract id is stable and every allocation and every
choice names it. Pools are addressed by contract id in every choice, never
resolved by contract key, so the pool a batch targets is explicit in the
transaction. Keys are not unique on Canton, so uniqueness - one `Pool` per
instrument pair, in either order of the two instruments - is an obligation
of the venue's backend and `dvv` tooling, not of the ledger. 

Second, the design's central bottleneck and main driver: **contention - every state change
consumes the pool's `PoolState`, so concurrent writers race** - of two transactions
consuming the same contract, one commits and one is rejected. If any trader or LP could write on the pool directly, any transactions would be likely to fail, hurting user experience and throughput. Because of this, the design makes the venue a **single writer**: every
settling `Pool` choice - swap, provision, removal - is driven by the venue
operator alone, executing a **batch of pending actions** per `PoolState`
update. Contention becomes a scheduling decision of the backend instead of a
race between traders.

We considered two alternative designs:

1. **Sharding.** Duplicate the `Pool` contract so fewer traders contend on
   each instance. To actually remove contention the shards must be fully
   independent, reserves and pricing math included, which fragments
   liquidity: worse execution for traders, thinner fees for liquidity
   providers.
2. **Direct pool access.** Let traders exercise the `Pool` directly, without
   going through the venue operator. This reduces reliance on the venue, but
   loses operator batching, so every trader contends on the same `Pool` and
   throughput drops sharply. It also forces compliance checks on-ledger and
   integrates poorly with an adopter's existing KYC, KYB, AML, and custom
   screening systems.

**Decentralizing a party.** The single-writer decision concentrates execution
in the venue, so the trust question moves from contracts to parties. Canton
decentralizes a party along three independent axes:

1. **party governance** - whose signatures can change the party's identity and hosting (re-home the party to their own participant node and act freely);
2. **validation** - how many independent participant nodes must confirm the party's transactions (the `PartyToParticipant` confirmation threshold; a threshold above 1 defends against a malicious participant node, and such a party can no longer submit Ledger API commands directly - it acts through externally signed submissions or through choices submitted by others);
3. **authorization** - what the Daml signatory/controller topology requires regardless of hosting.

Three layers carry these axes: **organizations**
(the legal entities that operate infrastructure and can be held accountable),
their **participant nodes** (the infrastructure that hosts and confirms), and
**parties** (the on-ledger identities hosted on those nodes). Guarantees are
only as strong as the organizations behind the nodes: a party confirmed at
threshold `f + 1` keeps its guarantees until `f + 1` distinct participant nodes
collude, so ideally the threshold should be spread across participant nodes of different organizations.

The design assigns each role a deliberate position on each axis
([trust topology](#decentralization-and-trust-topology)).

**New versus existing components.** The venue adds one organization - the
venue operator - and three components: the `Pool`, the delegation contracts,
and the LP-token registry; its `dvv` hosting consortium can be assembled from
the operator and existing covalidation offerings
([trust topology](#decentralization-and-trust-topology)). Everything else
already exists. Each traded asset is administered by its issuer's own
**registry** application (its instrument admin), whose contracts hold the
asset's holdings, allocations, and settlement factory; the design assumes
every traded registry implements the CIP-0112 Token Standard V2 interfaces,
and base and quote generally have different registrars.

*A note on contract keys*: they require the 3.5.1+ toolchain, and the design
does not depend on them. The reference implementation addresses the `Pool`
by contract id; a key, if one is ever added, serves only as an off-ledger
index for the backend.

## 2. Architecture Overview

The architecture uses the CIP-0112 DvP as the engine for all asset movement, with OpenZeppelin's CIP-0112 token registry as the registry it is built against. This section maps each component to its library.

### Core Components and Library Mapping

| Component Suite | Applied Templates and Libraries | Architectural Function |
|---|---|---|
| Settlement Model | [CIP-0112 / Splice Token Standard V2](https://github.com/canton-foundation/cips/blob/6f37c896a5a76ec3bc1aa67bc045623ae5df41e5/cip-0112/cip-0112.md) interfaces, consumed as pinned dependencies: `Holding`, `Account`, `InstrumentId` (`Splice.Api.Token.HoldingV2`); `Allocation`, `SettlementFactory` (`Splice.Api.Token.AllocationV2`); `AllocationFactory` (`Splice.Api.Token.AllocationInstructionV2`); `Metadata`, `ExtraArgs` (`Splice.Api.Token.MetadataV1`); the account and leg helpers of `Splice.TokenStandard.Utils` | The interoperability boundary: the DEX will settle against any registry implementing these interfaces. |
| Token Registry | [`openzeppelin-token-cip112-v1`](https://github.com/OpenZeppelin/canton-contracts/tree/main/packages/token/token-cip112-v1), OpenZeppelin's implementation of those interfaces in [`OpenZeppelin/canton-contracts`](https://github.com/OpenZeppelin/canton-contracts) | The registry the venue is built and tested against. `dvv` administers an instance of it to issue each pool's LP token, and the demo's traded instruments use it too. |

## 3. Target Design

### Party and Role Model Topology

Duties are segregated and mapped to discrete Daml parties. The venue
introduces two - `dvv` and `vo` - plus an optional auditor role; instrument
registrars, traders, and LPs are the pre-existing network structure ([Background](#background-how-to-think-about-building-a-dex-on-canton)):

- **Decentralized Venue Validation (`dvv`)** - the party that signs all venue
  state (the `Pool`) and is the settlement executor named in every
  allocation. It is
  **decentralized**: hosted across several participant nodes, ideally operated by
  distinct organizations, with a confirmation threshold above 1. It administers the LP-token registry, minting and burning the
  pool-share receipt. It holds the pool's reserves, but never
  custody of, nor any unilateral transfer right over, trader funds. To
  intermediate swaps or liquidity operations, or to move reserves or LP-token
  supply, the `dvv` authority will be reachable only through choices on contracts
  it signs ([trust topology](#decentralization-and-trust-topology)).
- **Venue Operator (`vo`)** - the party that represents the off-ledger
  backend: serves the `Pool` reserves for client-side quoting, runs the
  compliance gate, and decides when to
  execute which action. It acts through **delegation contracts** signed by
  `dvv`, whose choices it controls; those choices encode the only
  permitted call patterns (batch swapping, provisioning and withdrawing), so the operator
  times and orders actions but holds no venue authority of its own.
- **Instrument Registrars (`INSTRUMENT_REGISTRAR`)** - the token-standard
  registries of the traded instruments.
- **Trader** - an end-user authoring swap `Allocation`s from their wallet:
  only they can lock their input, and it stays in their own account until
  settlement.
- **Liquidity Provider (LP)** - an end-user funding the pool: at provision
  their deposits leave their account for the pool's reserves - holdings
  owned by `dvv` - against LP tokens redeemable on removal.

The design also envisions an **optional auditor** role - an independent
  organization fills it by operating a participant node that hosts `dvv`
  with **observation permission**, or as a
  full confirming validator, which also strengthens the consortium's
  integrity. That node receives every transaction the `dvv` party is a
  stakeholder in - swaps, provisions, removals - as they commit, and
  independently re-derives the curve, checks each fill against its trader's
  signed `minOut`, and checks each batch's composition against arrival
  order. It detects and escalates, it cannot block. The detection and
  escalation implementation is out of scope, to be built in a customized
  manner by each adopter.

### Decentralization and Trust Topology

Two questions decide each party's security posture: **how it is hosted and
validated**, and **who submits transactions in its name**. The following table answers both:

| Party | Hosting and validation | Who submits in its name |
|---|---|---|
| `dvv` | multi-hosted on several participant nodes, confirmation threshold above 1; optionally also hosted on an auditor's node, with observation permission or confirming | submits `Pool` parameter and configuration changes, as externally signed, consortium-approved transactions (pool creation, `feeBps`, delegation grant and revocation); for swaps and liquidity operations its authority is exercised only through delegation choices submitted by `vo` ([section 4.2](#42-component-venue-operator-delegation)); its LP-token mint and burn authority and the pool reserve legs are likewise reachable only inside the `Pool` choices it signs, so LP-token supply cannot change and pool funds cannot move outside them |
| `vo` | single-organization backend on its own participant, threshold 1 | submits its own commands: the delegation exercises for swaps, provision, and removal |
| `INSTRUMENT_REGISTRAR`s | external organizations, vetted by the listing policy | submit their own registry operations, never venue flows |
| Trader / LP | their own participant node or locally hosted, their own keys | submit allocations from their wallet (CIP-0103) |

The **`dvv` party** is decentralized also because **cross-registry atomicity
is executor trust**: an executor could settle one registry's batch without
the other, or settle through the factory directly. Multi-hosting removes
that key - the delegation choices
([section 4.2](#42-component-venue-operator-delegation)) are the only path to
the executor authority. Whoever holds the `dvv` party's external signing keys
is not bound by the pool choices, so "the only path" holds under the
assumption that the consortium confines those keys to consortium-approved
configuration changes; the confirmation threshold across the consortium's
nodes is what enforces it. One hosting candidate is the [covalidation service provider](https://docs.digitalasset.com/covalidation/overview).

**A minimal viable deployment.**

| Organization | Hosts the `dvv` party (confirmation threshold 2 of 3) | For the `vo` party | Other responsibilities |
|---|---|---|---|
| Venue operator | yes, confirming | hosts it; sole submitter of venue flows | halting the venue; applies compliance gate; records exclusion causes ([D1 screening](#d1-compliance-through-off-ledger-screening)) |
| Venue validator A (covalidation offering) | yes, confirming | - | - |
| Venue validator B (covalidation offering) | yes, confirming | - | - |

The `dvv` confirmation threshold of 2 of 3 means breaking the guarantees it
checks takes two colluding organizations; revoking the operator's
delegation is likewise a 2-of-3
consortium action. Instrument registrars, traders, and
LPs stay outside the venue consortium, on their own organizations' nodes.

Larger deployments grow along the same lines: more covalidation
organizations hosting `dvv` and a higher confirmation threshold.

The optional **auditor** validates from its own projection of the `dvv` party
that swaps are only dropped honestly. The operator cancels the allocations
(`Allocation_Cancel`) of swaps that fail screening or that have exhausted
their retries after repeatedly missing their own signed `minOut` - the venue
applies no slippage threshold of its own - and each cancel carries a coarse reason code in its choice metadata
(`extraArgs.meta`, key `dex.reference.openzeppelin.com/cancel-reason`), so an auditor needs no data feed
beyond the ledger ([D1 screening](#d1-compliance-through-off-ledger-screening)).
A swap dropped because its trader's participant node did not confirm cannot be
cancelled, since the cancel needs that same node for confirmation; the resubmitted `Pool_Swap`
instead names the timed-out allocations and the cause in its own choice
metadata, which the auditor sees as a `dvv` stakeholder
([execution model](#execution-model)).

**Halting.** The venue pauses trading in cases of need: the operator stops
submitting. There is no on-ledger pause flag; halting is a backend
function, and the control is that the operator backend is the only
submitter of venue flows. In-flight traders reclaim their
funds after `settlementDeadline`.

**Compliance and identity checks** are off-ledger backend functions
([D1 screening](#d1-compliance-through-off-ledger-screening)).

**Traders and liquidity providers** trust only their own keys and their own
participant node: the design is non-custodial.

**Infrastructure trust.** The single synchronizer the design assumes is the
**Global Synchronizer**: traffic is paid in Canton Coin and rewards flow through
Splice ([section 6](#6-network-economics-traffic-costs-and-app-rewards)), both
governed by super-validator vote. The residual assumptions per component:

- **Sequencer**: can censor or delay; delay abuse is covered in
  [section 5.3](#53-threat-model).
- **Mediator**: sees view metadata, can stall finality.
- **Counterparty participants**: a malicious participant misbehaves only for
  parties it hosts; confirmation thresholds above 1 mitigates this risk.
- **Super-validator governance**: sets the traffic price and grants or revokes
  the venue's `FeaturedAppRight`; a business dependency, not a custody risk.

### The AMM Math

A pool's reserve ratio (`quoteState.reserves / baseState.reserves`) denotes the **marginal spot price** - the
limiting price of an infinitesimally small trade. A concrete trade's effective
price depends on its `Δin` (or target `Δout`) through the swap arithmetic and is
always worse than the reserve ratio - the
trade itself moves the price along the curve (price impact), on top of
`feeBps`. A trader's quote is therefore evaluated *for their specific amount*, off the
current reserves ([the settlement flow](#the-settlement-flow-step-by-step)).

**Swap arithmetic (constant-product, fee-inclusive).** Let the trader send `Δin`
of the input instrument into a pool with reserves `(reserveIn, reserveOut)` and
fee `feeBps` (basis points). The fee is taken on the input, so the amount that
actually drives the curve is:

```text
amountInWithFee = Δin · (10000 − feeBps) / 10000
Δout            = (reserveOut · amountInWithFee) / (reserveIn + amountInWithFee)
```

The post-swap reserves are `reserveIn' = reserveIn + Δin` (the full input,
including the retained fee) and `reserveOut' = reserveOut − Δout`.

**Rounding.** Every amount is a `Decimal` at its token's precision, and the
direction of each rounding is part of the specification: `amountInWithFee`
rounds down to the input token's precision (the trader pays a dust-larger
fee), `Δout` rounds down to the output token's precision (the pool keeps the
remainder), and an exact-output `Δin`, if a venue ever offers it, rounds up.
Each rounding happens once, at the final precision, from an exact rational
intermediate; a nearest-rounding implementation would break the invariant
below on about half of all swaps.

Because the fee stays in the pool and `Δout` is rounded down, the invariant
on the booked reserves is **non-decreasing**, with the fee as margin:

```text
(reserveIn + Δin) · (reserveOut − Δout)  ≥  reserveIn · reserveOut
```

The fee-exclusive form `(reserveIn + amountInWithFee) · (reserveOut − Δout) ≥ reserveIn · reserveOut`
holds as well, exactly because `Δout` is floored, and it is the form the
pool asserts on the output the operator attaches: it is tight, so the
curve's floored output passes and any larger output fails, which is what
keeps the fee with the providers. The LP-token supply is
unchanged by swaps, so reserves per LP share never decrease across any
sequence of swaps, provisions and removals.

![One swap on the constant-product curve: the tangent at the pre-swap reserves is the spot price, the chord to the post-swap reserves is the effective price, and the retained fee leaves the post-swap point above the curve](images/dex-constant-product-curve.svg)

**DAML implementation of the swap legs**: The trader will lock exactly
(`amountIn`, input instrument) in an **iterated allocation**
([CIP-0112 iterated settlement](https://github.com/canton-foundation/cips/blob/6f37c896a5a76ec3bc1aa67bc045623ae5df41e5/cip-0112/cip-0112.md#436-committed-allocations-and-iterated-settlement))
carrying their signed `minOut` in its metadata (under a documented key such as
`dex.reference.openzeppelin.com/min-out-amount`) and the hash of the quote the
venue served ([wallet integration](#wallet-integration-requirements)), and will pre-approve the output
with an unfunded iterated allocation at the output registry. The settlement
choice reads `amountIn` from the allocation's funding - the operator supplies
no input amount - and attaches a sender leg for the full locked amount. The
operator computes `Δout` off-ledger from the curve and attaches it as the
receiver leg (`extraTransferLegSides`); the choice does not recompute it
but checks it on live reserves: `Δout` must be positive, at least the
trader's `minOut`, and within the fee-exclusive constant-product bound
above, which caps it at the curve's output so the operator can give away
neither the fee nor the reserves. Both allocations settle with no
next-iteration funding, so a swap never fills partially and never leaves
proceeds locked. A swap that fails any of its own checks - its `minOut`,
the curve bound, its deadline, its grant, its terms - is **skipped**: the
choice settles nothing for it, reports it in its result, and the batch
continues; the backend returns a swap skipped for a transient cause to the
head of its queue and cancels one skipped for a non-transient cause
(`Allocation_Cancel`, with a reason code in the choice metadata,
[D1 screening](#d1-compliance-through-off-ledger-screening)); a transient
cause is cancelled only after a configured number of failed attempts. The
quote hash in the metadata is carried for attribution; the choice does not
check it, and compares metadata only on the documented `minOut` key. A stale quote therefore fills at the live price or waits,
never below the signed `minOut`, since the executor authority is reachable
only through the pool's settlement choices
([trust topology](#decentralization-and-trust-topology)). `minOut` is the
trader's own bound, derived from a slippage tolerance the trader chooses;
the venue applies no slippage threshold of its own. Traded registries must
implement iterated allocations and support allocating and settling in one
transaction, part of the instrument listing policy
([section 5.3](#53-threat-model)).

### Data and State Flow

The diagrams below decompose the design around the shared `Atomic settlement` hub:

- **A** is the off-ledger compliance and identity gate in front of it.
- **B** is a liquidity provision funding the pool.
- **C** is the operator-driven swap: the control chain through the `Pool`, its `PoolState` and the holdings it moves.

**A. Compliance and identity, off-ledger.** Identity will be established at
onboarding against the operator's KYC/KYB systems; every quote and settlement
submission will pass operator-defined checks. The ledger will see
only submissions that cleared the gate.

```mermaid
flowchart TD
    Trader([Trader])
    Backend["Venue backend"]
    Kyb[("KYC/KYB system<br/>off-ledger")]
    Checks[("Custom checks<br/>off-ledger")]
    Settle{{Atomic settlement}}

    Trader -->|"onboard (KYC)"| Backend
    Backend -->|"verify identity"| Kyb
    Backend -->|"check each settlement"| Checks
    Backend ==>|"submit only if cleared"| Settle
```

**B. Liquidity provision (LP minting).** The provider will commit both
instruments into the pool's reserves (holdings owned by `dvv`), and the venue operator will drive the
provision choice through its delegation, scheduled through the same batch
pipeline as swaps since it consumes the same `Pool`
([section 5.5](#55-throughput-and-contention)). The LP-token mint is itself a transfer
leg from the special `cip-112/mint` account, authorized by the `dvv` party
as that registry's admin and settled in the same transaction: if the settlement
does not happen, no LP tokens will be minted. The authorization is implicit -
`dvv` signs the `Pool`, so the provision choice already carries its
authority, and no separate mint signature or approval step exists.

```mermaid
flowchart LR
    LP([Liquidity Provider])
    Compliance(["Compliance (see A)"])
    Operator([Venue Operator])
    Governance([dvv party])
    Settle{{Atomic settlement}}
    PoolAcct[("dvv reserve holdings<br/>one per asset")]
    Mint[("cip-112/mint account")]
    LPtok["LP-token holding"]

    Compliance -.->|"gates submission"| Operator
    Operator ==>|"drives provision (delegation)"| Settle
    LP -->|"commit Δbase + Δquote + receipt allocation"| Settle
    Governance -.->|"mint authority, implicit"| Settle
    Mint -->|"mint leg (same tx)"| Settle
    Settle -->|"credit Δbase + Δquote"| PoolAcct
    Settle ==>|"no settlement, no mint"| LPtok
    LPtok -->|"to provider"| LP
```

**C. Swap.** Compliance (from A) will gate the operator's submission. The venue
operator will exercise `Pool_Swap` through its delegation on the
`Pool`; the choice will re-derive the curve, enforce each trader's
signed `minOut`, settle one `SettleBatch` per registry - swapping the trader's
and the pool's legs in one transaction - and replace the `PoolState`
with the net reserve update.

```mermaid
flowchart TD
    Compliance(["Compliance (see A)"])
    Operator([Venue Operator])
    Pool[["Pool"]]
    Settle{{Atomic settlement}}
    Trader([Trader])
    PoolAcct[("dvv reserve holdings<br/>one per asset")]

    Compliance -.->|"gates submission"| Operator
    Operator ==>|"Pool_Swap (delegation)"| Pool
    Pool ==>|"SettleBatch per registry"| Settle
    Settle -.->|"replace PoolState"| Pool
    Trader -->|"commit Δin A"| Settle
    Settle -->|"credit Δout B"| Trader
    PoolAcct -->|"commit Δout B"| Settle
    Settle -->|"credit Δin A"| PoolAcct
```

### The Settlement Flow: Step by Step

The execution of a swap is the primary critical path. The flow will guarantee
that funds are never locked without a resolution path and that execution is
atomic.

The flow demonstrates per-authorizer allocation requests and atomic
co-settlement via
`SettlementFactory_SettleBatch`. Each registry implements both the
`AllocationFactory` and `SettlementFactory` interfaces for its own asset, and
base and quote live at different registries. The privacy boundary: the trader
will see their allocation and receipt, not the backend pool routing.

```mermaid
sequenceDiagram
    autonumber
    actor Trader
    participant VenueUI as Venue UI
    participant Wallet
    participant RegA as Registry A (base)
    participant RegB as Registry B (quote)
    participant VenueOperator
    participant PoolAcct as dvv reserve holdings
    participant PoolContract as Pool State

    Note over Trader, VenueOperator: Quote - off-ledger, no Daml tx
    Trader->>VenueUI: Initiate swap (Token A for Token B)
    VenueUI->>VenueOperator: request pool state
    VenueOperator-->>VenueUI: Pool reserves + settlement info
    VenueUI->>VenueUI: compute legs + minOut client-side
    VenueUI->>Wallet: prepare allocations (CIP-0103)
    rect rgb(235, 245, 235)
    Note over Wallet, RegB: Trader's allocations - one Daml tx
    Wallet->>RegA: AllocationFactory_Allocate (locks A, minOut in metadata)
    RegA-->>Wallet: iterated Allocation (send A)
    Wallet->>RegB: AllocationFactory_Allocate (unfunded receipt for B)
    RegB-->>Wallet: iterated Allocation (receive B)
    end
    rect rgb(240, 248, 255)
    Note over VenueOperator, PoolContract: Private venue-operator execution - one Daml tx for the whole batch
    VenueOperator->>PoolContract: Pool_Swap (batch of swaps)
    PoolContract->>RegA: allocate pool leg + SettleBatch (A legs)
    PoolContract->>RegB: allocate pool leg + SettleBatch (B legs, >= minOut)
    RegA->>PoolAcct: credit Δin Token A
    RegB->>Wallet: credit Δout Token B to trader
    PoolContract->>PoolContract: Replace PoolState (net reserves), receipts
    end

    RegA-->>Wallet: settlement events (EventLog)
    RegB-->>Wallet: settlement events (EventLog)
    Wallet-->>Trader: Swap confirmed
```

1. **Intent and Quotation.** A trader will request a quote (swap Token A → Token B)
   through the **venue UI**, which will later drive the trader's wallet over the
   [CIP-0103](https://github.com/canton-foundation/cips/blob/6f37c896a5a76ec3bc1aa67bc045623ae5df41e5/cip-0103/cip-0103.md)
   dApp API for the allocation signatures (step 2). The venue operator backend will check the trader against its
   KYC/KYB systems and custom compliance checks
   ([D1 screening](#d1-compliance-through-off-ledger-screening)) and serve,
   **off-ledger**, the current reserves together with the current
   `PoolState` as a disclosed contract, so the trader's participant can
   verify the figures against a `dvv`-signed state, a quote signed by the
   operator, and the settlement info naming `dvv` as executor - but no
   amounts: the **UI computes the exact legs and, from a slippage tolerance
   the trader chooses, `minOut` client-side**, showing `minOut` in token
   units before signing, so the operator learns a trade's size only from
   the committed allocation. Nothing will be created
   on-ledger for a quote. The same screening will re-run before the settle
   submission in step 3.
2. **Trader Allocation.** Through the UI, the trader will sign and submit a
   **single transaction** exercising `AllocationFactory_Allocate` at each
   registry: at the input registry it will lock their Token A into an iterated
   `Allocation` (send `Δin` Token A, `minOut` in its metadata), and at the
   output registry it will create an unfunded iterated receipt allocation for
   Token B - both designating `dvv` as the authorized executor.
3. **Atomic Batch Settlement.** `vo` will exercise, through its
   delegation, `Pool_Swap` over a **batch of pending swaps**, each with the
   settlement id its own allocations carry and each with the `Δout` the
   backend computed. The venue's choice will check each swap in arrival
   order on the reserves left by the previous one - the attached `Δout`
   against `minOut` and the curve, the deadline, the grant, the terms - and
   skip any swap that fails its own checks (reporting it in the result for
   the backend to re-queue or cancel), attach the actual legs to the
   iterated allocations, allocate the pool's output leg from the recorded
   reserve holding (the `dvv` party owns the reserve holdings and signs the
   `Pool`, so no per-swap pool signature is needed), and settle each swap's
   pair of allocations with one `SettlementFactory_SettleBatch` per
   registry, all inside the one transaction. The
   registries' own implementations then move the holdings, credit each
   trader's output, and emit `EventLog` events; the choice finally replaces
   the `PoolState` with the batch's net reserve update and records a receipt
   per settled swap naming the state the batch started from. This will all commit in one
   Daml transaction: the reserve update and every settlement leg will land
   together or not at all, so the published price and the assets delivered
   will never diverge.

### Execution Model

In an EVM AMM a swap is one synchronous RPC round-trip. In our Canton DEX, only the final
settlement will be atomic: `Pool_Swap` will commit the curve check, both legs,
and the reserve update in one Daml transaction.

Every earlier step will be a separate asynchronous ledger command from a
different party, orchestrated off-ledger by the venue backend. Neither the operator
nor the `dvv` party takes custody of in-flight trader funds either way.

Step-by-step execution of a swap:

| # | Step | Submitter | Kind |
|---|---|---|---|
| 1 | Quote request | trader (venue UI) | synchronous off-ledger RPC; nothing on-ledger |
| 2 | Trader allocation (locks funds) | trader wallet | ledger command; trader online to sign |
| 3 | `Pool_Swap` settle batch (many swaps; allocates the pool legs in the same transaction) | venue operator (`dvv` delegation) | one atomic Daml transaction for the whole batch of trades; final at the mediator verdict; preceded by the backend's off-ledger compliance checks |

Assumptions:

- Between steps 2 and 3 the trader's funds will be locked; the lock will be
  time-bounded and the trader will always have a unilateral exit
  ([section 5.4](#54-failure-modes-and-recovery)).
- A stalled workflow will block nothing else on the ledger, only the venue or other entity's backend.
- Command deduplication (24h) makes backend crash-restart safe: re-submitting
  a settle cannot double-execute. Additionally, a batch swap can not execute twice due to not having the necessary funds and allocations.
- A batch that fails because one trader's participant node does not confirm
  in time will be resubmitted without that trader's swaps. Their allocations
  cannot be cancelled: the trader signs their allocation, so
  `Allocation_Cancel` needs the same node to confirm. They stay live until the
  trader withdraws them after `settlementDeadline`. The resubmitted
  `Pool_Swap` records the exclusion on the batch itself: its choice metadata
  (`meta`, key `dex.reference.openzeppelin.com/excluded-no-confirmation`,
  [section 4.1](#41-component-pool-state-and-configuration)) lists the
  settlement ids of the excluded requests, so an auditor can tell why
  pending allocations are missing from it. If no swap remains to resubmit, the next batch on that pool
  carries the report. The report is the operator's assertion; the auditor
  corroborates it against the allocation staying unsettled and the trader's later
  `Allocation_Withdraw`.

**Batch formation.** CIP-0112 requires the settlement value to
[match across every allocation in a batch](https://github.com/canton-network/splice/blob/22e775d614ad67af0290380ae4ab07dd2dceb62d/token-standard/splice-api-token-allocation-v2/daml/Splice/Api/Token/AllocationV2.daml#L413-L420).
The venue takes the simplest shape: each request's allocations share a
`SettlementInfo` of their own, whose id encodes the request's terms and
whose `cid` is the pool, and the pool settles each request with one
`SettleBatch` per registry inside the batch transaction. Nothing in an
allocation names a batch, so the backend batches freely with no
coordination, a pending request may join any later batch before its
deadline, and the batch's composition is read from the choice itself: its
argument list in the transaction and its result (settled and skipped).

**Batch composition and pre-flight.** A batch is a prefix of the pool's
queue in arrival order, where arrival order is the ledger order in which the
requests' allocations were created, not the order in which the backend saw
them, so the auditor can verify first-come-first-served from the ledger
alone; the batch is cut at the size cap or at the batch interval, and the
next batch starts where the previous one ended. Before submitting, the
backend simulates the batch in fill order against its view of the active
contracts: it folds the curve to compute the outputs it will attach, checks
each swap's `minOut` and each provision's bounds, checks that each
allocation and grant is still active and matches the request, and requires
the deadline margin to exceed the ledger-time tolerance plus the expected
confirmation time; requests predicted to fail are left out. On-ledger, any
check the choice performs on a single request - its signed bound, the curve
bound on its attached output, its deadline, its grant, its terms - skips
that request rather than failing the batch; the batch fails only on
pool-level checks (reserve backing, configuration and state match, batch
shape) or on errors the choice cannot intercept (an archived contract, a
registry failure), which the pre-flight exists to keep out. A batch the
ledger rejects is diagnosed from the error, the offending request removed,
and the rest resubmitted from current state. A request the choice skips for
a transient cause goes back to the head of its queue, and after a
configured number of consecutive failed attempts it is cancelled with a
reason code and its trader re-quotes; one skipped for a non-transient cause
(grant mismatch, altered terms, expiry) is cancelled at once.

**Progress tracking.** The venue backend will track each swap as a state
machine keyed by `SettlementInfo.id` or `transferLegId`, driven by **ACS ingestion**: the backend
will ingest the active contract set and act whenever a trade becomes
executable - the required allocations exist and match the current `Pool`
state. A swap that stops progressing will time out against its deadline and
mark the workflow stuck, raising an operator alert and a trader-visible status (pending
step, owing party, the deadline after which the trader can withdraw).
[Section 5.4](#54-failure-modes-and-recovery) enumerates the stuck states and
their exits.

### Time Model

Time plays one role in the design: **the trader bounds how long their funds
may stay locked**. Each allocation carries a trader-chosen
`settlementDeadline` (CIP-0112): the venue must settle before it, and after it
the trader can unilaterally withdraw. Ledger time is accurate only to
`ledgerTimeRecordTimeTolerance` (60s default), so the bound is fuzzy by that
much. Guidance per flow: minutes for both swaps and liquidity operations, since we assume the operator backend is automated, and will act quickly on the needs of the users.

### Pool Creation, Liquidity Provision and Removal, and Fee Accrual

**Pool creation** precedes everything: `dvv`, the sole `Pool` signatory,
authorizes the create as an externally signed, consortium-approved
transaction; every later recreate inherits its authority from the
`Pool`. The proposal carries the seed: a seed provider, which may be any
party including the operator, locks both seed amounts in two
allocations naming `dvv` as executor, at the price it chooses; the amounts
must lock a positive LP supply. `dvv`'s acceptance settles the seed in the same
transaction that creates the pool, so no empty pool ever exists and no
configured initial ratio exists. The seed is a permanent contribution: its
whole LP supply is locked, no LP token is minted for it, and the provider
receives only a receipt recording the amounts. A rejected, withdrawn or
lapsed proposal's seed returns after its deadline.

Liquidity provision will reuse the swap's allocation lifecycle, with the
LP-token mint riding the same settlement as a normal transfer leg:

1. **Deposit Allocation.** The LP will allocate its two deposits (`Δbase`,
   `Δquote`) into the pool's reserves (holdings owned by `dvv`), plus an unfunded receipt allocation at
   the LP-token registry authorizing receipt of the minted shares.
2. **Provision and Mint.** `vo` will exercise the provision choice
   through its delegation. One transaction will settle both deposits and the
   mint - a **transfer leg from the special `cip-112/mint` account** to the
   LP, authorized by `dvv` as that registry's admin on the send
   side and by the LP's receipt allocation on the receive side. The mint is a
   normal settlement leg: it emits an event and ensures exact-cover. The choice will compute the shares from the deposit it settles
   (`min(Δbase / baseState.reserves, Δquote / quoteState.reserves) · totalSupply`)
   and replace the `PoolState` with the increased reserves and
   supply. The seed never enters a batch: it settles inside the pool's
   acceptance, is the only provision that takes its amounts in full, and
   mints nothing: its `sqrt(Δbase · Δquote)` shares become the pool's locked
   initial supply.

The provider signs bounds of its own, the counterpart of the trader's
`minOut`: the maximum of each asset it is willing to deposit, a minimum
number of shares, and a band for the pool's quote-per-base ratio at
settlement. The provision choice takes only the ratio-matching amounts
(rounded up, so the provider absorbs every rounding remainder) and the
registry returns the rest in the same transaction; a provision whose ratio
at settlement is outside the band or whose shares fall below the minimum is
skipped and re-queued like a swap below `minOut`. The ratio band is what
protects a provider from being scheduled after a swap that moved the price,
whether the move was honest drift or the operator's own trade.

Removal will be the inverse. The LP will allocate its LP-token
holding, and `vo` will exercise, through its delegation, the removal choice: in one transaction it
will settle the LP tokens as a burn leg **to the special `cip-112/burn` account**
and the withdrawal
of the proportional `(shares / totalSupply)` of each reserve from the
`dvv`-owned holdings back to the LP as transfer legs, replacing the `PoolState` with reduced reserves and
supply. The provider signs minimum payouts per instrument, enforced the same
way; payouts round down, so the pool keeps the remainder, and the seed's
locked supply is never redeemable. Like every settling `Pool` choice, removal will be driven only by
`vo`, with the LP co-signing. Because provisions and
removals consume the same `Pool` and reserve holdings as swaps, the backend can
schedule them through the same batch pipeline
([section 5.5](#55-throughput-and-contention)).

**Fee accrual.** `feeBps` will be retained in the pool on each
swap, so reserves will grow relative to LP-token supply - fees will accrue
to LPs implicitly via redemption value rather than a separate claim.

Every flow, swaps included, will pass the same off-ledger compliance checks
before the operator submits it.

**Reserves vs. actual holdings - where the pool's value physically lives.** The
`Pool`'s `baseState.reserves` / `quoteState.reserves` are `Decimal` *accounting* figures;
they are **not** the assets themselves. The real value will live in TSv2
holdings **owned by the `dvv` party** (per asset) and every flow
above will move holdings into or out of `dvv`'s ownership, in the same
transaction that updates the reserve numbers:

- **On provision**, the LP's two committed `Allocation`s will settle into the `dvv`'s holdings, and both `reserves`
  figures will be incremented to match.
- **On removal**, the withdrawal legs will be funded *from* `dvv`'s holdings
  (`dvv` is the sender of each asset), and reserves
  will be decremented to match.
- **The invariant** that must hold is **`reserves == the amount of the one
  recorded reserve holding` per instrument**, checked on-ledger at the start
  and at the end of every batch. "Pool holdings" means exactly the two
  holdings the `PoolState` references, and nothing else: reserves change only
  through settled pool legs, each settlement re-allocates exactly the
  recorded holding and records its successor, and a stray holding owned by
  `dvv` in the pool account - however it got there - is neither merged into
  the reserve nor counted, so it can never move the share price. Because
  reserve updates and holding movements commit atomically, the two cannot
  drift within a transaction; incoming legs are consolidated into the one
  recorded holding by re-allocating it in every batch, so no separate
  consolidation step is needed. This requires the registry to return the
  unused part of a re-allocation as one holding. No governed choice
  reconciles a stray holding into the reserves; such a choice would itself
  be a donation path and is not part of the design.

### Privacy and Visibility Model

Canton guarantees reads only to a contract's signatories and observers; other
parties see a contract only transiently, when a transaction they witness
divulges it. Target visibility per template:

| Contract | Signatories | Observers |
|---|---|---|
| `Pool` | `dvv` party | `vo` party |
| `PoolState` | `dvv` party | `vo` party (the current operator; replaced at handover) |
| `Allocation` | instrument registry admin, the leg's authorizer | settlement executors |
| `EventLog` events | instrument registry admin | the leg's authorizer, settlement executors |
| LP-token holding | `dvv` party (LP-token registry admin), owner | none |

Consequences:

- **Traders hold no observer status on the pool's state.** Observer
  status would broadcast every reserve update (the venue's full
  flow, reconstructable by anyone) and multiply the swap's write cost per
  recipient ([section 6.1](#61-traffic-costs)). Reserves are not secret,
  though: the operator's API serves the current reserves to screened
  traders with every quote, together with the current `PoolState` as a
  disclosed contract, whose authenticated payload the trader's participant
  checks against the served figures; the receipt of a settled request names
  the state the batch started from. Only the first request of a batch is
  priced on exactly that state; later ones are priced on the reserves earlier
  requests left, which no receipt reveals, so that no trader learns another's
  fill.
  Configuration parameters - the instrument pair, `feeBps` - and the venue's
  halt status are published through the operator's API. Whether an
  instrument's own registry reveals reserves, pending orders or
  counterparties to parties outside the venue is a property of that
  registry, recorded per instrument by the listing policy. The venue
  operator observes the configuration and the state, so the backend quotes
  from its own projection. Its pre-flight and settlement also need contracts
  only `dvv` sees, the traders' grants and, after a handover, the `Pool`: the
  operator is hosted on one of `dvv`'s participants and reads as `dvv`, or a
  separate service reads as `dvv` and passes those contracts to the operator
  as explicit disclosures. The handover choice does not change who hosts
  `dvv`: giving the new operator this view, and taking it from the former one,
  is a separate topology step.
- **The venue adds no cross-trader visibility.** No venue contract or choice
  shows one trader another trader's requests, legs, receipts or holdings:
  receipts have a single trader observer, allocations are per trader, and
  batch choices have no observers. What a registry reveals inside its own
  settlement is outside the venue's control.
- **The venue operator sees everything.**
- **No compliance data on ledger.** Identity and check results live in the
  operator's off-ledger KYC/KYB and compliance systems. The only on-ledger
  traces are an enumerated reason code on a cancelled allocation and the
  exclusion report on a `Pool_Swap` batch ([execution model](#execution-model)),
  both carrying no PII and no screening detail, so the right-to-erasure
  conflict does not arise, and no third party learns who was screened or why.
- **The optional auditor sees what the `dvv` sees.** Observation-mode hosting of
  `dvv` is a deliberate disclosure that turns the venue's private
  view into an accountable one
  ([trust topology](#decentralization-and-trust-topology)).

### D1: Compliance through Off-Ledger Screening

Institutional DeFi requires that sanctioned or unverified parties cannot trade. The design enforces this **off-ledger, at the venue backend**: the backend will run custom checks on each party and settlement - through the compliance systems the operator already runs - before submitting; no attester party, attestation contract, or on-ledger registry will be operated. The gate covers every trade path because the `dvv` party is the **sole settlement executor**, exercised only through the operator's delegated submissions.

The trade-off is explicit: compliance is an operational guarantee of the venue, not a ledger-enforced one - a compromised or negligent operator can submit an unscreened settlement, and the ledger holds no evidence that a settled swap was screened ([section 5.3](#53-threat-model)) - so every screening decision must be checkable by the **auditor**. A funded allocation that fails screening is cancelled on-ledger (`Allocation_Cancel`) rather than silently skipped, with the cause as a coarse reason code in the choice metadata (`extraArgs.meta`, key `dex.reference.openzeppelin.com/cancel-reason`, one of `screening`, `limit`, `access`, `terms`, `deadline`, `retired`). The exclusion and its timing are then visible to the trader and to the auditor, and to nobody else.

### D2: Seizure

Locking an in-flight allocation or a user's LP token shares
and sweeping them to a preset custodian account (**lock-and-sweep**) is a registry
capability: each traded instrument's registry may ship it, disclosed through
the instrument listing policy ([section 5.3](#53-threat-model)), and the
**LP-token registry may likewise implement it for pool shares** if the venue so
wishes. Either way it sits outside the `Pool`'s authority - the swap path
itself grants no party a seizure power, consistent with the venue never
holding unilateral power over user funds.

Adopters should therefore vet each token before listing it: whether its
registry meets the design's requirements (iterated allocations,
allocate-and-settle in one transaction) and what freeze or seizure powers it
ships, since it might break pool invariants.

LP tokens are ordinary registry holdings and the pool's contracts do not
restrict their transfer. An adopter running permissioned pools decides, and
documents beside the pool's compliance policy, whether the LP-token
registry ships a transfer factory at all, restricts settlement to `dvv` as
executor, or leaves the tokens freely transferable, and whether LP tokens
may be listed as instruments in other pools. If the LP-token registry ships
a lock-and-sweep capability, that power belongs to the venue itself, since
`dvv` administers that registry, and must be disclosed as such.

### D3: Know-your-customer

Institutional DeFi requires participants to be identified. Identity is established **off-ledger, at onboarding**, through the operator's existing KYC/KYB systems; the backend will refuse to quote for or settle with unverified parties, and the ledger will carry no identity contracts. It does carry a **pool-access grant** per trader and pool, signed by `dvv`: the grant records that onboarding succeeded, holds no identity data, and is checked both when a request is created and again when it settles, so revoking it blocks new requests and pending settlements alike. Both D1 and D3 can be **optional per pool** (permissioned versus permissionless) as venue policy.

### D4: Authority and Privilege Transfer

Institutional DeFi requires administrative power to be explicit and accountable: every privileged action traces to a named authority. There is no single admin holding every privilege. Each action sits with the role responsible for it: swap execution, reserve custody, and LP-token minting and burning with `dvv` (driven by `vo` under delegation); the emergency brake is `dvv`'s revocation of the operator's delegation. A permission is bound by direct controllership when its holder is fixed for the life of the contract, as `dvv`'s is. When it must be swappable or revocable, it is a contract `dvv` signs that names the holder: the operator's delegation, which `dvv` hands over to a new operator in one transaction without recreating the `Pool`, and a trader's pool-access grant, which the operator issues and revokes through that delegation.

### Wallet Integration Requirements

A trader-facing wallet must support, per CIP-0112:

- creating and accepting allocation instructions, showing the standard
  allocation content before signing: the locked input leg, the settlement
  info, and `settlementDeadline`. The `minOut` rides in allocation metadata - its meaning is
  presented by the venue UI, and the trader's signature covers it.
  Rendering that key meaningfully to the signer is an explicit assumption on
  wallet providers integrating with the venue;
- letting the trader set the slippage tolerance behind `minOut` (and the
  provider's share minimum and ratio band), and showing the resulting bound
  in token units next to the quoted output before signing;
- carrying the hash of the operator-signed quote in the allocation metadata
  (key `dex.reference.openzeppelin.com/quote-hash`: the hex SHA-256 of the
  canonical quote, signed with the venue's published quote-signing key),
  so the quote the trader acted on is bound to the request for attribution;
  the pool does not check the hash, and an auditor, if any, compares it with
  the pool state at that time allowing for batches settled in between;
- exercising the unilateral withdraw once the deadline lapses;
- accepting disclosed contracts (verifying served reserves against the
  current `PoolState`);
- tracking swap status (pending step, owing party, deadline);
- exposing these flows to venue UIs over the
  [CIP-0103](https://github.com/canton-foundation/cips/blob/6f37c896a5a76ec3bc1aa67bc045623ae5df41e5/cip-0103/cip-0103.md)
  dApp API.

### Deployment and Bootstrap

Deployment order:

1. Parties onboarded and hosted per [party topology](#party-and-role-model-topology).
2. DARs distributed and **vetted**. A trader's participant node must vet the venue
   packages before the trader can be a contract stakeholder, so vetting rollout
   gates adoption.
3. Off-ledger venue systems deployed: the operator backend (quoting, ACS
   ingestion and triggers, batch scheduling), the venue UI, the compliance
   integration (KYC/KYB connections, the check policy), and
   optionally the auditor's checker replaying from its own node.
4. The `dvv` party signs the operator's delegation contracts
   ([section 4.2](#42-component-venue-operator-delegation)).
5. Pool creation as a `dvv` consortium-approved transaction (the `dvv` party
   is the sole `Pool` signatory), whose acceptance settles the seed in the same transaction
   ([section 5.1](#51-security-invariants) reserve integrity).
6. Pool discovery stays off-ledger: the operator's API publishes the live
   pools and their configuration; a trader verifies any pool by requesting
   explicit disclosure of the current `Pool`.

### Smart Contract Upgrade Process

The venue will use Smart Contract Upgrade (SCU) for additive changes to
DEX-owned packages. It will not upgrade a pinned Token Standard, settlement, or
library DAR: the package owner of that dependency will govern its upgrade
lineage, and the venue's listing policy will record the version it accepts.

Upgrades are themselves a `dvv`-authority concern: a new package version
changes what the contracts carrying `dvv`'s authority - the
`Pool` and the delegation contracts - can do. Protection sits at
the **vetting layer**: each of the `dvv` party's hosting nodes decides
which package versions it vets, and a transaction using an upgraded package
confirms only once the confirmation threshold of those nodes accepts it.
Deploying an upgrade is therefore an explicit act of the hosting consortium -
effectively a multi-sig over code - and no single operator or node can deploy
an upgrade that abuses the `dvv` authority.

An additive DEX release will keep its package name, increment its version, set
`upgrades:` to the prior deployed DAR, and only append `Optional` fields to
existing templates, records, and choice arguments; the
[Canton SCU guide](https://docs.canton.network/appdev/deep-dives/smart-contract-upgrade)
defines the remaining compatibility rules. These are compatibility rules, not
a promise that a change preserves trading economics or security policy.

Every upgrade will first define what each new `Optional` field means for a v1
pool: v1 pools read as `None` under v2 code, but a v2 pool carrying `Some` may
not be usable by an old, exact-version workflow. The release will test both
directions: v1 pools and pending allocations under the v2 implementation, and
the expected rejection of a v1 workflow facing populated v2 data.

As a worked example, take a new rule requiring jurisdictional approval on
every swap.

Adding a new `Pool_SwapWithJurisdiction` choice is not enough: the old
`Pool_Swap` stays callable, so the control would be optional. The v2 release
therefore changes the body of `Pool_Swap` itself to require a jurisdictional
approval, stored as a new `Optional` configuration field on the `Pool`.
Existing pools read as `None` under v2 code, so the release
must define what `None` means: here, "swaps disabled until configured",
never "skip the check".

The same field is what retires the old code path. SCU does not delete the v1
DAR: while it stays vetted, a caller can pin the old package id and run the
old choice body, so a deprecation marker is not an access control. But once
a pool is recreated with the field set (a consuming configuration choice,
under the pool signatory's authority), its data no longer downgrades to a
v1 view, so the old `Pool_Swap` cannot execute against it. The rollout is
therefore: vet the v2 DAR on every affected participant, halt swap intake, drain
pending allocations (settle the ready ones, cancel or deadline-lapse the
rest), recreate each pool with the field set, switch wallets and services to
by-package-name identifiers with the v2 package preference, and resume.

This path covers compatible changes only. If the curve, parties, key, or
pool accounting changes incompatibly, the venue instead deploys a separately
named package and template, adds a consuming migration choice to the old
template, and migrates pools in a maintenance window, one or more
transactions per active pool.

Before release, the venue will run `dpm build` with the `upgrades:` lineage and
`dpm upgrade-check --both`, validate the DAR against the target participant, and
exercise the workflow on LocalNet with the actual stakeholder vetting topology.

### Extension Points

Each extension is classified by the process above. It uses a compatible SCU
release only when it preserves existing data and policy; otherwise it uses a new
template and an explicit migration:

- **Alternative curves.** A stable-swap or concentrated-liquidity pool is a new
  template over the same allocation lifecycle and settlement spine; only the
  curve check in the swap choice changes.
- **Protocol-fee switch.** An `Optional` operator share on the `Pool` routes a
  fraction of `feeBps` to the `vo` instead of reserves, giving the
  operator on-ledger revenue.
- **TWAP price feed.** The `Pool` accumulates a time-weighted price and
  publishes it as an oracle, hence becoming a price source.

### Consumption and Customization

Adopters consume the DEX packages in one of two ways, with the recommended
option to be decided at implementation time:

- **Import the published DAR.** The packages keep the OpenZeppelin name and
  upgrade lineage: integration and fixes are ordinary dependency upgrades,
  but a template patch can only arrive as an OpenZeppelin release (or a
  full migration).
- **Vendor and rename.** The adopter copies the source at a pinned, audited
  release and republishes it under its own package name: it owns the
  upgrade lineage and can deploy fixes independently of any third party, at
  the price of maintaining the fork and stepping outside the audited
  artifact with any local change.

Either way, behavior that varies per venue - `feeBps` and the protocol-fee
switch - is expressed as fields and `Optional` configuration on the `Pool`,
changed through governed choices rather than code changes.

---

## 4. Sample Component Structure

These snippets show the **shape** of each component - types, signatories,
keys, and choice declarations - with choice bodies summarized in comments
rather than implemented. They are **design sketches**, not yet implemented in any 
end-to-end Daml Script.

### 4.1 Component: Pool State and Configuration

The `Pool` holds the constant-product AMM state; `PoolAssetState` factors out
the per-asset half (instrument, reserve holding, reserves).

- **Stable identity.** The `Pool` is a long-lived anchor addressed by
  contract id in every choice; the figures that change live in a separate
  `PoolState`, replaced once per batch. No contract key is relied on, since
  keys are not unique; the sketch below keeps the per-asset state inline for
  brevity.
- **Single entry point.** `Pool_Swap` - nonconsuming on the `Pool`,
  consuming the `PoolState`, controlled by `dvv` - executes a **batch of
  swaps** in arrival order: each fills on the reserves the previous one left,
  and the state is replaced once with the net update.
- **Trader bounds.** Each trader locks only their input; the operator
  attaches `Δout`, and the choice checks it at settlement on live reserves:
  at least the signed `minOut` and never beyond the curve
  ([the AMM math](#the-amm-math)). Input amounts come from the allocations,
  never from the operator; the settlement factories come from the pool's
  configuration, set by `dvv`, never from the batch. Each swap names the
  trader's pool-access grant, re-checked at settlement.
- **Skipped and excluded swaps.** A swap that fails any of its own checks -
  `minOut`, the curve bound, deadline, grant, terms - is skipped and listed
  in the choice result while the rest of the batch settles; only pool-level
  checks or errors the choice cannot intercept fail the batch. `meta`
  carries, under documented keys, the allocations the operator left out of
  this batch and why, so an auditor can account for every pending allocation
  ([execution model](#execution-model)).

```daml
module OpenZeppelin.Experimental.Dex.Amm where

import Splice.Api.Token.HoldingV2 (Holding, InstrumentId)
import Splice.Api.Token.AllocationV2
import Splice.Api.Token.MetadataV1 (Metadata)

data PoolAssetState = PoolAssetState with
    instrumentId : InstrumentId
    holdingCid : ContractId Holding   -- single consolidated reserve holding, owned by dvv
    reserves : Decimal

data SwapSpec = SwapSpec with
    inputAllocationCid : ContractId Allocation
    receiptAllocationCid : ContractId Allocation
    accessCid : ContractId PoolAccess   -- the trader's grant, re-checked at settlement
    baseToQuote : Bool
    amountOut : Decimal   -- attached by the operator; checked against minOut and the curve, not recomputed
    -- no input amount: amountIn is read from the input allocation's funding

template Pool
  with
    dvv : Party
    vo : Party
    baseState : PoolAssetState
    quoteState : PoolAssetState
    feeBps : Decimal
    lpTokenSupply : Decimal
  where
    signatory dvv
    observer vo
    -- addressed by contract id in every choice; no key is relied on

    -- Body (omitted): verify the reserve holdings back the reserves; walk the
    -- batch in arrival order, checking each swap's grant, terms, deadline and
    -- attached amountOut (>= minOut, within the fee-exclusive curve bound) on
    -- the reserves left by the previous swap, and skipping any swap that fails
    -- its own checks; allocate the pool's leg under the dvv authority (it owns
    -- the reserve holdings) through the factories fixed in the pool's
    -- configuration; settle each swap's pair with one
    -- SettlementFactory_SettleBatch per registry, no next-iteration funding;
    -- verify the backing again; replace the state with the net reserves;
    -- record a receipt per settled swap.
    nonconsuming choice Pool_Swap : SwapBatchResult   -- new state, receipts, skipped swaps with reasons
      with
        swaps : [SwapSpec]   -- each carries its own SettlementInfo on its allocations
        stateCid : ContractId PoolState
        venueOperator : Party   -- supplied by the delegation from its own field
        meta : Metadata   -- exclusion report and other batch annotations, documented keys
      controller dvv, venueOperator   -- reachable only through the delegation, where dvv's authority is present

    -- Pool_Provision
    -- Pool_Removal
```

The declarations follow the vendored Splice V2 API shapes.

### 4.2 Component: Venue Operator Delegation

The `dvv` party's authority is reachable only through choices on contracts it
signs ([trust topology](#decentralization-and-trust-topology)). The delegation
contract is that surface: `dvv` signs it, `vo` controls
its choices, and exercising one carries the `dvv` authority into the inner
exercise, satisfying `Pool_Swap`'s controller. The operator also uses the delegation to grant and revoke pool access. The choices here are the
venue's **only permitted call patterns**: the operator picks when and with what
arguments, and can reach nothing else. Replacing a lost operator is a new
delegation; revocation is a `dvv` choice
([section 5.4](#54-failure-modes-and-recovery)). No participant submits as
`dvv` for venue flows: the operator's node hosts `dvv` with confirmation
permission at most, so a batch carries `dvv`'s authority solely through
this contract and `dvv` never signs a batch. The inner `Pool` choices name
the operator as a choice-argument controller beside `dvv`, supplied by the
delegation from its own field, so they are reachable only from here.

```daml
-- Nonconsuming: one delegation serves every batch until revoked.
template VenueDelegation
  with
    dvv : Party
    vo : Party
  where
    signatory dvv
    observer vo

    -- Body (omitted): exercise poolCid swapArgs with venueOperator = vo,
    -- settling the whole batch of swaps in one call; the pool is named by
    -- contract id, never by key.
    nonconsuming choice VenueDelegation_Swap : SwapBatchResult
      with
        poolCid : ContractId Pool
        swapArgs : Pool_Swap
      controller vo

    -- Provision and removal delegations follow the same shape; the LP's
    -- authority rides its allocations, so no extra controller is needed.
    -- VenueDelegation_Cancel: early return of one request's allocations
    -- (Allocation_Cancel with a reason code in the choice metadata).

    choice VenueDelegation_Revoke : ()
      controller dvv
```

---

## 5. Security & Auditability

The design prioritizes verifiable security. Simplicity over complexity minimizes the
surface for logic exploits, and Canton's per-party projections create natural
containment boundaries.

### 5.1 Security Invariants

The reference implementation keeps a numbered invariants document
(`artifacts/03-invariants.md`: `INV-n` for on-ledger and `OFF-n` for
off-ledger properties, each with its enforcement and test); the list below
states the design-level properties it enforces.

- **Authority (INV-1 to INV-6, INV-47 to INV-51)**:
  - Every venue contract listed here - the `Pool`, its configuration and state, and every receipt - is signed by `dvv` alone and is created or replaced only inside choices `dvv` controls.
  - Every settlement and every early cancel is submitted by the current venue operator alone and carries `dvv`'s authority through the delegation contract `dvv` signed; `dvv` never signs a batch, and no participant hosts `dvv` with submission rights for venue flows. Neither party alone can move reserves, mint or burn LP tokens, or replace the pool state: the operator has no authority without an active delegation, and `dvv` never exercises the settle path itself.
  - The current operator is named by exactly one `dvv`-signed contract, changed only by a consuming `dvv` choice; the operator cannot transfer or extend its own role. At the moment of a change the previous operator loses every venue power and the new one gains them, without recreating the `Pool`, so pending allocations stay valid and are kept: the new operator settles the queues in their original order. The pool factory and each pool's configuration and state, which name the operator, are replaced with identical successors in the handover transaction.
  - `dvv`'s registry powers - the pool account, LP minting and burning - are exercised only inside pool choices. Whoever holds `dvv`'s external signing keys is not bound by those choices; the guarantee rests on the confirmation threshold across the consortium's nodes and on the consortium's commitment not to use the keys outside the venue.
  - A trader's funds move only through allocations the trader signed, in full: the trader is the sole party able to lock their holding, the pool never archives or allocates a trader holding, every trader allocation settles with no next-iteration funding, and unused budget returns in the same transaction. The settlement deadline blocks the trader from withdrawing before `settlementDeadline` ([time model](#time-model)); only the venue's cancel ends a lock early.
  - Within one registry, the venue operator can only drive a settlement over the exact committed allocations: the pool derives the liquidity legs from the trader's signed terms and the live reserves, reads a swap's input from the allocation, and checks the swap output the operator attaches against the trader's signed `minOut` and the curve; any altered term, substituted trader or reused allocation skips the request. The output leg is drawn only from the trader's receipt approval and never below their signed `minOut`.
  - Across registries, partial settlement is prevented by the pool choices settling both registries in one Daml transaction ([trust topology](#decentralization-and-trust-topology)), under the key-holder assumption above; the settlement factories a batch can reach are fixed in the pool's configuration by `dvv` and never supplied by the operator.
  - Every request and every settlement is bound to an active pool-access grant for the request's trader; archiving a grant blocks new requests and pending settlements alike.
- **AMM Conservation (`x · y = k`, INV-53 to INV-55)**:
  - The pool asserts, on every attached swap output, the fee-exclusive bound `(reserveIn + amountInWithFee) · (reserveOut − Δout) ≥ reserveIn · reserveOut` on live reserves; it is tight, so the curve's floored output passes and any larger output fails, and the operator cannot hand the fee to a trader. The product of the booked reserves is then at least the product before the swap, with the fee as margin. Every rounding direction is specified ([the AMM math](#the-amm-math)): swap output, withdrawal payouts and share issuance round down, deposit costs round up, so no rounding ever favours the party being paid.
  - `minOut` is the trader's own bound; a swap below it is skipped, never settled, and the venue applies no slippage threshold of its own.
  - The settlement of the swap legs and the update of the pool reserves must happen atomically. 
- **Reserve integrity and share issuance (INV-21, INV-33 to INV-39)**:
  - Reserves change only through settled pool legs. Each reserve is backed by exactly one recorded holding, checked on-ledger at the start and end of every batch; a stray holding owned by `dvv` in the pool account is neither merged nor counted, so a donation cannot move the share price and the classic [first-depositor / share-inflation attack](https://www.openzeppelin.com/news/a-novel-defense-against-erc4626-inflation-attacks) of vault designs does not apply.
  - The seed provision sets the first price from its own amounts and counts its whole `sqrt(Δbase · Δquote)` supply in `lpTokenSupply` without minting a holding for it, so the seed is never redeemable; it bounds the value of one share so that rounding in later mints stays negligible. The seed settles inside the pool's acceptance, so no empty pool ever exists; it takes its amounts in full and must lock a positive supply. No minimum seed is enforced on-ledger: keeping dust pools off the venue is part of `dvv`'s review before acceptance. No choice reconciles a stray holding into the reserves.
  - LP-token supply equals the circulating LP holdings plus the seed's locked supply; proportional issuance never dilutes existing providers, and removal never pays more than pro rata nor empties a reserve.
  - Providers sign bounds of their own - maximum deposits, a minimum share count, a ratio band, minimum payouts - enforced at settlement exactly like `minOut`; a provision outside its band is skipped and re-queued.
- **Funding Conservation**:
  - On every settle path the engine enforces that an authorizer's archived locked inputs cover its SenderSide obligations per instrument.
  - Per instrument, the reserves accounted for in the pool state equal the one `dvv`-owned holding the state records for that asset.
- **Privacy (INV-7, INV-8, INV-61)**:
  - Traders hold no observer status on the pool's state; what the venue guarantees is that no venue contract or choice exposes reserves, or another trader's requests, legs, receipts or holdings, to a trader. The served reserves are verifiable: every quote comes with the current `PoolState` as a disclosed contract, and receipts name the state a request was priced on. What an instrument's registry reveals inside its own settlement, or publishes, is that registry's property, recorded per instrument by the listing policy.
- **Auditability (INV-60, INV-62)**:
  - Every committed swap is independently verifiable by an auditor, if the adopter appoints one, from its own node's projection: the attached output against the curve, the trader's signed `minOut` bound, and arrival-order batch composition against the ledger order of the allocations ([trust topology](#decentralization-and-trust-topology)). Every quote the operator serves is signed and its hash rides in the allocation for attribution; the pool does not check it, and an auditor comparing a quote with the pool state of that time allows for batches settled in between. The venue provides these means and no auditor: an adopter's auditor builds its own observability on them.
  - Every exclusion from a batch is recorded on-ledger and verifiable by the auditor from its own projection: a request the choice skipped, in the choice result; a screening exclusion or a request that exhausted its retries, as an `Allocation_Cancel` carrying its reason code; a trader whose participant node did not confirm, as an entry in the resubmitted batch's exclusion report, with the allocation left unsettled until its owner withdraws it ([execution model](#execution-model)).
- **Pool identity (INV-19, INV-29)**:
  - Every choice addresses the pool, its configuration and its state by contract id, so the target of a batch is explicit and auditable; one pool per instrument pair, in either order, and one pool per `poolId` are enforced by the backend and `dvv` tooling before a proposal is made or accepted; two pools with one `poolId` would share an LP instrument.
- **LP-token policy (OFF-36)**:
  - LP tokens are ordinary registry holdings; whether they may be transferred outside the venue, or listed as instruments, is an adopter decision stated with the pool's compliance policy ([seizure](#d2-seizure)).

### 5.2 Validation strategy

The executable compliance and interoperability
experiments validate the shared mechanisms referenced by this report. A DEX
implementation additionally needs unit and integration tests for curve math,
slippage, share issuance, reserve accounting, ordering, contention, and every
authority failure path.

The implementation will use the OpenZeppelin Daml security tooling:
[daml-lint](https://github.com/OpenZeppelin/daml-lint) for static analysis of
the Daml sources. High-value invariants (conservation,
division safety) from [section 5.1](#51-security-invariants) can
additionally receive symbolic verification with
[daml-verify](https://github.com/OpenZeppelin/daml-verify). The Daml Script
suite will also include **negative tests** for every authority and validation
failure path, in the style of the token standard's
[negative allocation tests](https://github.com/canton-network/splice/blob/main/daml/splice-amulet-test/daml/Splice/Scripts/TokenStandard/TestAmuletAllocationNegative.daml).

### 5.3 Threat Model

| Vector | Attack | Mitigation |
|---|---|---|
| Malicious venue operator state manipulation | Venue operator submits a settlement batch favoring their own holdings, bypassing the price curve or extracting excessive slippage. | `Pool_Swap` checks every attached output on live reserves against the fee-exclusive constant-product bound ([section 5.1](#51-security-invariants)) and binds every fill to the trader's signed input and `minOut`; an off-curve or below-minimum fill is skipped on-ledger and never settles. |
| Executor partial settlement / `Pool_Swap` bypass | With allocations committed at two registries, a settlement-executor key settles the trader's input batch without the pool's output batch (taking the input), or exercises a settlement factory directly, skipping the curve and reserve update. | The executor authority is reachable only through `dvv`-signed delegation choices calling `Pool_Swap`, which settles both registries in one transaction ([trust topology](#decentralization-and-trust-topology)). A compromised backend can delay or reorder, never partially settle. |
| Compliance evasion | A non-compliant or unverified party attempts to trade, or a settlement is submitted that was never checked. | The backend screens every party and settlement before submission and logs each decision ([D1 screening](#d1-compliance-through-off-ledger-screening)). Residual: enforcement is operational, not ledger-enforced; mitigated by the on-ledger cancel reason codes and the auditor. |
| Failed SCU rollout | A poorly executed upgrade makes a live `Pool` or pending allocation unusable, or a client selects an unintended package version. | Releases preserve the SCU-compatible surface, define `None` semantics, and test v1 state under the v2 workflow; breaking changes use an explicit migration ([SCU process](#smart-contract-upgrade-process)). |
| Malicious venue package upgrade | An SCU release deploys choices that abuse the `dvv` party's authority (new delegation shapes, an altered curve). | Upgrades bind at the vetting layer: the `dvv` party's hosting nodes vet only third-party-audited venue DARs, and an upgrade takes effect only once their confirmation threshold accepts it ([SCU process](#smart-contract-upgrade-process)). |
| Venue Operator swap re-ordering / private MEV | The venue operator sees traders' allocations before batching and can order or delay batch-settlement submissions to its own benefit (e.g. sandwiching a large swap). MEV does **not** disappear on Canton - it moves from a public mempool into the venue operator's private view. | The signed `minOut` bounds every fill; an auditor, where the venue deploys one, makes ordering abuse provable after the fact ([trust topology](#decentralization-and-trust-topology)); fee revenue from honest volume is another mitigation - the venue and its validators earn more from running a good business than from extraction. |
| Malicious or buggy token registry | Settlement executes registry-implemented code for both legs. A hostile registry can fail legs selectively (griefing one side of a pair), inflate supply and drain the pool through the curve, freeze the pool's reserve holdings via its own freeze or seizure capability, or break settlement with a bad upgrade. | Listing is a trust decision gated by an **instrument listing policy**: audited TSv2 code, bounded admin powers, disclosed freeze or seizure capabilities, SCU-conformant upgrades, factory contracts signed by the registry admin, and a visibility check of who signs and observes the registry's holdings, allocations, cancels and settlements and whether any of them publishes what it sees, recorded as a per-instrument privacy statement for traders. The curve cannot defend against supply inflation; the policy is the only mitigation. |
| Infrastructure censorship or delay | A sequencer or the venue's participant node delays submissions until `settlementDeadline` lapses, stalling the venue and handing traders a free withdraw option (exit if the price moved against them). | The multi-hosted `dvv` party, deadline monitoring with re-quote on lapse, deadlines sized to absorb transient delay; residual risk accepted. |

### 5.4 Failure Modes and Recovery

The adversarial vectors above are complemented by liveness failures: parties
that crash, stall, or never show up, and the infrastructure they depend on.
The design handles all of them under one invariant:

**Bounded custody.** Every locked holding has a unilateral, time-bounded exit
path for its owner: no combination of counterparty inaction, operator crash,
a venue halt, or contention can extend custody past
`settlementDeadline`. The residual exception is a listed registry's own freeze
or seizure capability, disclosed and bounded through the instrument listing
policy ([section 5.3](#53-threat-model)).

Bounded custody covers allocations; LP reserves sit in the `dvv`-owned
holdings indefinitely, and removal - like every consuming `Pool` choice - runs only
through the operator, both to keep the compliance gate in front of every
settlement and to avoid LP-driven contention on the `Pool`
([section 5.5](#55-throughput-and-contention)). Losing the operator therefore
blocks LP withdrawal: LP reserves are custodial with respect to liveness,
not value. Recovery is at the party layer rather than through a
parallel exit path: a lost or misbehaving operator is replaced by a `dvv`
transaction that leaves the `Pool` and every pending allocation intact and
replaces the factory and each pool's configuration and state with identical
successors observed by the new operator, after which pending requests, kept across the
change, settle under the new operator; the consortium commits to a replacement
service level because LP exits wait on it. A lost operator thus gets a new delegation from the `dvv`
party ([authority transfer](#d4-authority-and-privilege-transfer)), and
the `dvv` party itself is multi-hosted, so its hosting consortium
can re-home it and resume operation
([trust topology](#decentralization-and-trust-topology)). The residual case - the
`dvv` party unrecoverable even by its consortium - strands LP reserves
and is an accepted risk of the operator-serialized design.

| Failure | Effect while pending | Recovery path | Funds locked at most |
|---|---|---|---|
| Quote RPC times out | nothing on-ledger; the quote is the only synchronous off-ledger call in the flow | trader retries the quote | nothing locked |
| Trader never allocates | nothing on-ledger; the quote simply lapses | trader re-quotes when ready | nothing locked |
| Trader wants out before the deadline | funds locked until `settlementDeadline` |  deadline lapse + withdraw | `settlementDeadline` |
| Swap or provision failing one of its own checks at settlement (signed bound, curve bound on the attached output, deadline, grant, terms) | skipped by the choice, the rest of the batch settles, funds untouched | the backend re-queues a transient cause and cancels a non-transient one with a reason code; after the configured retries a transient cause is cancelled too and the trader re-quotes | `settlementDeadline` |
| Operator crashes or griefs (never settles) | both legs locked | committed allocations become withdrawable after the deadline (the griefing cap in the [time model](#time-model)) | `settlementDeadline` |
| Trader's node fails to confirm the batch | the whole batch's settle rejected | backend resubmits without that trader's swaps and reports the exclusion in the resubmitted batch ([execution model](#execution-model)); the allocation cannot be cancelled without that node, so the trader withdraws at the deadline, or re-quotes with other funds | `settlementDeadline` |
| Venue validator out of traffic | venue submissions rejected at the sequencer | traffic top-up and monitoring ([section 6](#6-network-economics-traffic-costs-and-app-rewards)); trader exit unaffected (own validator) | `settlementDeadline` |
| Synchronizer outage | ledger halted: no one can settle, and no one can withdraw | service resumes; if `settlementDeadline` lapsed during the outage the allocation is withdraw-only | outage duration + `settlementDeadline` |
| Venue operator or `dvv` party gone permanently | no new settles; LP removal blocked | a lost operator gets a new delegation from the `dvv` party ([authority transfer](#d4-authority-and-privilege-transfer)); a lost `dvv` party is re-homed by its hosting consortium; reserves stranded only if the `dvv` party is unrecoverable | allocations: `settlementDeadline`; reserves: until a successor operates |

Each row becomes a Daml Script test in the reference implementation (RI) test suite.

Bounded custody caps the loss, not the inconvenience. A trader whose
counterparties stall (an operator that
never settles) still waits out `settlementDeadline`
before withdrawing, and locked capital has an opportunity cost. Service
quality is therefore a market force: pools are cheap to deploy and liquidity
is portable, so traders and LPs facing poor fill rates, slow settlement, or
frequent halts will migrate to pools with better operators. Chronic liveness
failure is a competitive problem for a venue before it is a safety problem
for its users.

### 5.5 Throughput and Contention

Every settlement batch archives and recreates the pool's single `PoolState` contract and its consolidated reserve `Holding`s ([reserves vs. actual holdings](#pool-creation-liquidity-provision-and-removal-and-fee-accrual)),
so batches against the *same* pool serialize: two concurrent batches consume the same
`PoolState`, and the synchronizer commits one and forces the other to retry against the
new state. Contention is therefore per-pool, a consequence of the consuming reserve
update. Because every consuming `Pool` choice -
swap, provision, removal - is driven by the venue operator alone, the backend
can sequence them: contention on a pool is a scheduling concern for one
submitter, never a race between parties.

Against an EVM AMM the design also has structural throughput advantages: with no
public mempool and no global state tree, (a) independent pools settle in parallel,
(b) there is no public-mempool MEV/front-running tax on the critical path, and (c)
several allocations can ride one `SettlementFactory_SettleBatch` (they must share one `SettlementInfo`; otherwise batching needs chained `SettleBatch` calls), and
`Pool_Swap` batches many swaps into a single net reserve update, amortizing a
confirmation round-trip and one `Pool` archive-and-recreate over many fills.

---

## 6. Network Economics: Traffic Costs and App Rewards

Canton meters every ledger transaction as synchronizer traffic and pays apps
back through Splice rewards.

### 6.1 Traffic costs

Traffic beyond a small free base rate is bought in Canton Coin and burned by
the submitting participant's validator. Cost is proportional to serialized
view bytes with read amplification per recipient
(`writeCost * (1 + recipients * readFactor / 10^4)`, summed per envelope). The
price is calibrated so a standard Canton Coin transfer burns about 1 USD
([CIP-0042](https://github.com/canton-foundation/cips/blob/6f37c896a5a76ec3bc1aa67bc045623ae5df41e5/cip-0042/cip-0042.pdf));
the current 60 USD/MB is set by the Tokenomics Committee under the authority
delegated by [CIP-0084](https://github.com/canton-foundation/cips/blob/6f37c896a5a76ec3bc1aa67bc045623ae5df41e5/cip-0084/cip-0084.md).

Implications:

- A swap costs more than a transfer. It is roughly two ledger transactions
  (the trader's allocation transaction - both registries in one submission -
  and the settle;
  the settle batch and the pool's in-transaction allocations amortize across
  many swaps) where a plain transfer is one, and the settle is the heaviest,
  carrying more views and informees than a two-party transfer. The bill is
  also split: the trader pays for their allocations, the venue for the
  settle. The working estimate is a few USD
  per swap; exact figures come from the M2 DevNet measurement of all four
  flows.
- Failed transactions burn traffic too, e.g. losing the contention race on a hot
  `Pool`, and earn no rewards: CIP-0104 credits only successful confirmation
  requests ([section 6.2](#62-app-rewards)). This strengthens the value of
  batching ([section 5.5](#55-throughput-and-contention)) and opens a griefing angle:
  an adversary can feed the operator quotes doomed to fail and let it pay for
  the settles. This risk is limited, since the adversary burns traffic on their own trader allocation too.
- Batching amortizes: several allocations riding one settle batch share one
  confirmation round-trip and one set of views.
- Operations: validator auto-top-up is off by default,
  and the validator's reserved-traffic floor protects its own automation, not
  this app. Running the venue requires configured top-up plus balance
  monitoring, pausing intake when low.

### 6.2 App rewards

Since CIP-0078 only featured apps earn rewards. The venue holds a
`FeaturedAppRight` (granted jointly by the super validators, on application
to the Global Synchronizer Foundation), with the `dvv` party as provider.

Rewards are traffic-based
([CIP-0104](https://github.com/canton-foundation/cips/blob/6f37c896a5a76ec3bc1aa67bc045623ae5df41e5/cip-0104/cip-0104.md), rolling out on MainNet in increments since April 2026).
Super-validator automation
measures activity directly from sequencer and mediator data, and the app
creates nothing on-ledger to earn. The pipeline runs entirely off the swap
path, in three steps:

1. **Earn** (per transaction, automatic). The traffic cost of every successful
   confirmation request is credited to its **app confirmers**: parties holding
   an active `FeaturedAppRight` at round start that confirm the request's
   views, i.e. sign created contracts or sign/act on exercised ones. Contract
   and choice observers earn nothing. Each envelope's cost splits equally
   among its app confirmers.
2. **Issue** (per round, by the DSO). Super-validator automation agrees on
   each party's minting allowance: its traffic credit priced in CC, scaled by
   the issuance curve's `appRewardPercentage` tranche, diluted pro rata when
   oversubscribed. Exactly one DSO-created `AppRewardCoupon` per party
   carries the allowance (the app itself never creates coupons); allowances
   below `appRewardCouponThreshold` (`AmuletConfig`, default 0.50 USD) are
   burned.
3. **Collect** (within 24h, by the provider's wallet). The provider mints CC
   against the coupon within `appRewardCouponLifetime` (`AmuletConfig`,
   default 24h from creation); coupons from several rounds can batch into one
   mint. Collection is validator wallet automation. Reward
   sharing with instrument registrars happens here:
   the venue accounts for the split itself off Scan's activity records, then
   names beneficiaries and CC amounts out of its allowance (CIP-0073 minting
   delegations). Per-transaction beneficiary attribution is not supported.

Applying the earn rule to the swap's transactions
([the settlement flow](#the-settlement-flow-step-by-step)):

| Transaction | Who pays traffic | Confirms, so earns (if featured) |
| --- | --- | --- |
| Trader allocation | trader | instrument registry admin (signs the holding and allocation); the venue only observes and earns nothing |
| Settle | venue | `dvv` party (signs the `Pool`, confirms `Pool_Swap`); a featured registry splits the envelopes it also confirms |

The settle, being the heaviest of them ([section 6.1](#61-traffic-costs)),
debits the venue the most credit. Important to note, the venue's own traffic purchases also mint `ValidatorRewardCoupon`s to its validator operator, a further rebate on the traffic bill.

Rewards partially offset the traffic bill: the credit is an issuance-scaled
fraction of the settle transaction's own burn, so venue fees are also needed
to carry the business model - e.g. the protocol-fee switch
([extension points](#extension-points)); rewards are a rebate.

A precise calculation of the application rewards and traffic cost, under
CIP-0104 accounting, is deferred to M2, to be done once the implementation and
testing/simulations against the DevNet are available.
