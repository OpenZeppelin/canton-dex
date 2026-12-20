# Privacy-preserving DEX threat model

This document belongs to the [DEX design](dex.md) and uses its terms.

## Security invariants

The reference implementation keeps a numbered invariants document
(`artifacts/03-invariants.md`: `INV-n` for on-ledger and `OFF-n` for
off-ledger properties, each with its enforcement and test); the list below
states the design-level properties it enforces.

- **Authority (INV-1 to INV-6, INV-47 to INV-51)**:
  - The `Pool`, its configuration and state, and every receipt are signed by `dvv` alone and are created or replaced only inside choices `dvv` controls.
  - Every settlement and every early cancel is submitted by the operator alone and carries `dvv`'s authority through the delegation contract `dvv` signed; `dvv` never signs a batch. The operator alone cannot move reserves, mint or burn LP tokens, or replace the pool state: it has no authority without an active delegation. That no participant can submit as `dvv` for venue flows is a hosting requirement, which the ledger cannot check.
  - The current operator is named by the delegation `dvv` signs, changed only by a consuming `dvv` choice; that a single delegation is active is kept by `dvv`'s tooling, not by the ledger. The operator cannot transfer or extend its own role. At the moment of a change the previous operator loses every venue power and the new one gains them, without recreating the `Pool`, so pending allocations stay valid and are kept: the new operator settles the queues in their original order. The pool factory and each pool's configuration and state, which name the operator, are replaced with identical successors in the handover transaction.
  - `dvv`'s registry powers - the pool account, LP minting and burning - are exercised only inside pool choices. Whoever holds `dvv`'s external signing keys is not bound by those choices; the guarantee rests on the confirmation threshold across the consortium's nodes and on the consortium's commitment not to use the keys outside the venue.
  - A trader's funds move only through allocations the trader signed, in full: the trader is the sole party able to lock their holding, the pool never archives or allocates a trader holding, and every trader allocation settles with no next-iteration funding, so nothing of it stays locked afterwards. The settlement deadline blocks the trader from withdrawing before `settlementDeadline` ([time model](dex.md#time-model)); only the venue's cancel ends a lock early.
  - Within one registry, the venue operator can only drive a settlement over the exact committed allocations: the pool derives the liquidity legs from the trader's signed terms and the live reserves, takes a swap's input from the signed terms, and computes the swap output itself from the curve and checks it against the trader's signed `minOut`; any altered term, substituted trader or reused allocation skips the request. The output leg is drawn only from the trader's receipt approval and never below their signed `minOut`.
  - Across registries, partial settlement is prevented by the pool choices settling both registries in one Daml transaction ([trust topology](dex.md#decentralization-and-trust-topology)), under the key-holder assumption above; the settlement factories a batch can reach are fixed in the pool's configuration by `dvv` and never supplied by the operator.
  - Every request and every settlement is bound to an active pool-access grant for the request's trader; archiving a grant blocks new requests and pending settlements alike.
- **AMM Conservation (`x · y = k`, INV-53 to INV-55)**:
  - The pool computes every swap output itself, as the curve's floored output on live reserves: the largest output that satisfies the fee-exclusive bound `(reserveIn + amountInWithFee) · (reserveOut − Δout) ≥ reserveIn · reserveOut`, so the operator can neither hand the fee to a trader nor pay a trader less. The product of the booked reserves is then at least the product before the swap, with the fee as margin. Every rounding direction is specified ([the AMM math](dex.md#the-amm-math)): swap output, withdrawal payouts and share issuance round down, deposit costs round up, so no rounding ever favours the party being paid.
  - `minOut` is the trader's own bound; a swap below it is skipped, never settled, and the venue applies no slippage threshold of its own.
  - The settlement of the swap legs and the update of the pool reserves must happen atomically. 
- **Reserve integrity and share issuance (INV-21, INV-33 to INV-39)**:
  - Reserves change only through settled pool legs, and each reserve equals the one holding the pool state records for it ([reserves and holdings](dex.md#pool-creation-liquidity-and-configuration)). A donation to the pool's account therefore cannot move the share price, and the classic [first-depositor / share-inflation attack](https://www.openzeppelin.com/news/a-novel-defense-against-erc4626-inflation-attacks) of vault designs does not apply.
  - The seed's locked supply bounds the value of one share, so rounding in later mints stays negligible. The seed must lock a positive supply, but no minimum seed is enforced on-ledger: keeping dust pools off the venue is part of `dvv`'s review before acceptance.
  - LP-token supply equals the circulating LP holdings plus the seed's locked supply; proportional issuance never dilutes existing providers, and a withdrawal never pays more than pro rata nor empties a reserve.
  - A provider's signed bounds - maximum deposits, a minimum share count, a ratio band, minimum payouts - are enforced at settlement exactly like `minOut`. The band protects a provider from being settled after a swap that moved the price, whether the move was honest drift or the operator's own trade.
- **Privacy (INV-7, INV-8, INV-61)**:
  - Traders hold no observer status on the pool's state; what the venue guarantees is that no venue contract or choice exposes reserves, or another trader's requests, legs, receipts or holdings, to a trader. The served reserves are verifiable: every quote comes with the current `PoolState` as a disclosed contract, and receipts name the state a request was priced on. What an instrument's registry reveals inside its own settlement, or publishes, is that registry's property, recorded per instrument by the listing policy.
- **Auditability (INV-60)**:
  - Every committed swap is verifiable from `dvv`'s projection: each output against the curve and against the trader's signed `minOut` ([party model](dex.md#party-and-role-model-topology)).
  - Every request left out of a batch leaves a trace on-ledger: a skipped request, in the choice result; a returned request, as an `Allocation_Cancel` carrying its reason code ([execution model](dex.md#execution-model)).
- **Pool identity (INV-19, INV-29)**:
  - Every choice addresses the pool, its configuration and its state by contract id, so the target of a batch is explicit and auditable; one pool per instrument pair, in either order, and one pool per `poolId` are enforced by the backend and `dvv` tooling before a proposal is made or accepted; two pools with one `poolId` would share an LP instrument.
- **LP-token policy (OFF-36)**:
  - LP tokens are ordinary registry holdings; whether they may be transferred outside the venue, or listed as instruments, is an adopter decision stated with the pool's compliance policy ([seizure](dex.md#d2-seizure)).
