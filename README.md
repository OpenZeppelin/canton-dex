# Canton DEX

**Daml contracts · TypeScript backend · TypeScript client · React app**

[Quickstart](#quickstart) · [Onboarding](#onboarding-and-creating-users) · [Pool creation](#pool-creation) · [Swaps](#swaps) · [Liquidity](#liquidity) · [Development](#development)

---

## Prerequisites

- **Docker Engine 25+** with Compose 2.27+.
- **CLI tools:** Make and tar.
- **DPM/SDK 3.5.7, Java 21 and Node 24** installed locally for contract and backend builds/tests; DPM needs a JDK. Docker commands provide these tools in containers.
- **[MetaMask Flask](https://docs.metamask.io/snaps/get-started/install-flask/)** for signing in this local development setup.

## Quickstart

From the repository root:

```sh
make docker-run
```

| App | Backend | Keycloak |
| --- | --- | --- |
| [localhost:5180](http://localhost:5180/) | [localhost:18080](http://localhost:18080/) | [localhost:18082](http://localhost:18082/) |

- **Operator login:** `operator` / `operator`
- **Governance logins:** `dvv` / `dvv` proposes an operator change; `successor` / `successor` accepts it.
- **Stop, keeping data:** `make docker-stop`
- **Use the smaller LocalNet profile:** `DEX_LOCALNET_PROFILE=dex-only make docker-run`
  (the default retains the full Quickstart environment).

## Onboarding and creating users

Create a trader and approve access to the test pools.
Use separate browser profiles: trader with Flask; operator signed in with `operator` / `operator`.

1. **Trader:** Open the [app](http://localhost:5180/), click **Create an account**, and complete the form.
2. **Trader:** In **Onboarding**, enter a legal name and country code (`AR`), select test documents, and click **Submit application**.
3. **Operator:** In **Onboarding requests**, open the application, select BTC/USDC or ETH/USDC, keep the suggested party name, and click **Accept with … pools**.
4. **Trader:** Return to **Onboarding**, click **Connect MetaMask**, and approve the Canton Snap installation and wallet prompts.
5. **Trader:** Click **Prepare party** → **Sign and register with MetaMask**, then confirm in the wallet.
6. Wait for **Completed**; the trader is ready to swap.

## Pool creation

A pool lets traders exchange two tokens. Skip this section to try the funded BTC/USDC and ETH/USDC test pools.

1. **Operator:** Open **Pools** → **New pool**, choose the **Base instrument** and **Quote instrument** from the registered tokens, and enter a name and fee in whole basis points. Each choice carries its own admin.
2. Click **Review** → **Submit proposal**, then wait for pending approval.
3. Open the proposal's **Details** and copy its **Proposal ID**.
4. From the repository root, run `./scripts/decide-pool.sh accept PROPOSAL_UUID INITIAL_RATIO`, replacing the ID and ratio (quote units per base unit). This accepts as `dvv` and grants settlement delegation.
5. Return to **Pools** and wait for **Created**.

New pools start with zero reserves and LP supply. The first liquidity deposit funds them at the accepted ratio.

## Swaps

After onboarding, exchange local test tokens: the trader signs a request and the operator processes it.

1. **Trader:** Open **Swap** → **Get test tokens** → **Sign in MetaMask**, confirm, and wait for your balances.
2. Choose a pool, swap direction, and amount, then click **Get a quote**.
3. Review the quote, click **Request swap**, confirm in MetaMask, and wait for **Queued for settlement** under **Your requests**.
4. **Operator:** Open **Settlement**, choose the same pool, and click **Run batch**.
5. **Trader:** Check the final status and tokens received under **Your requests**.

## Liquidity

1. **Trader:** Open **Liquidity**, select a pool, enter maximum amounts of both tokens, and click **Get a quote**.
2. Review the accepted amounts, refunds and minimum LP, then sign the request in MetaMask.
3. **Operator:** Open **Settlement** for that pool, select the deposit queue, and run its batch. Each queue has its own automatic mode and batch size.
4. **Trader:** Check the confirmed amounts and LP balance. Select a position to quote and sign a withdrawal.
5. After an unsettled request expires, use **Recover funds** to release its remaining allocations.

To settle just one swap, deposit or withdrawal, open its **Details** and click **Run request**.

Withdrawals and trader recovery require current pool access and KYC. During dispatch, failed access/KYC screening returns the rejected request's funds automatically, even after access is revoked; a swap that fails its minimum output also receives an early return. Liquidity output and ratio failures do not trigger that return. The initial `0.0000001 LP` stays permanently in the supply without a redeemable holding.

## Development

Each buildable layer owns its Dockerfile. `docker/compose.dev.yaml` is the local development stack: it mounts the current sources, so restarting the affected service applies source and package changes without rebuilding its image. See [Development Docker stack](docker/README.md) for contracts and configuration changes.

| Task | Command |
| --- | --- |
| Apply backend, frontend and client changes | `docker compose -f docker/compose.dev.yaml restart backend frontend` |
| Build contracts and regenerate backend package IDs (local tools required) | `make build-contracts` |
| Build the backend runtime image, including contracts (Docker only) | `make build-backend-image` |
| Backend integration tests (Docker stack running) | `make test-backend` |
| Daml tests and backend package-ID regeneration (local tools required) | `make test` |

Local backend build, typecheck, dev and unit-test commands generate package IDs automatically when contracts change or the generated file is missing. Generated IDs are ignored by Git.
