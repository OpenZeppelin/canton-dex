# DEX user stories

## Roles and parties

### Backend Roles
Roles define what a user can do in the app. These backend roles are assigned to user accounts.

- **`venue_user`**: an individual or organization registered with the venue that
  can swap assets and provide liquidity using its own wallet.
- **`venue_operator`**: an authorized member of the venue's operating organization
  who can administer pools within assigned permissions.
- **`DVV`**: the venue authority account that accepts or rejects pool proposals
  and proposes or withdraws operator changes.

### Canton Parties

- **`dvv`**: the decentralized Canton party, independent of `venueOperator`, that governs the pools, owns their reserves, and administers their LP tokens.
- **`venueOperator`**: the venue operator that proposes pools, grants trader
  access, settles requests, and returns rejected funds with permission from `dvv`.
  Each pool's `PoolConfig` names its current operator; `dvv` can replace it.
- **`trader`**: the user's party that owns the tokens used to trade and
  authorizes swap requests.

### User, Role, and Party Mapping

| Backend role | Daml party field |
|---|---|
| `venue_user` | `trader` |
| `venue_operator` | `venueOperator` |
| `DVV` | `dvv` |

Example:

| Username | Backend role | Party hint | Party ID (example) | Daml party field |
|---|---|---|---|---|
| `alice` | `venue_user` | `alice` | `alice::1234...` | `trader` |
| `bob` | `venue_operator` | `venue_operator` | `venue_operator::5678...` | `venueOperator` |

## Layers

- **Frontend:** Presents data and collects user input.
- **Client:** Connects the frontend to backend APIs and the user's wallet.
- **Backend:** Checks access, coordinates workflows, and submits ledger
  transactions.
- **DAML:** Contract code that enforces permissions and rules and updates ledger
  state.

## Stories

### Onboarding

- **Request onboarding.** Can submit KYC information after account creation and,
  once approved, register a new external Canton party using their wallet.
  **(Required role: `venue_user`)**

  - **Frontend:** Collects KYC information and shows onboarding status and
    wallet registration controls.
  - **Client:** Submits requests, gets wallet approval to register the party,
    and fetches onboarding status.
  - **Backend:** Records requests from existing accounts and sends them for KYC
    review.
  - **DAML:** -

- **Onboard users.** Can approve or reject KYC requests and select
  the pools each approved user can access.
  **(Required role: `venue_operator`)**

  Any active operator can make the account's global KYC decision. The first
  decision is final, including rejection. Approval grants access only to the
  reviewer's own pools; later pool access approvals do not reopen onboarding.

  - **Frontend:** Shows requests, approval controls, party registration,
    and pool access status.
  - **Client:** Fetches onboarding requests and submits review decisions.
  - **Backend:** Registers parties with wallet approval and checks readiness
    before issuing KYC attestations and pool access.
  - **DAML:** Records KYC attestations and pool access authorized by the
    venue operator.

### Pool Creation

- **Request pool creation.** Can submit a pair, fee, and initial pool settings
  for `dvv` acceptance and track the proposal's status.
  **(Required role: `venue_operator`)**

  - **Frontend:** Collects pool settings and shows pending, created, rejected,
    or withdrawn proposals.
  - **Client:** Sends pool proposals to the backend and fetches proposal status.
  - **Backend:** Checks settings, submits proposals through the authorized participant,
    and tracks their ledger status.
  - **DAML:** Records the operator's proposal with fixed settings and a factory
    reference; allows `dvv` to reject it or the operator to withdraw it.

- **Track pool creation.** Can follow `dvv`'s decision and see when an accepted
  proposal becomes a pool.
  **(Required role: `venue_operator`)**

  - **Frontend:** Shows proposals awaiting `dvv` approval and their outcomes.
  - **Client:** Fetches proposal status and created pool details.
  - **Backend:** Detects `dvv` decisions on the ledger and records confirmed
    pools.
  - **DAML:** Consumes the proposal and creates Pool, PoolConfig, and PoolState
    atomically through the matching factory, with `dvv` as sole signatory.
    PoolConfig names the operator, who observes it. `dvv` can also create directly through its factory.

  Pools start empty. Acceptance also confirms a separate settlement grant for the operator.

