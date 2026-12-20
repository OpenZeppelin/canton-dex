# DEX user stories

The [architecture](architecture.md) shows the parts of the venue these stories use and who signs
each step.

## Roles and parties

### Backend Roles

Roles define what a user can do in the app. These backend roles are assigned to user accounts.

- **`TRADER`**: an individual or organization registered with the venue that
  can swap assets and provide liquidity using its own wallet.
- **`OPERATOR`**: an authorized member of the venue's operating organization
  who onboards traders, proposes pools and pauses them.
- **`DVV`**: the venue authority account that reviews and accepts pool proposals.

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
- Traders keep their keys in their wallets. A trader's party is either a new external party
  the venue registers for the wallet's key, or an existing party the trader links from its own
  wallet.

### User, Role, and Party Mapping

| Backend role | Daml party field |
|---|---|
| `TRADER` | `trader` |
| `OPERATOR` | `venueOperator` |
| `DVV` | `dvv` |

Example:

| Username | Backend role | Party hint | Party ID (example) | Daml party field |
|---|---|---|---|---|
| `alice` | `TRADER` | `dex_alice` | `dex_alice::1234...` | `trader` |
| `bob` | `OPERATOR` | `venue_operator` | `venue_operator::5678...` | `venueOperator` |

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
  once approved, register a new external Canton party with their wallet or link a
  party they already have.
  **(Required role: `TRADER`)**

  - **Frontend:** Collects KYC information and shows onboarding status and the
    wallet steps.
  - **Client:** Submits the application, gets wallet approval to register or link
    the party, and fetches onboarding status.
  - **Backend:** Records the application for the operator's review; after approval
    registers or links the party.
  - **DAML:** -

- **Onboard users.** Can approve or reject onboarding requests and select
  the pools each approved user can access.
  **(Required role: `OPERATOR`)**

  - **Frontend:** Shows requests, approval controls, party registration,
    and pool access status.
  - **Client:** Fetches onboarding requests and submits review decisions.
  - **Backend:** Records the decision and the selected pools, and grants pool access once
    the user's party is verified.
  - **DAML:** Records the pool access grants authorized by the venue operator;
    a grant is the on-ledger evidence that the trader passed KYC.

### Pool Creation

- **Request pool creation.** Can submit a pool proposal with a token pair and fee for `dvv`
  acceptance, together with the seed: the operator locks both seed amounts from its own
  holdings, at the price it chooses. The seed buys no LP tokens: its share of the pool stays
  locked for the pool's lifetime and can never be withdrawn. Can track the proposal's status,
  withdraw a pending proposal, and take back the seed of a proposal that did not become a pool
  once its deadline has passed.
  **(Required role: `OPERATOR`)**

  - **Frontend:** Collects pool settings and the seed amounts, and shows pending, created,
    rejected, withdrawn or lapsed proposals.
  - **Client:** Sends pool proposals to the backend and fetches proposal status.
  - **Backend:** Checks the settings and the seed amounts, locks the seed and then submits the
    proposal naming it, as the operator, and tracks their ledger status.
  - **DAML:** Checks the settings and the locked seed and records the operator's proposal; `dvv` can reject it
    or the operator can withdraw it; either way the seed returns at its deadline.

- **Track pool creation.** Can follow `dvv`'s decision and see when an accepted
  proposal becomes a pool.
  **(Required role: `OPERATOR`)**

  - **Frontend:** Shows proposals awaiting `dvv` approval and their outcomes.
  - **Client:** Fetches proposal status and created pool details.
  - **Backend:** Detects `dvv` decisions on the ledger and records confirmed
    pools.
  - **DAML:** Consumes the proposal, settles the seed and creates all needed
    contracts, already funded, atomically.

- **Review pool proposals.** Can inspect the proposer, token pair, fixed settings and the
  locked seed (amounts and the price they imply), then accept the proposal.
  **(Required role: `DVV`)**

  - **Frontend:** Shows the proposals open for review with their configuration details and an accept control for each one.
  - **Client:** Lists proposals and submits the acceptance through the governance API.
  - **Backend:** Lists the proposals, submits the DVV's acceptance and tracks the result; it also
    recognizes a rejection made on the ledger.
  - **DAML:** Acceptance settles the seed and creates the pool contracts, already funded,
    atomically; rejection archives the proposal, and the seed returns at its deadline.

