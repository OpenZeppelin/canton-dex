> [!WARNING]
> 🚧 **This project is a prototype and is not production-ready. Use at your own risk.**

# Canton DEX

Canton DEX runs a permissioned exchange on a local Canton network with synthetic USDC, BTC and ETH.

## Prerequisites

- [Docker Engine 25+](https://docs.docker.com/get-started/get-docker/) with Compose 2.27+.
- Git and `make`.
- [MetaMask Flask](https://docs.metamask.io/snaps/get-started/install-flask/) for traders. The app prompts you to install [Canton Snap](https://www.npmjs.com/package/@chainsafe/canton-snap/v/1.0.1) 1.0.1 or later when you connect.

## Quickstart

Clone the prototype branch and start the stack:

```sh
git clone --branch eze/prototype-dex https://github.com/OpenZeppelin/canton-dex.git
cd canton-dex
make docker-run
```

The command builds the images, starts LocalNet and creates the demo accounts and funded BTC/USDC and ETH/USDC pools. When it prints the service URLs, open [localhost:5180](http://localhost:5180/).

Stop with `make docker-stop` to keep your data. See the [Docker guide](docker/README.md) for development, logs and resets.

## What you can do in the demo

- **Traders** apply for pool access, register a Canton party with MetaMask, claim test tokens, swap, and add or withdraw liquidity.
- **Operators** approve onboarding and pool access, propose new pools, and settle swaps and liquidity requests in batches.
- **DVV** accepts pool proposals with an initial price or rejects them.

### Demo parties and Keycloak users

| User | Password |
| --- | --- |
| `operator` | `operator` |
| `dvv` | `dvv` |

### Onboarding and creating users

Use one browser profile with MetaMask Flask for the trader and a second profile for the operator. Try a swap on either funded pool:

1. Open the app in the trader profile. Click **Create an account** and complete the form.
2. Open **Onboarding** under **Account**. Fill in demo data, select test documents and click **Submit application**.
3. Sign in as `operator` in the operator profile. Open **Onboarding requests**, select the application and one or more pools, then accept it.
4. Open **Onboarding** again in the trader profile. Click **Connect MetaMask**, **Prepare party** and **Sign and register with MetaMask** in sequence. Approve each wallet prompt and wait for the **Completed** status.
5. Open **Faucet** and enter amounts for the pool's tokens. Click **Get test tokens**, then **Sign in MetaMask**. Approve the claim and wait for **Claim confirmed**.
6. Open **Trade**. Select the pool, enter an amount and get a quote. Click **Request swap**, confirm in MetaMask and wait for **Queued for settlement**.
7. As `operator`, open **Settlement**, select the same pool and open **Swaps**. Review the next batch and click **Run batch**. Check for **Settled** in the trader's swap activity.

| Funded pools | Operator swap settlement |
| --- | --- |
| ![BTC/USDC and ETH/USDC test pools in LocalNet](docs/images/localnet-pools.jpg) | ![Operator swap queue in LocalNet](docs/images/localnet-settlement.jpg) |

## Documentation

For native builds and tests, use Node.js 24, Java JDK 21, `tar` and [DPM](https://docs.canton.network/sdks-tools/cli-tools/dpm) 1.1.0+ with SDK 3.7.1. Docker supplies these tools. See [build and test commands](AGENTS.md#tests).

- [Reference architecture](https://github.com/OpenZeppelin/canton-specs/blob/main/docs/reference-architectures/dex.md) and [user stories](docs/user-stories.md).
- [Contract flows](docs/flows/), [backend API](docs/backend-spec.md) and [token dependencies](contracts/dars/README.md).
