# DEX user stories

## Roles and parties

### Backend Roles

Roles define what a user can do in the app. These backend roles are assigned to user accounts.

- **`venue_user`**: an individual or organization registered with the venue that
  can swap assets and provide liquidity using its own wallet.
- **`venue_operator`**: an authorized member of the venue's operating organization
  who can administer pools within assigned permissions.
- **`DVV`**: the venue authority account that accepts or rejects pool proposals
  and updates pool fees.

### Canton Parties

- **`dvv`**: the decentralized Canton party, independent of `venueOperator`, that governs the pools, owns their reserves, and administers their LP tokens.
  It is multi-hosted on several participants with a confirmation threshold above one.
- **`venueOperator`**: the venue operator that proposes pools, grants trader
  access, settles requests, and returns rejected funds with permission from `dvv`.
  One operator serves every pool at a time. `dvv` can replace it on the ledger;
  every operator check reads the current operator, and the new operator can revoke
  the existing access grants.
- **`trader`**: the user's party that owns the tokens used to trade and
  authorizes swap requests.

### Hosting

- `dvv` acts only when enough of its hosting participants confirm; no single participant controls it.
- Venue flows (settlements and early cancels) are submitted by the operator's participant as
  `venueOperator` alone; `dvv`'s authority reaches them through the delegation contract it
  signed. No participant hosts `dvv` with submission rights for venue flows: the operator's
  participant hosts `dvv` with confirmation rights at most, and `dvv`'s hosts confirm each
  flow up to the threshold.
- Traders are external parties: their keys stay in their wallets and their requests use
  interactive submission.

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

## App layers

- **Frontend:** Presents data and collects user input.
- **Client:** Connects the frontend to backend APIs and the user's wallet.
- **Backend:** Checks access, coordinates workflows, and submits ledger
  transactions. Main entrypoint for traders and operator related ops.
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

- **Onboard users.** Can approve or reject onboarding requests and select
  the pools each approved user can access.
  **(Required role: `venue_operator`)**

  - **Frontend:** Shows requests, approval controls, party registration,
    and pool access status.
  - **Client:** Fetches onboarding requests and submits review decisions.
  - **Backend:** Checks user's KYC submitted docs and registers user's party with external wallet approval.
  - **DAML:** Records the pool access grants authorized by the venue operator;
    a grant is the on-ledger evidence that the trader passed KYC.

### Pool Creation

- **Request pool creation.** Can submit a pool proposal with a token pair, fee and pool settings
  for `dvv` acceptance, together with the seed: a party of the operator's choosing (the operator
  itself included) locks both seed amounts in allocations naming `dvv` as executor, at the price
  the operator chooses and at or above the venue's minimum seed. The seed buys no LP tokens: its
  share of the pool stays locked for the pool's lifetime and can never be withdrawn. Can track
  the proposal's status.
  **(Required role: `venue_operator`)**

  - **Frontend:** Collects pool settings and the seed amounts, and shows pending, created,
    rejected, withdrawn or lapsed proposals.
  - **Client:** Obtains the seed provider's wallet signatures for the seed allocations and
    sends pool proposals to the backend; fetches proposal status.
  - **Backend:** Checks settings and the minimum seed, submits the seed allocations and then the
    proposal naming them through the authorized participant, and tracks their ledger status.
  - **DAML:** Checks the settings and the locked seed and records the operator's proposal; `dvv` can reject it,
    which returns the seed, or the operator can withdraw it, after which the seed returns at
    its deadline.

- **Track pool creation.** Can follow `dvv`'s decision and see when an accepted
  proposal becomes a pool.
  **(Required role: `venue_operator`)**

  - **Frontend:** Shows proposals awaiting `dvv` approval and their outcomes.
  - **Client:** Fetches proposal status and created pool details.
  - **Backend:** Detects `dvv` decisions on the ledger and records confirmed
    pools.
  - **DAML:** Consumes the proposal, settles the seed and creates all needed
    contracts, already funded, atomically.