### Pool Discovery

- **View pools.** Can view available pools. Users see their access status, operators and `DVV`
  see all pool pairs and their status.
  **(Required role: `TRADER`, `OPERATOR` or `DVV`)**

  - **Frontend:** Shows confirmed pool access to traders and details for all
    pools to operators and `DVV`.
  - **Client:** Lists pools and fetches pool details and the user's access status.
  - **Backend:** Returns the pools and the user's access from the ledger, with
    each pool's pause status.
  - **DAML:** -

### Swaps

- **Request a swap.** Can choose a pool for the desired pair, enter an amount,
  and review a quote. Can approve the input amount, minimum output
  and settlement deadline, then approve the request in their wallet.
  **(Required role: `TRADER`)**

  - **Frontend:** Collects the pool and amount, shows the quote, and requests
    approval of the input, minimum output and deadline before the wallet step.
  - **Client:** Computes the quote from the pool's current figures, requests swap
    preparation, and gets the wallet's approval.
  - **Backend:** Serves the pool's current figures, prepares the request,
    and stores requests in the internal database for later settlement.
  - **DAML:** Creates allocations at token registries to lock input tokens and
    authorize receipt of output tokens.

- **Recover an expired swap.** Can recover funds from an unsettled swap
  after the settlement deadline. **(Required role: `TRADER`)**

  - **Frontend:** Shows unsettled allocations, recovery status, and recovery
    controls after the deadline.
  - **Client:** Requests recovery preparation and sends the wallet signature
    to the backend.
  - **Backend:** Checks ownership, deadlines, and ledger status; prepares the recovery
    and records it after confirmed ledger results. No pool access is required.
  - **DAML:** No venue choice is involved: after the deadline the trader withdraws each
    unsettled allocation directly at its token registry, without any grant.

### Settlement

Swaps, deposits and withdrawals settle automatically, in batches, with no user action. Each
batch takes its pool's swap, deposit or withdrawal queue in arrival order; nobody hand-picks,
skips or reorders requests.

- **Backend:** Settles continuously: takes each pool's queues in arrival order, checks a batch
  against the current pool state before submitting it, and keeps one settlement per pool in
  flight.
- **DAML:** The operator settles swaps and liquidity with active permission from `dvv`.
  Each request names the trader's pool access grant, which settlement
  re-checks on ledger. Each batch contains only swaps, deposits or withdrawals. The pool
  computes each swap's output from the price curve and checks it against the trader's
  minimum.
  The pool atomically updates reserves and LP supply while enforcing signed limits and
  deadlines; a request that fails any of its own checks is skipped and reported in the
  result, and the others settle; only pool-level checks or unexpected errors fail a batch.
  Settlement is submitted by the operator alone and carries `dvv`'s authority through the
  delegation.

- **Receive funds back when a request cannot settle.** Can see funds returned automatically
  when a swap, deposit or withdrawal cannot settle: it keeps missing its signed limits, its
  terms or the trader's pool access no longer hold, or its deadline has passed. No new wallet
  signature is needed, including after access is revoked.
  **(Required role: `TRADER`)**

  - **Frontend:** Shows that the funds are being returned, then that they were returned,
    with the reason.
  - **Client:** Fetches the request's status and the reason (limit, access, terms or deadline).
  - **Backend:** Returns the funds of a request that can no longer settle and confirms
    completion from ledger evidence.
  - **DAML:** The operator uses `dvv`'s permission to cancel the request's remaining
    allocations atomically, recording the reason, returning reserved funds
    and releasing receipt permissions without changing reserves or LP supply. A swap's input
    and receipt are always cancelled together, and only allocations that the pool's own token
    registries issued for the request can be cancelled this way.

### Provide Liquidity

