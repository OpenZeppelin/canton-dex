# Canton DEX

A permissioned DEX on Canton, based on the reference implementation (RI) described in [Privacy-preserving DEX reference architecture](https://github.com/OpenZeppelin/canton-specs/blob/main/docs/reference-architectures/dex.md).
The design as implemented is in [docs/dex.md](docs/dex.md), and the components, signing paths and
integration points for custody, compliance and risk systems are in
[docs/architecture.md](docs/architecture.md).

- [Daml contracts](app/contracts/) run on Canton, with tests in Daml Script.
- The [backend](app/backend/) uses Fastify 5 and TypeScript on Node.js 26.
- The [client](app/client/) is a TypeScript library built as an ES module.
- The [frontend](app/frontend/) uses React 19, TypeScript and Vite 8.
- [LocalNet](app/docker/modules/) runs Canton, Splice, PostgreSQL and Keycloak with Docker Compose.
- The [threat model](docs/threat-model.md) lists the assets, trust boundaries, attack vectors and open security items.

## Prerequisites

### Docker

[Docker Engine 25+](https://docs.docker.com/reference/dockerfile/#healthcheck) with [Compose 2.20.2+](https://docs.docker.com/reference/compose-file/services/#healthcheck), `make` and Bash.

### Local development

The commands below use `make`.

- Frontend
  - Node.js 26 and npm
- Client
  - Node.js 26 and npm
- Backend
  - Node.js 26 and npm
- Contracts
  - [Daml SDK 3.7.1](https://docs.canton.network/sdks-tools/cli-tools/dpm#installation) with DPM 1.1.0+
  - Bash and `tar`
  - JDK 21 for tests

## Quickstart

Enter `app/` from the repository root, start the stack with Docker Compose, then open [the frontend](http://localhost:5180).

```sh
cd app
make docker-run
```

LocalNet ships with public development credentials, including the Keycloak realm export and its
client secrets under `app/docker/modules/keycloak/conf/data/`; they exist for LocalNet only and must
never be reused anywhere else. Every port the stack publishes binds to `127.0.0.1`.

In LocalNet, sign in as `operator` (`operator-local`) to propose a pool under **Pools → New pool**.
The operator needs both reserve tokens. Sign in as `dvv` (`dvv-local`) to review the proposal.

Pool proposals use the [demo reserve instruments](app/demo/reserve-instruments.json) by default.
To use your DVV's list, set `DEX_RESERVE_INSTRUMENTS_FILE=./reserves.json` in `app/.env.local`.
The backend reads the file relative to `app/` at startup. Restart it after editing the list.

## Demo videos

Each video shows one flow on LocalNet, next to the contracts and the transactions that it creates on the ledger.
The videos have captions and no sound.

| Video | Length | Shows |
|---|---|---|
| [Create a pool](docs/videos/create-a-pool.mp4) | 33 s | The operator proposes and funds a pool; `dvv` accepts it, which creates the pool |
| [Provide liquidity](docs/videos/provide-liquidity.mp4) | 28 s | A trader deposits both tokens and receives LP tokens in one transaction |
| [Swap](docs/videos/swap.mp4) | 28 s | A trader swaps at the pool price; another trader cannot see the transaction |
| [Fee collection](docs/videos/collect-fees.mp4) | 23 s | The swap fees stay in the pool and raise the value of each LP token |

## Develop locally

From `app/`, install dependencies for the layers you use.

```sh
npm ci
```

### Build by layer

```sh
make build-contracts
make build-backend
make build-client
make build-frontend
```

### Run locally

If you need a ledger, start LocalNet in Docker. Stop it with `make docker-stop`.

```sh
make docker-localnet
```

Run the backend and frontend in separate terminals from `app/`.

```sh
make run-backend
```

```sh
make run-frontend
```