- **Review pool proposals.** Can inspect the proposer, token pair, pool type and
  fixed settings, then accept with an initial price or reject.
  **(Required role: `DVV`)**

  - **Frontend:** Shows **New pool proposals**, configuration details and decision controls.
  - **Client:** Lists proposals and submits acceptance or rejection through the governance API.
  - **Backend:** Checks the caller's DVV party, submits the decision with service credentials,
    and reconciles the result and operator settlement grant.
  - **DAML:** Acceptance creates the pool contracts; rejection consumes the proposal.

### Pool Discovery

- Can view available pools. Traders see their confirmed access; operators
  see all pool pairs, fees, reserves, and LP supply.
  **(Required role: `venue_user` or `venue_operator`)**

  - **Frontend:** Shows confirmed pool access to traders and details for all
    pools to operators.
  - **Client:** Lists pools and fetches pool details and the user's access status.
  - **Backend:** Returns the pool catalogue from the database and refreshes
    pool details from the ledger.
  - **DAML:** -

### Swaps

- **Request a swap.** Can choose a pool for the desired pair, enter an amount,
  and review a quote. Can approve the input amount, minimum output (`minOut`),
  and settlement deadline, then sign the request with their wallet and
  send the signature to the backend. **(Required role: `venue_user`)**

  - **Frontend:** Collects the pool and amount, shows the quote, and requests
    input, `minOut`, and deadline approval before wallet signing.
  - **Client:** Requests quotes and swap preparation, then sends the wallet
    signature to the backend.
  - **Backend:** Quotes swaps, prepares allocations, submits signed transactions,
    and stores requests in the internal database for later settlement.
  - **DAML:** Creates allocations at token registries to lock input tokens and
    authorize receipt of output tokens.

- **Back out of a stuck swap.** Can cancel an unsettled swap and unlock funds
  after the settlement deadline. **(Required role: `venue_user`)**

  - **Frontend:** Shows unsettled allocations, cancellation status, and withdrawal
    controls after the deadline.
  - **Client:** Requests withdrawal preparation and sends the wallet signature
    to the backend.
  - **Backend:** Checks ownership, deadlines, and ledger status; prepares withdrawals
    and records withdrawal after confirmed ledger results. Current KYC and pool
    access are required.
  - **DAML:** Allows withdrawal of unsettled allocations after the deadline.

### Settlement

- **Pause and resume a pool.** Can stop new trading without changing its automatic
  settlement settings. **(Required role: `venue_operator`)**

  - **Frontend:** Offers Pause/Resume and shows traders **Active** or **Paused since**
    the pause date and time. History and fund recovery remain available.
  - **Client:** Changes the pause through the admin API and reads it in the pool
    catalogue, detail, monitoring and preview.
  - **Backend:** Persists the pause time and rejects new quotes, request preparation,
    first submissions and settlement dispatch. Already authorized batches may finish;
    confirmation, cancellation and recovery continue. Repeating a pause keeps its date.
  - **DAML:** No change for this offchain pause. Revoking the delegation remains the
    separate onchain emergency brake.

- **Run settlements.** Can settle swaps, proportional deposits and withdrawals in batches; initial
  funding settles individually,
  following arrival order within each pool's swap, deposit or withdrawal queue,
  or manually select one eligible request to settle individually.
  **(Required role: `venue_operator`)**

  - **Frontend:** Each queue's Requests panel offers manual batch execution and its own automatic mode and batch size. Request details also allow running one eligible request as a singleton batch. Shows settlement previews and results.
  - **Client:** Sends settlement requests to the backend and fetches results.
  - **Backend:** Selects an eligible queue in turn, preserves its arrival order for batches,
    and submits one settlement per pool at a time. A blocked family does not
    stop the others. Automatic mode, batch size and policy version are independent per queue.
  - **DAML:** The operator settles swaps and liquidity through `VenueDelegation_Settle` on its active grant,
    which checks access/KYC, then calls `Pool_Settle`
    with the grant's DVV authorization. `SettlementBatch_Swap`, `SettlementBatch_Deposit` and
    `SettlementBatch_Withdrawal` each select one operation family. The pool checks the operator
    in `PoolConfig`, then atomically updates reserves and LP supply while enforcing signed limits
    and deadlines. Direct `Pool_Settle` calls require DVV and the configured operator together;
    they do not run the delegation's access/KYC checks.