- **Request to provide liquidity.** Can choose a pool, enter both token amounts,
  and review a quote with proportional deposit amounts, expected LP tokens and
  minimum LP output. Can approve the deposit amounts, the minimum LP tokens and the
  settlement deadline, then approve the request in their wallet.
  **(Required role: `TRADER`)**

  - **Frontend:** Collects the pool, amount limits and slippage tolerance, shows
    quoted deposit amounts and expected and minimum LP tokens, and requests approval before the wallet step.
  - **Client:** Requests quotes and preparation, and gets the wallet's approval for the request.
  - **Backend:** Quotes deposits within available balances and amount limits at the
    current reserve ratio (a pool is never empty: it is born funded); prepares the request
    and stores deposit requests in the internal database for later settlement.
  - **DAML:** Creates two allocations at the token registries to lock the base
    and quote deposits, plus an unfunded LP receipt allocation. Deposit settlement
    recalculates against current state, checks signed limits and the trader's active
    pool access, and settles the deposits
    and LP mint through CIP-0112 atomically. There is no special first deposit: the pool
    is funded by its seed, so every deposit is proportional to the current reserves.

- **Watch the position.** Can view the LP-token balance, pool share, and current
  redemption value for each pool. **(Required role: `TRADER`)**

  - **Frontend:** Shows LP-token balances, ownership shares, and redemption
    values per pool.
  - **Client:** Fetches pool positions and redemption values.
  - **Backend:** Calculates each position's share and redemption value from LP
    balances, pool reserves, and LP-token supply.
  - **DAML:** -

- **Request to withdraw liquidity.** Can choose a pool position, enter the LP-token
  amount to redeem, and review expected amounts of both assets. Can approve the
  amounts and settlement deadline, then approve the request in their wallet.
  **(Required role: `TRADER`)**

  - **Frontend:** Collects the position and LP-token amount, shows payout
    estimates, and requests approval before the wallet step.
  - **Client:** Requests redemption estimates and preparation, and gets the wallet's
    approval for the request.
  - **Backend:** Estimates payouts, prepares the request,
    and stores withdrawal requests in the internal database for later settlement.
  - **DAML:** A withdrawal request locks LP tokens and authorizes receipt of both
    assets. Settlement burns the LP and pays both assets atomically; both
    requesting and settling a withdrawal require current pool access.

### Activity and History

- **Check activity and history.** Can view their swaps, past and current, and follow
  each deposit and withdrawal they requested.
  **(Required role: `TRADER`)**

  - **Frontend:** Shows past and pending operations with status, expected
    amounts, and actual amounts after settlement.
  - **Client:** Fetches the swap history and the status of each liquidity request.
  - **Backend:** Returns the user's swaps and the status of a liquidity request the user
    asks about, refreshed from the ledger.
  - **DAML:** -

### Venue Monitoring and Management

- **Venue activity.** Can view each pool's swap, deposit and withdrawal requests and
  their status.
  **(Required role: `OPERATOR`)**

  - **Frontend:** Shows the requests of each kind with their status and details.
  - **Client:** Fetches the request lists.
  - **Backend:** Returns the venue's requests page by page.
  - **DAML:** -

- **Pause and resume a pool.** Can pause or resume a pool.
  **(Required role: `OPERATOR`)**

  - **Frontend:** Offers Pause/Resume a pool. Traders cannot send new requests to a paused pool.
  - **Client:** Changes the pause through the admin API.
  - **Backend:** Refuses new quotes and first preparations. Keeps recording the requests that reach the ledger, but settles none of them and starts no fund return until the pool resumes. Pause lives only in the backend.
  - **DAML:** - (no on-ledger pause flag)

### Authority Management

- **Replace the venue operator.** One operator serves all pools at a time. `dvv` decides
  the replacement and performs it on the ledger; every on-chain operator check follows the current
  operator. **(Required parties: `dvv` and the new `venueOperator`)**

  - **Frontend:** -
  - **Client:** -
  - **Backend:** -
  - **DAML:** In one transaction, `dvv` revokes the delegation contract that names the operator,
    issues one to the successor and replaces the pool factory and each pool's configuration and
    state with identical successors observed by the new operator; `Pool` is not recreated, so
    pending allocations stay valid. Active grants keep their contract IDs across the handover.
    A pool missed by the handover can be brought under the new operator afterwards. `dvv` can
    also remove an operator without naming a successor; settlement then stops until a new
    delegation is issued.
