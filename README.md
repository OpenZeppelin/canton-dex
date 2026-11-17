# Canton DEX

A permissioned DEX on Canton for local development and testing with synthetic assets.
It is based on the reference implementation (RI) described in [Privacy-preserving DEX reference architecture](https://github.com/OpenZeppelin/canton-specs/blob/main/docs/reference-architectures/dex.md).

## Prerequisites

- Docker with Docker Compose v2
- Java 21
- [Daml SDK 3.7.1](https://docs.canton.network/sdks-tools/cli-tools/dpm#installation)
- DPM 1.1.0+ (included in the SDK)

## LocalNet

Run `make -C app start` with Docker Compose running. The AppProvider Ledger API is available at `http://localhost:3975`.
Run `make -C app stop` to stop the network and keep its ledger data.

To customize LocalNet, run `cp -n app/.env.local.example app/.env.local` and uncomment the settings you want to change.

## Daml contracts

```sh
make -C app build-contracts
make -C app test-contracts
```
