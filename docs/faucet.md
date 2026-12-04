# Test-token faucet

How the development faucet works end to end: who signs what, the API, the signing flow and what
the backend owes the contracts. The contracts themselves are described in
[`docs/contracts/flows/faucet.md`](contracts/flows/faucet.md).

The faucet exists for LocalNet and test networks. A venue has one only when its backend is given
the faucet DAR (`DEX_FAUCET_DAR`) and the ledger holds a faucet that names its operator; on any
other venue the API lists no instruments.

## Parties and rights

| Party | Role in the faucet |
| --- | --- |
| Issuer | Administers the registry the tokens are minted at. Signs the faucet, every grant and every receipt. |
| Operator | Issues and withdraws grants, within what the issuer approved. |
| Recipient | A trader's verified party: one the DEX registered for a wallet key, or a CIP-0103 wallet party the trader linked by Ping. Owns the minted holdings and signs every claim in its wallet. |

In the LocalNet demo the issuer is the venue's DVV, because the demo makes the DVV the registry
admin of the pool's `BASE` and `QUOTE` tokens, and those are what a trader needs to use the pool.
The faucet approves exactly these two instruments, so the operator can never mint the pool's LP
token through it. The demo bootstrap creates the faucet in the transaction that sets up the venue;
a LocalNet that was seeded before the faucet existed has none until it is recreated with
`make docker-clean`.

The backend needs no new rights. Its operator service already acts as the operator and reads as
the DVV, which is how it issues grants and reads the faucet. For a party the DEX registered, the
trader's grants and receipts are read with that trader's own access token, so a request never
fetches another party's. A claim is prepared and executed with the trader's own access token, like
party registration, and balances are read the same way. The backend therefore never acts as the
issuer, so it can issue grants only within the issuer's approval, and never as a recipient, so it
cannot move anyone's holdings.

A wallet-linked party is different: the trader's DEX login can differ from the wallet's login and
then holds no Ledger API rights for the party. The operator service reads on the trader's behalf and
keeps only what names that party as recipient or owner:

- grants and receipts are read as the operator, which observes each of them;
- balances are read as the DVV, which signs every holding of its registry. They cover the faucet
  registry's instruments only, not holdings of other registries.

Both reads fetch the venue's whole set before filtering, so their cost grows with the venue.

## API

Every route is for a signed-in trader. Claims and balances also need the venue's approval of that
trader to stand, and act for the trader's registered party; none takes a party. Amounts are decimal
text, never numbers. Failures are `application/problem+json` with a `code`.

| Route | Answer |
| --- | --- |
| `GET /v1/faucet` | The instruments with their precision, default and maximum. Empty on a venue without a faucet. |
| `POST /v1/faucet/claims` `{amounts}` | For a party the DEX registered. Replaces the party's unclaimed grant with one of these amounts, prepares its claim and returns the grant ID, the prepared transaction, the hash to sign and its expiry. |
| `POST /v1/faucet/claims/submit` `{grantId, signature}` | Executes the signed claim and returns the grant ID and the amounts of its receipt. |
| `POST /v1/faucet/wallet-grants` `{amounts}` | For a CIP-0103 wallet. Replaces the party's unclaimed grant and returns the grant ID, the grant's contract and template IDs, the synchronizer and the registry contract to disclose. The backend prepares nothing. |
| `GET /v1/faucet/claims/:grantId` | The grant ID and amounts of the party's receipt for this grant, or `null` while Canton has recorded none. |
| `GET /v1/balances` | Available and locked totals per instrument of the holdings the party owns. For a wallet-linked party, of the faucet registry's instruments only. |

Codes: `INVALID_REQUEST`, `AMOUNT_NOT_GRANTED` (an instrument the faucet does not hand out, listed
twice, or an amount that is zero, above the maximum or too precise) and
`INVALID_PREPARATION_SIGNATURE` (400); `PARTY_REQUIRED` (the trader has no verified party yet, or
asks the backend to prepare a claim for a wallet-linked party), `FAUCET_NOT_CONFIGURED` and
`CLAIM_EXPIRED` (409).

## Signing

For a party the DEX registered, the claim is an interactive submission. The backend prepares
`TestTokenGrant_Claim` for the trader's party with the registry disclosed and a maximum record time
45 seconds out, keeps the prepared transaction in memory and returns it with the participant's
32-byte hash.

The wallet adapter does not trust that hash. Before the Canton Snap signs, `verifyPreparedClaim` in
`@canton-dex/shared/prepared-claim` decodes the prepared transaction and requires that:

- it acts as the trader's party alone and has one root, that party's `TestTokenGrant_Claim`;
- the claimed contract is a `TestTokenGrant` issued to the party, with the described grant ID and amounts;
- it consumes only that grant and contracts it creates itself, so it cannot spend an existing holding;
- the hash, recomputed with hashing scheme V3, is the one the venue sent.

The Snap then shows the amounts read from the transaction. The check matches the template by module
and name, not by package ID, because the client has no trusted source for the faucet's package.

The wallet signs the hash with the key that registered the party: the Canton Snap signs with
secp256k1 over SHA-256 and returns DER; an Ed25519 key signs the bytes directly. The backend already
knows the party's key from its registration, so the submission carries only the signature. The
backend verifies it against that key before asking Canton to execute.

A CIP-0103 wallet needs none of this: it receives the grant from `POST /v1/faucet/wallet-grants`,
prepares the same `TestTokenGrant_Claim` itself with the grant ID as command ID, shows it to the
trader and submits it. The backend learns the outcome only from the receipt, which the client reads
with `GET /v1/faucet/claims/:grantId`.

The window is 45 seconds because the claim reads the ledger time, which the participant fixes at
preparation, and the synchronizer accepts a transaction only within one minute of its ledger time.
A closed window costs one more request.

## What the ledger is for the backend

The ledger is the faucet's only store:

- every request withdraws the party's unclaimed grants and issues one new grant in the same
  transaction, so a party never has more than one, and an older preparation can no longer be claimed;
- the prepared transaction lives in memory, one per account, only for its signing window; a restart
  costs one more request;
- after an execution, whatever Canton answered, the backend reads the receipts: a receipt for the
  grant is the claim, so a lost reply or a repeated submission still answers with it, and a failure
  without a receipt is reported as a failure.

The ledger makes double minting impossible regardless: a grant is consumed by its claim.

## Tests

`make test-contracts` runs the faucet's Daml Script suite with the DEX's. The backend covers the
workflow against PostgreSQL with Canton stubbed, the ledger adapter on its own, and the claim checks
against a claim a LocalNet participant prepared. `make test-e2e` prepares, verifies, signs and
submits a claim on the running stack with a software key in place of the Snap.
