# Architecture and integration patterns

This document describes what the venue is made of, who acts in it and with
which key, and where an adopter's custody, compliance and risk management
systems connect to it. The [DEX design](dex.md) explains why the venue is
shaped this way; the [threat model](threat-model.md) covers what can go wrong.

A typical adopter is a financial institution, such as a bank or a broker,
that already knows its customers. It runs the venue, or has an operator run
it, and gives those customers on-chain trading without verifying them again
(section 6).

## 1. Components

![Component map: the trader side on the left, the venue in violet, adopter systems in orange on the right, Canton below](images/architecture-component-map.svg)

- **Venue.** What this repository delivers: the UI, the backend with its
  PostgreSQL database, the operator's participant node and the Daml package
  `canton-dex-ri`. The backend is the only submitter of venue flows: it
  grants pool access, settles batches and returns funds through the
  operator's delegation, and it submits the requests that traders on the
  venue's node have signed.
- **Venue authority.** `dvv` signs every pool, every grant and every
  receipt. Its keys are held by the venue's consortium, separately from the
  operator, and the consortium approves its transactions.
- **Trader side.** The trader's wallet or custodian and, for a party not
  hosted by the venue, the participant node that hosts it: the trader's own,
  or its wallet provider's. A wallet provider connects through the CIP-0103
  dApp API (section 5).
- **Canton Network.** CIP-0112 token registries hold every holding and
  allocation; the Global Synchronizer orders and confirms transactions.
- **Adopter systems.** Identity verification, screening, risk limits,
  monitoring and reporting connect to the backend and to its records
  (sections 5 to 7).

## 2. Actors

| Actor | Account role | Party | Can | Cannot |
|---|---|---|---|---|
| Trader or liquidity provider | `TRADER` | its own | apply for access; request swaps, deposits and withdrawals; withdraw locked funds after the deadline | settle; see another trader's requests |
| Venue operator | `OPERATOR` | `vo` | review applications; grant and revoke pool access; propose pools with a seed; settle; return a request's funds; pause a pool | move funds outside a trader's signed terms; create a pool; change a pool's fee |
| Venue authority | `DVV` | `dvv` | accept or reject pool proposals; change a pool's fee and factories; issue and revoke the operator's delegation | settle or return a request without the operator |
| Token registry | - | each instrument's admin | operate its own instrument | change venue contracts |

Each account signs in through the venue's identity provider and has one
role. The operator's service identity acts as `vo` and reads as `dvv`; the
backend refuses to submit a venue flow if that identity can also act as
`dvv`. A `dvv` service identity, when configured, is a separate client.

## 3. Who signs what

| Path | Key | Prepares, signs, submits | Used for |
|---|---|---|---|
| Trader with a key-only wallet (MetaMask Snap) | in the wallet; the party is hosted on the venue's node | the backend prepares; the client decodes the transaction, checks its terms and recomputes its hash; the wallet signs within 45 s; the backend submits | requests; withdrawing an expired swap |
| Trader with its own node (CIP-0103) | in the wallet or the custodian's signer | the wallet prepares, signs and submits on the trader's node | the same |
| Operator | the operator node's service identity | the backend, through `VenueDelegation`, reading as `dvv` | pool access, settlement, early returns, pool proposals and seeds |
| `dvv` | the consortium's keys | the consortium; in the reference deployment, a `dvv` service identity for acceptance | pool acceptance and rejection, configuration, the operator's delegation |