- **Review a batch before dispatch.** Can inspect projected reserves, payouts and signed limits,
  identify the first blocking request, and defer it while the remaining requests proceed.
  Can return deferred requests to their queue and retry rejected or cancelled settlement attempts from current state.
  Deferral preserves locked funds and deadlines. **(Required role: `venue_operator`)**

- **Receive funds back after rejection.** Can see funds returned automatically
  when a swap fails its minimum output during dispatch, a swap, deposit or
  withdrawal fails the current KYC or pool access check, or the pool operator
  changes before settlement. No new wallet signature or wait for expiry is needed,
  including after access is revoked.
  **(Required role: `venue_user`)**

  - **Frontend:** Shows **Releasing funds**, then **Cancelled, funds returned**
    after confirmation.
  - **Client:** Fetches the request's cancellation status and reason.
  - **Backend:** Stores the cancellation before releasing the rejected batch,
    returns funds independently of automatic settlement settings, and confirms
    completion from native withdrawals and cancellations covering every allocation.
    An uncertain settlement must reconcile first.
  - **DAML:** `VenueDelegation_CancelRequest` uses `dvv`'s operator delegation to
    cancel the request's remaining allocations atomically, returning reserved funds
    and releasing receipt permissions without changing reserves or LP supply.

  Other failures, including liquidity output and ratio limits, do not trigger
  this early return. Previewing or deferring a request does not release funds.

### Provide Liquidity

- **Request to provide liquidity.** Can choose a pool, enter both token amounts,
  and review a quote with proportional deposit amounts, expected LP tokens and
  minimum LP output. Can approve the base and quote deposit allocations, LP receipt
  allocation and settlement deadline, then send signed allocation transactions to the
  backend to register the deposit request. **(Required role: `venue_user`)**

  - **Frontend:** Collects the pool, amount limits and slippage tolerance, shows
    quoted deposit amounts and expected and minimum LP tokens, and requests approval before wallet signing.
  - **Client:** Requests quotes, obtains wallet signatures for the deposit and
    LP receipt allocations, and sends signed transactions to the backend.
  - **Backend:** Quotes deposits within available balances and amount limits using
    the DVV's initial ratio for an empty pool or the current reserve ratio otherwise;
    prepares allocations, submits signed transactions,
    and stores deposit requests in the internal database for later settlement.
  - **DAML:** Creates two allocations at the token registries to lock the base
    and quote deposits, plus an unfunded LP receipt allocation. `Pool_Settle` with
    `SettlementBatch_Deposit` recalculates against current state, checks signed limits and settles the deposits
    and LP mint through CIP-0112 atomically. Initial mint leaves a permanent
    `0.0000001 LP` minimum in supply without a redeemable holding.

- **Watch the position.** Can view the LP-token balance, pool share, and current
  redemption value for each pool. **(Required role: `venue_user`)**

  - **Frontend:** Shows LP-token balances, ownership shares, and redemption
    values per pool.
  - **Client:** Fetches pool positions and redemption values.
  - **Backend:** Calculates each position's share and redemption value from LP
    balances, pool reserves, and LP-token supply.
  - **DAML:** -

- **Request to withdraw liquidity.** Can choose a pool position, enter the LP-token
  amount to redeem, and review expected amounts of both assets. Can approve the
  allocation and settlement deadline, then send signed allocation transactions
  to the backend to register the withdrawal request. **(Required role: `venue_user`)**

  - **Frontend:** Collects the position and LP-token amount, shows payout
    estimates, and requests allocation and deadline approval before wallet signing.
  - **Client:** Requests redemption estimates, obtains wallet signatures for
    withdrawal allocations, and sends signed allocation transactions to the backend.
  - **Backend:** Estimates payouts, prepares allocations, submits signed transactions,
    and stores withdrawal requests in the internal database for later settlement.
  - **DAML:** `PoolAccess_RequestLiquidityWithdrawal` locks LP and authorizes receipt of both
    assets. Settlement burns the LP and pays both assets atomically; both
    requesting and settling a withdrawal require current KYC and pool access.

- **Recover expired liquidity allocations.** Can sign recovery of the remaining
  allocations after the settlement deadline, including when some were already
  withdrawn directly through CIP-0112. Current KYC and pool access are required.
  The UI distinguishes returned funds from released receipt permissions, and
  confirms recovery only from ledger evidence. **(Required role: `venue_user`)**

