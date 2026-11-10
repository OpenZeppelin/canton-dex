> [!WARNING]
> 🚧 **This project is a prototype and is not production-ready. Use at your own risk.**

# Canton DEX

A permissioned DEX on Canton for local development and testing with synthetic assets. It is based on the reference implementation (RI) described in [Privacy-preserving DEX reference architecture](https://github.com/OpenZeppelin/canton-specs/blob/main/docs/reference-architectures/dex.md). Docker mode runs the app on [CN Quickstart LocalNet](docker/localnet/QUICKSTART-DIFFERENCES.md). The browser-only demo simulates onboarding, pool proposals and swap requests, without wallet signing, settlement, liquidity, faucet or governance.

## Contents

- **[Architecture](#architecture)**
- **[Features](#features)**
- **[Prerequisites](#prerequisites)**
  - [Run with Docker](#run-with-docker)
  - [Native builds and tests](#native-builds-and-tests)
- **[Quickstart](#quickstart)**
  - [Commands](#commands)
- **[Demo parties and Keycloak users](#demo-parties-and-keycloak-users)**
- **[Usage](#usage)**
  - [Onboarding and creating users](#onboarding-and-creating-users)
  - [Faucet](#faucet)
  - [Pool creation](#pool-creation)
  - [Swaps](#swaps)
  - [Liquidity](#liquidity)
    - [Deposit](#deposit)
    - [Withdraw](#withdraw)
    - [Recover expired requests](#recover-expired-requests)
  - [Operator succession](#operator-succession)
- **[Development](#development)**

## Architecture

Four layers connect the frontend to the ledger:

| Layer | Language | Role |
| --- | --- | --- |
| [Frontend](frontend/) | TypeScript | Trader, operator and DVV UI, built with React. |
| [HTTP client](client/) | TypeScript | Typed calls to the backend API. |
| [Backend](backend/) | TypeScript | Workflows and ledger access, running on Node.js. |
| [Smart contracts](contracts/) | Daml | Ledger rules and settlement. |

The synthetic USDC, BTC and ETH assets and the pool-share (LP) tokens use
OpenZeppelin's [CIP-0112 token implementation](https://github.com/OpenZeppelin/canton-contracts/tree/1899f7a4326c9e1b6b76cb434e490e2e82331d9c/packages/token/token-cip112-v1)
at commit `1899f7a4326c9e1b6b76cb434e490e2e82331d9c`, built without source changes.
The DEX consumes its DAR packages and the official Splice 0.8.3 Token Standard V2
interfaces. The token is a pre-release and is unaudited. See
[token dependencies](contracts/dars/README.md) for provenance, build instructions
and the boundary between the token and the DEX application contracts.

## Features

- Keycloak authentication and per-pool access control.
- External party registration and Canton Snap signing.
- Swaps, liquidity deposits and withdrawals.
- Batch settlement and recovery after request expiry.
- Pool management, DVV approvals and operator succession.
- PostgreSQL workflow persistence.
- In-app notifications for workflow updates.
- Architecture and flows documentation available in the webapp.

## Prerequisites

### Run with Docker

- [Docker Engine 25+](https://docs.docker.com/get-started/get-docker/) with Compose 2.27+.
- [MetaMask Flask](https://docs.metamask.io/snaps/get-started/install-flask/) and [Canton Snap](https://www.npmjs.com/package/@chainsafe/canton-snap/v/1.0.1) version 1.0.1 or later for trader signing. During onboarding, click **Connect MetaMask** and approve installation when prompted.

Install only missing or incompatible tools.

On macOS, with [Homebrew](https://brew.sh/) installed, [Docker Desktop](https://formulae.brew.sh/cask/docker-desktop) includes Compose:

```sh
brew install --cask docker-desktop
open -a Docker
```

Complete Docker's initial setup and wait for it to start.

On Linux (Ubuntu 24.04), use the [official Docker installer](https://docs.docker.com/engine/install/ubuntu/#install-using-the-convenience-script) for a new local development installation. It installs Engine and Compose:

```sh
sudo apt-get update
sudo apt-get install -y ca-certificates curl make
curl -fsSL https://get.docker.com -o /tmp/canton-dex-install-docker.sh
sudo sh /tmp/canton-dex-install-docker.sh
sudo usermod -aG docker "$USER"
```

Log out and back in before running `make docker-run`.

If Engine is already installed and only Compose is missing, configure the [official Docker APT repository](https://docs.docker.com/engine/install/ubuntu/#install-using-the-apt-repository), then install the [Compose plugin](https://docs.docker.com/compose/install/linux/):

```sh
sudo apt-get update
sudo apt-get install -y docker-compose-plugin
```

For other distributions, follow [Docker's installation guide](https://docs.docker.com/engine/install/).

### Native builds and tests

- [Node.js 24](https://nodejs.org/en/download).
- [Java JDK 21](https://adoptium.net/temurin/releases/?version=21). If set, `JAVA_HOME` must point to this JDK.
- [DPM CLI](https://docs.canton.network/sdks-tools/cli-tools/dpm) 1.1.0 or later with SDK 3.7.1.

Node.js is needed for client, frontend and backend checks. Java and DPM are also needed for contract builds, including those started by backend commands.

To install or update DPM on macOS or Linux, use the SDK 3.7.1 installer:

```sh
curl -fsSL https://get.digitalasset.com/install/install.sh | sh -s -- 3.7.1
export PATH="$HOME/.dpm/bin:$PATH"
```

Keep the PATH entry in your shell configuration. With DPM 1.1.0 or later already installed, run `dpm install 3.7.1`. Run `dpm version` to confirm that SDK 3.7.1 is installed.

## Quickstart

From the repository root:

```sh
make docker-run
```

The app and backend will be available at:

| App | Backend |
| --- | --- |
| [localhost:5180](http://localhost:5180/) | [localhost:18080](http://localhost:18080/) |

The browser-only demo uses mocked data and runs without a backend. Use Node.js 24, stop the Docker stack if it is running, then run:

```sh
npm ci --prefix client
npm ci --prefix frontend
VITE_AUTH_MODE=demo npm run dev --prefix frontend
```

### Commands

- `make docker-run`: starts the stack.
- `make docker-stop`: stops the stack and keeps data.
- `make docker-stop && make docker-run`: restarts the stack and keeps data.
- `make docker-reset`: deletes the local ledger, users and application state. Images and caches remain. Run `make docker-run` to start clean.

## Demo parties and Keycloak users

`make docker-run` creates three demo parties. Canton adds `::<namespace>` to each party hint.

| Party hint | Role | Responsibilities | Keycloak browser user | Password |
| --- | --- | --- | --- | --- |
| `dex-operator` | `OPERATOR` | Reviews onboarding, proposes pools, grants trader access and settles requests. | `operator` | `operator` |
| `dex-dvv` | `DVV` | Accepts or rejects pool proposals; proposes or withdraws operator succession. | `dvv` | `dvv` |
| `dex-test-token-issuer-cip112` | N/A | Issues local test tokens. | N/A | N/A |

The local Canton participant hosts these three parties. The backend submits each party's ledger commands using a separate service identity.

[DEMO_PARTIES](backend/src/demo/parties.ts) defines the demo party names and browser logins.

> **Note:** Trader accounts have the `TRADER` role and are linked to the external Canton parties they register during onboarding. They sign party registration and trading requests through the Canton Snap.

## Usage

### Onboarding and creating users

Onboarding lets a new trader join the app and access selected pools. To try the flow locally, submit an application as a trader, switch to the operator account to approve pool access, then return to the trader account to register their Canton party with MetaMask.

The app simulates identity checks with test documents; no files are uploaded. In Docker mode, MetaMask signs the party registration and the local Canton ledger records the party and pool access.

1. **Trader:** In a browser profile with MetaMask Flask, open the [app](http://localhost:5180/), click **Create an account** and complete the form.
2. **Trader:** In the sidebar, open **Account → Onboarding**, fill in all required fields with demo data, select test documents and click **Submit application**.
3. **Operator:** Use another browser profile or log out of the trader account, then sign in as the operator. Open **Onboarding requests** and select the trader's application.
4. **Operator:** Select one or more of your pools, check the **Party name** and click **Accept**.
5. **Trader:** Return to the trader profile or sign back in as the trader, then open **Onboarding**. Click **Connect MetaMask**, install Canton Snap if prompted and approve the wallet prompts.
6. **Trader:** Click **Prepare party** → **Sign and register with MetaMask**, then confirm in MetaMask.
7. **Trader:** Wait for **Completed**, which confirms the party and pool access. Get [test tokens](#faucet) before trading.

### Faucet

The faucet lets your registered party claim BTC, ETH and USDC in the amounts you choose, as often as needed for local testing. These are synthetic tokens on the local Canton ledger.

1. **Trader:** After [onboarding](#onboarding-and-creating-users), open **Faucet** in the sidebar, enter the token amounts and click **Get test tokens**.
2. **Trader:** Review the amounts, click **Sign in MetaMask** and confirm the Canton Snap prompt.
3. **Trader:** Wait for **Claim confirmed**. Your balances appear in **Account overview**. Enter new amounts in **Faucet** to claim again.

> **Note:** Check Canton balances in the app. MetaMask's Ethereum activity does not show these operations.

### Pool creation

A pool holds two tokens for trading. The operator proposes it, and DVV approves it with a starting price. New pools start empty; the first liquidity deposit funds them at that price.

For a test price of 50 quote tokens per base token, enter `50`: a first deposit of 2 base tokens requires 100 quote tokens (`100 / 2 = 50`).

1. **Operator:** Open **Pools** → **New pool**, choose **Base instrument** and **Quote instrument**, and fill in **Pool name** and **Fee, bps** with a fee in whole basis points.
2. **Operator:** Click **Review** → **Submit proposal** and wait for **Awaiting dvv**.
3. **DVV:** Sign in as `dvv`, open **New pool proposals**, expand the proposal and review its proposer, pair, pool type and configuration.
4. **DVV:** Enter an **Initial price** (quote tokens per base token) and click **Accept**, or click **Reject**.
5. **Operator:** For an accepted proposal, return to **Pools**, select the **Created** filter and wait for **Created** status. **Confirming decision** and **Finishing acceptance** are still pending.

Acceptance creates the pool and grants the operator settlement authority. If it shows **Acceptance needs attention**, expand it to read the error. To withdraw a pending proposal, expand it in **Pools** and click **Withdraw**.

All pools appear under **Pools**. Open a pool without access and click **Request access**. The operator reviews it under **Pool access → Pool access requests** and clicks **Approve** or **Reject**. Once Canton confirms access, the pool becomes available in **Swap** and **Portfolio**.

### Swaps

A swap exchanges one pool token for the other. The trader signs a request, and the operator settles it in a batch. The exchange is final when Canton confirms settlement.

1. **Trader:** Get funds from [Faucet](#faucet), then open **Swap**.
2. **Trader:** Choose a pool, direction, amount and slippage limit, then click **Get a quote**.
3. **Trader:** Review the expected and minimum output, click **Request swap** and confirm in MetaMask.
4. **Trader:** Wait for **Queued for settlement** under **Your swaps**.
5. **Operator:** Open **Settlement**, choose the same pool and **Swaps**, review the next batch and click **Run batch**.
6. **Trader:** Wait for **Settled** under **Your swaps** and check the tokens received.

### Liquidity

Liquidity supplies the tokens used for swaps. LP tokens represent your share of a pool.

#### Deposit

Add both pool tokens and receive LP tokens when the operator settles your request.

1. **Trader:** Get funds from [Faucet](#faucet), then open **Portfolio → Add liquidity** and select a pool.
2. **Trader:** Enter maximum amounts you can cover in full for both tokens, then click **Review deposit**.
3. **Trader:** Review the expected deposit, refund and minimum LP, click **Request deposit** and confirm in MetaMask.
4. **Operator:** Open **Settlement** for that pool, choose **Add liquidity**, review the next batch and click **Run batch**.
5. **Trader:** Wait for **Settled** under **Portfolio → Activity → Deposits** and check the actual deposit and refund. Find the LP balance under **Portfolio → Positions**.

#### Withdraw

Withdraw LP tokens to receive your share of both pool tokens after operator settlement.

1. **Trader:** In **Portfolio → Positions**, click **Manage position → Remove liquidity**, enter an available LP amount and click **Review withdrawal**.
2. **Trader:** Review the expected and minimum output, click **Request withdrawal** and confirm in MetaMask.
3. **Operator:** Open **Settlement** for that pool, choose **Withdraw liquidity**, review the next batch and click **Run batch**.
4. **Trader:** Wait for **Settled** under **Portfolio → Activity → Withdrawals** and check the tokens received.

Your pool access and KYC approval must still be valid to withdraw. The initial `0.0000001 LP` is permanently locked.

To settle one swap, deposit or withdrawal, the operator opens its **Details** in **Settlement** and clicks **Run request**. Each queue has its own automatic mode and batch size; the steps above use manual batches.

#### Recover expired requests

When a request expires before settlement, recover the tokens or LP it still holds. Your pool access and KYC approval must still be valid.

1. **Trader:** Find the expired request under **Portfolio → Activity → Swaps**, **Deposits** or **Withdrawals**.
2. **Trader:** Click **Reclaim** for a swap, or **Recover funds** → **Sign recovery** for a liquidity request.
3. **Trader:** Confirm in MetaMask and wait for **Reclaimed** or **Funds recovered** before checking your available balance.

Before a request expires, the backend starts an automatic return if settlement fails an access/KYC check or a swap's minimum output check, even after access is revoked. Wait for **Cancelled, funds returned**. Liquidity output or ratio failures do not trigger this return.

### Operator succession

Operator succession replaces the operator of one pool. DVV proposes a successor, who accepts or declines. Proposing pauses that pool and removes its previous operator's settlement authority. Other pools keep their operators and continue operating.

Prepare a successor `OPERATOR` account and its signing identity as described in [Change the operator](docker/README.md#change-the-operator).

1. **DVV:** Open **Active pools**, find the pool and click **Propose successor**. Choose the successor and submit the proposal for that pool.
2. **Successor:** Sign in with that operator account, open the succession invitation from **Notifications** and click **Accept** or **Decline** for the nominated pool.
3. **New operator:** Follow acceptance and activation in the invitation view. Pending handovers remain in **Notifications** after sign-in or clearing history. **DVV** monitors and manages each pool through **Active pools**.
4. **New operator:** Once activated for that pool, review traders and approve their access through **Pool access**. Wait for its previous requests to be released, then open **Settlement**, select the pool and click **Resume pool**.

DVV can **Withdraw proposal** for a pool before acceptance. Declining or withdrawing leaves that pool paused; another succession must be accepted before it can resume. Operators administer only their assigned pools; the **Active pools** dashboard is exclusive to DVV.

## Development

The Docker stack runs the code in this checkout. Restart the affected services after changing source code or dependencies. Follow the [Docker guide](docker/README.md) for contract and configuration changes.

| Command                                                              | Result                                                                                    |
| -------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `docker compose -f docker/compose.dev.yaml restart backend frontend` | Applies backend, frontend and client changes.                                             |
| `make build-contracts`                                               | Builds contracts and refreshes backend package IDs; requires local tools.                 |
| `make build-backend`                                                 | Builds the backend and refreshes contract package IDs; requires local tools.              |
| `make build-frontend`                                                | Builds the HTTP client and frontend; requires Node.js 24.                                 |
| `make test-integration`                                              | Runs the full client-to-ledger suite with shared infrastructure.                           |
| `make test-integration SCENARIO=swap`                                | Runs the complete swap feature.                                                           |
| `make test-integration SCENARIO=swap-lifecycle`                      | Runs only `integration/scenarios/swap/lifecycle.test.ts`.                                 |
| `make test-contracts`                                                | Runs Daml tests and refreshes package IDs; requires local tools.                          |

Backend build, typecheck, dev and unit tests refresh package IDs when contracts change or the generated file is missing. The generated file is ignored by Git.

See [integration tests](docker/README.md#integration-tests) for requirements, selectors and isolation. The runner starts Canton, PostgreSQL and Keycloak once, isolates each file's database, backend and parties, and cleans up its own stack.

With the app running, open [Developer docs](http://localhost:5180/#/dev/docs) for the architecture and Daml flow diagrams.