- **Review pool proposals.** Can inspect the proposer, token pair, fixed settings and the
  locked seed (amounts and the price they imply), then accept or reject the proposal.
  **(Required role: `DVV`)**

  - **Frontend:** Shows all active proposals with their configuration details and decision controls for each one.
  - **Client:** Lists proposals and submits acceptance or rejection through the governance API.
  - **Backend:** Lists and submits the DVV's decision and tracks the result.
  - **DAML:** Acceptance settles the seed and creates the pool contracts, already funded,
    atomically; rejection archives the proposal and returns the seed.

### Pool Discovery

- **View pools.** Can view available pools. Users see their access status, operators and `DVV`
  see all pool pairs and their status.
  **(Required role: `venue_user`, `venue_operator` or `DVV`)**

  - **Frontend:** Shows confirmed pool access to traders and details for all
    pools to operators and `DVV`.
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

- **Recover an expired swap.** Can recover funds from an unsettled swap
  after the settlement deadline. **(Required role: `venue_user`)**

  - **Frontend:** Shows unsettled allocations, recovery status, and recovery
    controls after the deadline.
  - **Client:** Requests recovery preparation and sends the wallet signature
    to the backend.
  - **Backend:** Checks ownership, deadlines, and ledger status; prepares the recovery
    and records it after confirmed ledger results. No pool access is required.
  - **DAML:** No venue choice is involved: after the deadline the trader withdraws each
    unsettled allocation directly at its token registry through CIP-0112
    `Allocation_Withdraw`, without any grant.

### Settlement

- **Run settlements.** Can settle swaps, proportional deposits and withdrawals in batches,
  manually or automatically. Each batch takes its pool's swap, deposit or withdrawal queue
  in arrival order; the operator cannot hand-pick, skip or reorder requests.
  **(Required role: `venue_operator`)**

  - **Frontend:** Each queue's Requests panel offers manual batch execution and its own automatic mode and batch size. Shows settlement previews and results.
  - **Client:** Sends settlement requests to the backend and fetches results.
  - **Backend:** Selects an eligible queue in turn, preserves its arrival order for batches,
    computes each swap's output and attaches it to the batch, and submits one settlement per
    pool at a time. A blocked family does not
    stop the others. Automatic mode, batch size and policy version are independent per queue.
  - **DAML:** The operator settles swaps and liquidity with active permission from `dvv`.
    Each request names the trader's pool access grant, which settlement
    re-checks on ledger. Each batch contains only swaps, deposits or withdrawals. The operator
    supplies each swap's output and the pool verifies it against the trader's minimum and the
    price curve.
    The pool atomically updates reserves and LP supply while enforcing signed limits and
    deadlines; a request that fails any of its own checks (signed limits, the curve bound on
    an attached swap output, deadline, grant, terms) is skipped, reported in the result and
    requeued or cancelled by the backend, and the others settle; only pool-level checks or
    unexpected errors fail a batch. Settlement is submitted by the operator alone and carries
    `dvv`'s authority through the delegation.

- **Review a batch before dispatch.** Can inspect projected reserves, payouts and signed limits.
  Can defer a request only when it fails a transient check against current state, such as
  `minOut`; the remaining requests proceed in arrival order. No other request can be deferred.
  Can return deferred requests to their queue and retry rejected or cancelled settlement attempts from current state.
  Deferral preserves locked funds and deadlines. **(Required role: `venue_operator`)**