![How a trader's request is signed on each path](images/architecture-signing.svg)

| Time | Value |
|---|---|
| Signing window for a key-only wallet | 45 s from preparation |
| Swap settlement deadline | chosen by the trader, from 105 s up to the registries' allocation lifetime less 60 s |
| Deposit and withdrawal settlement deadline | 10 minutes after the quote |
| Review window of a pool proposal | 24 hours less 105 s from the operator's review; shorter if the registries' allocation lifetime is shorter |
| Batch size | at most 20 requests of one kind for one pool |

## 4. Flows

| Flow | What happens | Details |
|---|---|---|
| Onboarding | The trader applies; the operator approves pools or rejects; the trader registers or links a party; the backend grants access per approved pool | [onboarding](contracts/flows/onboarding.md) |
| Pool listing | The operator proposes a pool and locks its seed; `dvv` accepts within the review window, which creates the funded pool | [pool creation](contracts/flows/pool-creation.md) |
| Swap, deposit, withdrawal | The trader signs a request on its grant, which locks its funds; the backend settles requests in batches, in arrival order, after a dry run on the current pool state; a request that cannot settle is retried or its funds are returned with a reason code | [swap](contracts/flows/pool-swap.md), [deposit](contracts/flows/pool-provide-liquidity.md), [withdrawal](contracts/flows/pool-withdraw-liquidity.md) |

The [life of a request](contracts/images/request-lifecycle.svg) shows the
three steps every request takes: quote, request and settlement.

## 5. Custody

*Who holds the keys and the assets at each moment, and what happens to them
if the venue fails?*

The venue never takes custody of a trader's funds. A request locks them in
CIP-0112 allocations the trader still owns; `dvv` is only their settlement
executor, and reaches them only through the pool's choices, under the terms
the trader signed. Pool reserves are holdings `dvv` owns, moved only by
settlement.

| Pattern | Where it connects | What the venue provides |
|---|---|---|
| **Self-custody.** The key stays in the trader's wallet and the venue hosts the party | Party registration at onboarding; signing a prepared request | The client decodes each prepared transaction and checks it against the terms the trader reviewed before the wallet signs |
| **Wallet provider.** A provider's CIP-0103 wallet holds the key, and the provider's node hosts the party | The CIP-0103 dApp API the venue UI connects to: it lists the trader's accounts, reads the grant and holdings on the provider's node and asks the wallet to approve each request | The UI builds the request from what it read on that node; the wallet prepares, signs and submits it. The venue needs no access to the provider's node and never sees the key. The reference client connects through `@canton-network/dapp-sdk`, to a browser-extension wallet or a Wallet Gateway |
| **Institutional custodian or own validator.** The party lives on the institution's node and the custodian's MPC or HSM signs | Linking an existing party at onboarding: the backend checks its hosting and the packages its hosts vet, and the trader proves control with a transaction from its wallet | A request is an ordinary command on the trader's own node; withdrawing after the deadline needs no venue infrastructure |
| **Policy-based approval.** A custodian's policy engine approves each request | Between the prepared request and the signature | Every request fixes the amount given, the minimum received and the deadline, so an approval is bounded; the checks of a prepared request (`app/shared/src/prepared-request.ts`) can be reused by a policy engine |
| **Venue keys.** `dvv` held by a consortium, separate from the operator | Who holds `dvv`'s keys | The operator's identity cannot act as `dvv`; the operator reaches `dvv`'s authority only through the delegation |
| **Independent reserve check.** Each reserve is one `dvv` holding | An auditor reading the pool's state and receipts | The pool checks, at the start and end of every batch, that each reserve equals the holding it records |

Two properties matter to a custody review:

- **Bounded custody.** No operator failure, pause or delegation change keeps
  a trader's funds past `settlementDeadline`: after it the trader withdraws
  them at the registries. A trader whose party the venue hosts submits that
  withdrawal through the venue's node.
- **Liquidity needs an operator to leave, not to be safe.** A withdrawal is
  settled by the operator; the contracts let `dvv` move the venue to another
  operator, and the reserves move only inside pool choices meanwhile.

A registry's own freeze or seizure power is outside the venue: a frozen
reserve holding stops every settlement of its pool until the registry lifts
the freeze. The listing policy records each instrument's powers.

## 6. Compliance

*Where do checks enter the flow, what record remains, and who sees what?*

![Compliance: the checks a request passes and the record each leaves](images/architecture-compliance-gates.svg)

| Pattern | Where it connects | What the venue provides |
|---|---|---|
| **An institution's verified customers** | The operator's review of an application: the institution's KYC records stand behind the approval instead of new documents | The same per-pool grant; identity data stays with the institution, which keeps the customer relationship |
| **KYC/KYB to a pool-access credential** | The operator's review of an application (legal name, country, documents) | Approval issues a `PoolAccess` grant per pool, signed by `dvv`; every request and every settlement checks it. The reference deployment reviews by hand, on simulated documents |
| **Eligibility over time** | Revoking a grant after a re-verification or a sanctions hit | `VenueDelegation_RevokePoolAccess`; a revoked grant blocks new requests, and pending ones are returned with the reason `access` |
| **Screening before settlement** | The dry run that precedes every settlement attempt | A request that fails is returned with the reason `screening`; the contracts accept that code. A screening service that is unavailable should hold requests back, and the trader withdraws at the deadline |
| **Listing with two roles** | Pool proposals by the operator, acceptance by `dvv` | Only `dvv` creates a pool; the operator funds the seed; `dvv` reviews the proposal within the review window |
| **Record keeping** | `dvv`'s transaction stream and the venue database | On ledger: grants, settled batches, receipts naming the state each batch consumed, and returns with reason codes. Off ledger: applications, review decisions, settlement attempts and the cause behind each return |

**Data placement.** Identity data and documents stay off ledger, in the
adopter's KYC system and the venue database. The ledger carries party
identifiers, grants, requests and reason codes, and no identity contract.
Each stakeholder sees only its own contracts
([privacy model](dex.md#privacy-and-visibility-model)).

## 7. Risk management

*Which limits can I apply, how do I stop the venue, how is the operator paid,
and how do I learn that something is wrong?*

![Risk: the venue's operating states and who moves between them](images/architecture-operating-states.svg)

| Control | Who | Scope | Effect |
|---|---|---|---|
| Signed bounds: minimum received, ratio band, minimum payouts, deadline | Trader | One request | No settlement outside them, checked on ledger |
| Pause a pool | Operator | One pool | No quote, no new request, no settlement and no fund return until it resumes |
| Revoke a grant | Operator | One trader, one pool | New requests blocked; pending ones returned with `access` |
| Return a request | Operator | One request | Funds returned with a reason code |
| Change the fee or the factories | `dvv` | One pool | Applies from the next batch, pending requests included |
| Revoke the delegation | `dvv` | Whole venue | Nothing settles until a new delegation exists |

**Pre-trade limits.** An adopter's risk engine connects at the same point as
screening: the dry run before each settlement attempt. Size per party or per
pool, price impact computed from the reserves the backend already reads, and
exposure across pools are typical limits; a request that breaches one is
returned with the reason `limit`.

**Operator economics.** A venue runs only while its operator is paid, and how
it is paid shapes how it orders and settles. Today the swap fee stays in the
pool for the liquidity providers, and the operator earns nothing on ledger;
the venue's app rewards go to `dvv` as the featured-app provider
([network economics](dex.md#62-app-rewards)). Two models fit the design:

- **An operator fee.** A share of each settled swap goes to the operator, for
  example out of the pool fee. It pays for prompt, complete settlement in
  arrival order and leaves the operator no reason to touch a trader's price.
  It needs a contract change: the settle choices would pay an operator leg.
- **Trading down to the agreed minimum.** The trader's signed `minOut` is the
  price it agreed to. The operator settles every swap at or above it and
  trades for itself in the same batches, keeping the difference between what
  the curve would have paid and `minOut`: the pool prices each swap on the
  reserves the earlier ones leave, so an operator swap placed ahead of a
  trader's moves that trader's output toward `minOut`. The contracts allow
  this as long as the operator trades through a party of its own, because
  they refuse the operator's venue party as a trader. The backend would
  depart from strict arrival order for its own requests. The trader never
  receives less than `minOut`, but the quoted output becomes an upper bound,
  and traders must be told: it is the ordering the
  [threat model](dex.md#53-threat-model) lists as private MEV, so fairness
  then rests on the disclosed terms rather than on arrival order.

**Monitoring.** The signals and where each is read:

| Signal | Source | Why it matters |
|---|---|---|
| Queue depth and the age of the oldest pending request, per pool | Venue database | Settlement has stalled; traders will withdraw at their deadlines |
| A settlement attempt open for more than about two minutes | Venue database | A failing batch holds back its pool's queue |
| Returns by reason code | Venue database, ledger | Price movement (`limit`), revoked access, misconfiguration (`terms`) |
| A fund return that failed five times | Venue database | The funds now wait for the trader's own withdrawal |
| Paused pools | Venue database | A pause left on |
| A delegation or configuration replaced outside a planned change | Ledger | Unexpected change of authority or fee |
| Pool price against an external reference | Off ledger | Manipulation or stale liquidity; the pool uses no oracle, a monitor can |
| The venue validator's traffic balance | Participant node | Submissions are rejected when traffic runs out |

A monitoring stack such as [OpenZeppelin Monitor](https://docs.openzeppelin.com/monitor)
or a SIEM consumes these signals.

**Incident response.**

| Incident | First action | Then |
|---|---|---|
| Suspicious activity in one pool | Pause the pool | Investigate and resume; held requests settle, or their traders withdraw at the deadline |
| A trader becomes ineligible | Revoke the trader's grants | Pending requests are returned with `access` |
| Operator compromised or unresponsive | `dvv` revokes the delegation | Traders withdraw at the deadline; the contracts let `dvv` move the venue to another operator |
| A registry freezes reserves or misbehaves | Pause the pools that list the instrument | Apply the listing policy |

## 8. From the reference deployment to production

The LocalNet stack runs the whole venue locally. A production
venue keeps the same code and changes how it is deployed:

| Concern | Reference deployment | Production target |
|---|---|---|
| `dvv` transactions | accepted through a `dvv` service identity; the other `dvv` choices exercised directly | approved and signed by the consortium |
| Onboarding | manual review of simulated documents | the adopter's KYC/KYB provider, or an institution's existing customer records, behind the review |
| Instruments | demo tokens issued by `dvv` in OpenZeppelin's CIP-0112 registry, with a faucet | instruments of external registries admitted by the listing policy |
| Auditor | none | one reading the receipts and batch results, if the adopter appoints one |
| Screening, risk limits, monitoring | none | the adopter's systems, connected as in sections 6 and 7 |
