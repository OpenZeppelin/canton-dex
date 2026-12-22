# Test-token faucet

The faucet is a development tool, not part of the venue: it hands out synthetic CIP-0112 tokens on
LocalNet so that traders have something to trade and to provide as liquidity. It lives in its own
Daml package, `canton-dex-test-faucet`, mints at whichever registry its issuer administers, and
never touches a pool. The package sits under `app/contracts/demo/`, and its DAR is built into
`app/build/demo-dars/`, apart from the DARs a deployment uploads from `app/build/dars/`.

Three templates split the authority three ways: the registry admin (the **issuer**) approves what
may be handed out, the **operator** issues one grant per request, and only the **recipient** can
turn a grant into holdings.

## `template TestTokenFaucet`

The issuer's standing approval: which instruments the operator may hand out, at which precision,
with which default and maximum per grant. The issuer and the operator must be different parties,
otherwise the approval would approve nothing.

- **Signatory:** `issuer`.
- **Observer:** `operator`.

| Choice | Controller | Action |
| --- | --- | --- |
| **`TestTokenFaucet_IssueGrant`** (nonconsuming) | `operator` | Creates a `TestTokenGrant` for a recipient with the requested amounts, or every instrument's default when the request names none. Every amount must be of an approved instrument, positive, at most the instrument's maximum and at its precision; no instrument may repeat; the grant id must not be empty. |

## `template TestTokenGrant`

A one-use grant. The issuer's signature on it is what lets the claim exercise the registry's mint
offer; the recipient's control is what lets the claim accept that offer. Neither party can mint
without the other.

- **Signatory:** `issuer`.
- **Observers:** `recipient`, `operator`.

| Choice | Controller | Action |
| --- | --- | --- |
| **`TestTokenGrant_Claim`** | `recipient` | Checks that the registry is the issuer's, then for each granted amount offers a mint from the registry and accepts it into the recipient's default account, expecting exactly one holding each. Creates a `TestTokenReceipt`. |
| **`TestTokenGrant_Withdraw`** | `operator` | Retires an unclaimed grant, for example when the recipient asked for other amounts. |

The claim reads the ledger time, so a prepared claim must be sequenced within the synchronizer's
ledger-time tolerance; the backend gives wallets a 45-second signing window. The backend always
names the amounts and replaces an unclaimed grant with each new request.

## `template TestTokenReceipt`

The record of a claim: the grant id, the recipient, the amounts and the holdings they produced.
The operator reconciles from receipts alone, which is why the backend keeps no claim store.

- **Signatory:** `issuer`.
- **Observers:** `recipient`, `operator`.

## Invariants

| Id | Statement | Test |
| --- | --- | --- |
| F-1 | Only the issuer configures a faucet; it names a different operator and well-formed instruments (precision 0 to 10, positive default at most the maximum, both at the precision, no duplicate). The operator issues grants only through a faucet. | `test_faucet_requires_valid_configuration` |
| F-2 | Only the operator issues grants, and only within the issuer's approval: approved instruments, positive amounts at most the maximum, at the precision, no duplicates, a grant id. One bad amount rejects the whole request. | `test_issue_rejects_invalid_requests`, `test_operator_issues_defaults_and_requested_amounts` |
| F-3 | Only the named recipient claims; the operator, the issuer and strangers cannot, and reading as the recipient confers nothing. | `test_recipient_claims_exact_grant_once` |
| F-4 | A claim mints exactly the granted amounts, once, as unlocked holdings of the issuer's instruments in the recipient's default account; the grant is consumed and cannot be replayed; nothing pending remains at the registry. | `test_recipient_claims_exact_grant_once`, `test_operator_issues_defaults_and_requested_amounts` |
| F-5 | Every claim leaves a receipt visible to the issuer, the operator and the recipient, and to no one else; only the issuer can remove it. | `test_recipient_claims_exact_grant_once` |
| F-6 | A grant is retired only by the operator's withdrawal or the issuer's archive, and only while unclaimed. | `test_operator_withdraws_unclaimed_grant_only` |
| F-7 | A grant bound to a registry the issuer does not administer cannot mint: a non-stakeholder cannot fetch the registry with the grant's authority, and a stakeholder fails the issuer check. | `test_grant_bound_to_foreign_registry_cannot_mint` |
| F-8 | Faucet holdings are ordinary CIP-0112 holdings of the issuer's registry: the recipient can allocate them for a settlement, as a pool request does, and withdraw the allocation after its deadline. | `test_claimed_holdings_are_allocatable` |

What the ledger cannot enforce, the backend owes (see [`docs/faucet.md`](../../faucet.md)):
the operator issues grants only to parties that asked, keeps one pending grant per party, and
never holds a recipient's key.

How the faucet relates to the venue's invariants. The package puts no constraint on who the issuer
is. The LocalNet demo makes the DVV the issuer, because there the DVV administers the one registry
that holds the pool's base, quote and LP tokens; this is a use of the DVV's registry outside the
pool's choices, which INV-3 excludes for a real venue and the demo accepts for its test tokens. The
faucet approves the base and quote instruments only, so by F-2 it can never mint the LP token and
the LP supply invariant (INV-33) is untouched. The faucet respects OFF-3 (the recipient signs every
claim in its wallet; the backend only prepares and relays), and its holdings enter the pool like
any other (INV-6, INV-21): the pool neither knows nor cares where a holding came from.

![Faucet flow](images/faucet.png)