- **Receive funds back after rejection.** Can see funds returned automatically
  when a swap, deposit or withdrawal has exhausted its retries after repeatedly
  missing its signed limits or fails the current pool access check. No new wallet signature or wait for expiry is
  needed, including after access is revoked.
  **(Required role: `venue_user`)**

  - **Frontend:** Shows **Releasing funds**, then **Cancelled, funds returned**
    after confirmation.
  - **Client:** Fetches the request's cancellation status and reason code (`screening`,
    `limit`, `access`, `terms`, `deadline` or `retired`).
  - **Backend:** Stores the cancellation before releasing the rejected batch,
    returns funds independently of automatic settlement settings, and confirms
    completion from ledger evidence that every allocation was recovered or cancelled.
    An uncertain settlement must reconcile first.
  - **DAML:** The operator uses `dvv`'s permission to cancel the request's remaining
    allocations atomically, recording the reason, returning reserved funds
    and releasing receipt permissions without changing reserves or LP supply. A swap's input
    and receipt are always cancelled together, and only allocations that the pool's own token
    registries issued for the request can be cancelled this way.

  A single skip for a transient cause (a signed limit, the curve bound), for swaps and
  liquidity alike, does not trigger this early return: the contract skips the request and
  the backend requeues it. A skip for a non-transient cause (grant mismatch, altered terms,
  expiry) does. Previewing or deferring a request does not release funds.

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
  - **Backend:** Quotes deposits within available balances and amount limits at the
    current reserve ratio (a pool is never empty: it is born funded); prepares allocations, submits signed transactions,
    and stores deposit requests in the internal database for later settlement.
  - **DAML:** Creates two allocations at the token registries to lock the base
    and quote deposits, plus an unfunded LP receipt allocation. Deposit settlement
    recalculates against current state, checks signed limits and the trader's active
    pool access, and settles the deposits
    and LP mint through CIP-0112 atomically. There is no special first deposit: the pool
    is funded by its seed, so every deposit is proportional to the current reserves.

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
  - **DAML:** A withdrawal request locks LP tokens and authorizes receipt of both
    assets. Settlement burns the LP and pays both assets atomically; both
    requesting and settling a withdrawal require current pool access.

- **Recover expired liquidity allocations.** Can sign recovery of the remaining
  allocations after the settlement deadline, including when some were already
  recovered directly through CIP-0112. No pool access is required: recovery is
  the trader's CIP-0112 right, exercised directly at each token registry.
  The UI distinguishes returned funds from released receipt permissions, and
  confirms recovery only from ledger evidence. **(Required role: `venue_user`)**

### Activity and History

- **Check activity and history.** Can view past and current activity
  across swaps, liquidity deposits, and withdrawals.
  **(Required role: `venue_user`)**

  - **Frontend:** Shows past and pending operations with status, expected
    amounts, and actual amounts after settlement.
  - **Client:** Fetches swap and liquidity activity, history, and operation
    status.
  - **Backend:** Returns the requested user's activity from the internal
    database cache and can refresh ledger results from the participant node.
  - **DAML:** -

### Venue Monitoring and Management

- **Venue activity.** Can monitor venue activity and activity history.
  **(Required role: `venue_operator`)**

  - **Frontend:** Shows all venue activity related metrics.
  - **Client:** Fetches venue data and historical events.
  - **Backend:** Summarizes venue activity and historical data.
  - **DAML:** -

- **Pause and resume a pool.** Can pause or resume a pool.
  **(Required role: `venue_operator`)**

  - **Frontend:** Offers Pause/Resume a pool. Traders cannot send new requests to a paused pool.
  - **Client:** Changes the pause through the admin API.
  - **Backend:** Refuses new quotes and first preparations. Keeps recording the requests that reach the ledger, but settles none of them and starts no fund return until the pool resumes. Pause lives only in the backend.
  - **DAML:** - (no on-ledger pause flag)

### Authority Management

- **Replace the venue operator.** One operator serves all pools at a time. `dvv` decides
  the replacement and performs it on the ledger; every on-chain operator check follows the current
  operator. **(Required parties: `dvv` and the new `venueOperator`)**

  - **Frontend:** Shows the venue's current operator and the status of a replacement.
  - **Client:** Reads governance status.
  - **Backend:** Pauses intake and keeps every pending request; once the handover is on the
    ledger it re-keys to the new operator, passes on the existing grant IDs and disclosures and resumes the
    queues in their original order.
  - **DAML:** In one transaction, `dvv` revokes the delegation contract that names the operator,
    issues one to the successor and replaces the pool factory and each pool's configuration and
    state with identical successors observed by the new operator; `Pool` is not recreated, so
    pending allocations stay valid. Active grants keep their contract IDs across the handover.
    A pool missed by the handover can be brought under the new operator afterwards. `dvv` can
    also remove an operator without naming a successor; settlement then stops until a new
    delegation is issued.