### Activity and History

- **Check activity and history.** Can view past and current activity
  across swaps, liquidity deposits, and withdrawals. **(Required role:
  `venue_user`)**

  - **Frontend:** Shows past and pending operations with status, expected
    amounts, and actual amounts after settlement.
  - **Client:** Fetches swap and liquidity activity, history, and operation
    status.
  - **Backend:** Returns the requested user's activity from the internal
    database cache and can refresh ledger results from the participant node.
  - **DAML:** -

### Venue Monitoring and Management

- Can monitor venue activity, manage treasury and traffic funding, and configure
  collection and sharing of the venue's CC app rewards.
  **(Required role: `venue_operator`)**

  - **Frontend:** Shows venue activity, balances, and reward collection status,
    with funding and reward-sharing settings.
  - **Client:** Fetches venue data and submits funding and reward-sharing
    settings with required approvals.
  - **Backend:** Summarizes authorized venue data and manages funding; uses Scan data
    for reward sharing and coordinates provider wallet collection and expiry alerts.
  - **DAML:** Existing Splice contracts handle validator traffic purchases and
    CC app reward collection.

### Authority Management

- **Manage settlement permissions.** Can coordinate granting and revoking the
  operator's settlement permissions with `dvv` approval.
  **(Required role: `venue_operator`)**

  - **Frontend:** Shows settlement permissions and available actions.
  - **Client:** Fetches permissions and submits change requests.
  - **Backend:** Coordinates changes with `dvv` authorization.
  - **DAML:** Requires `dvv` authorization to grant or revoke settlement permissions.

- **Replace a pool's operator.** `dvv` can propose a successor for one pool,
  and the successor can accept. The pool, its reserves and LP supply stay in place.
  **(Required parties: `dvv` and the successor `venueOperator`, with separate accounts)**

  - **Frontend:** DVV alone sees **Active pools**, with **Propose successor** and
    **Withdraw proposal** actions for each pool. The nominated operator opens a notification to
    review its invitation, accept or decline, and track the result. Pending invitations and
    accepted changes awaiting activation or request release remain in Notifications across
    login and history clearing. Operators have no DVV governance panels; **Pool access**
    is a separate operator section. The DVV's table shows each pool's proposal, latest
    result, actor, confirmation time, delegation, pause and pending request release.
    A new proposal preserves the previous result. Filters use the current succession
    state; an open proposal is **Pending**.
    Each pool stays **Paused** until the new operator resumes it.
    Requests of the previous operator show **Cancelled, funds returned**.
  - **Client:** Reads governance status and submits proposals, decisions and access approvals.
    Cancelled requests carry `errorCode` `OPERATOR_CHANGED`.
    Resume returns `OPERATOR_CHANGE_PENDING` until the change is complete.
  - **Backend:** Checks the account's role and bound party. Operators receive only proposals
    and decisions naming them as successor. Pauses the selected pool before proposing
    the change, checks its existing proposals, and consumes its current configuration
    to prevent competing proposals. DVV can withdraw that pool's proposal without restoring
    the old grant or retiring pool factories. The legacy CLI retains its all-pools flow,
    which also retires the previous operator's factories. Different pools can have
    different operators; new operations select each pool's configured signing identity,
    while settlement and cancellation command recovery retains the recorded actor.
    The successor uses an already provisioned party and configured service identity,
    with a bound account for UI acceptance.
    After acceptance, activates the successor for that pool without restarting,
    confirms committed effects and cancels its remaining requests.
    Reads confirmed decisions from ledger history, independently of active proposals,
    delegations and pause state, so the result survives reloads and restarts.
    The pool's current operator explicitly approves each trader's new KYC attestation and access;
    onboardings do not reset. The previous account loses administrative access to that pool,
    and loses its operator workspace if it has no pools left. The server's `operating`
    flag controls workspace availability; local readiness alone grants no pool authority.
  - **DAML:** `VenueDelegation_ProposeSuccessor` consumes the current grant, so the previous
    operator cannot settle or cancel. `VenueDelegationProposal_Accept` replaces the operator
    in `PoolConfig` and creates the successor's grant in one transaction. Access from the
    previous operator stops working after acceptance.
