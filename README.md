# Canton DEX

A permissioned DEX on Canton for local development and testing with synthetic assets.
It is based on the reference implementation (RI) described in [Privacy-preserving DEX reference architecture](https://github.com/OpenZeppelin/canton-specs/blob/main/docs/reference-architectures/dex.md).

## LocalNet

Run `make -C app start` with Docker Compose running. The AppProvider Ledger API is available at `http://localhost:3975`.
Run `make -C app stop` to stop the network and keep its ledger data.

To customize LocalNet, run `cp -n app/.env.local.example app/.env.local` and uncomment the settings you want to change.
