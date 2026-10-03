# LocalNet artifact

`cn-localnet-v0.4.0.tar.gz` is the CN Quickstart LocalNet release vendored in this
repository. `make prepare-localnet` verifies its SHA-256 against the Makefile pin and
extracts it into `.deps/cn-localnet`. The extraction marker records that checksum, so
an archive update always replaces the extracted files.

- Version: `v0.4.0`
- Release: [LocalNet v0.4.0](https://github.com/raynaudoe/cn-quickstart/releases/tag/localnet-v0.4.0)
- SHA-256: `a75f3022fa154e5cc455a9fdde7089e15903a8f013b5ac5c4a50dc273f1a65ce`
- Source commit: `7696b22dccb306fe70d78725e7d2cb439c62c1eb` on `codex/localnet-startup`
  in [raynaudoe/cn-quickstart](https://github.com/raynaudoe/cn-quickstart).
  `manifest.json` records the commit, supported profiles and every file checksum.
- Shared LocalNet now owns fast startup healthchecks, early identities, parallel
  application participant startup, optional cumulative traffic and party limits.
  It supports `full` and `minimal`; the DEX defaults to `full` and maps `dex-only`
  to `minimal` without maintaining separate Canton or Splice configurations.
- The application participant serves the authenticated JSON Ledger API v2 on
  port 7575 of the Compose network. No host port is published by the bundle.
- The archive includes its file manifest, license and terms. The DEX keeps its
  own backend, frontend, contracts, IAM realm and theme.

The bundle contains configuration and scripts. Docker Compose downloads the images
separately; their versions are unchanged from v0.3.0.

To update LocalNet, add the new archive, replace this file's version, checksum and
provenance, and update `LOCALNET_VERSION` and `LOCALNET_SHA256` in the Makefile.
