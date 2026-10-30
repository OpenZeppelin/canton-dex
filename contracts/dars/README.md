# Token Standard dependencies

The DEX consumes OpenZeppelin's [CIP-0112 token implementation](https://github.com/OpenZeppelin/canton-contracts/tree/1899f7a4326c9e1b6b76cb434e490e2e82331d9c/packages/token/token-cip112-v1)
at commit `1899f7a4326c9e1b6b76cb434e490e2e82331d9c`. The vendored DARs are built
from the upstream source without changes. These packages are pre-release and
unaudited.

| DAR | Purpose |
| --- | --- |
| `openzeppelin-token-cip112-types-v1-0.1.0.dar` | Records stored by the token templates. |
| `openzeppelin-token-cip112-utils-0.1.0.dar` | Choice implementations used by the token templates. |
| `openzeppelin-token-cip112-v1-0.1.0.dar` | Registry, holdings, transfer instructions, allocations and event-log templates. |
| `splice-token-standard-utils-2.0.0.dar` | Official Splice utilities and their Token Standard interface dependencies. |

## DEX integration

One issuer registry supplies the synthetic USDC, BTC and ETH test instruments.
A separate DVV registry supplies LP tokens for the pools. Both use the upstream
`TokenRules` template; no DEX-specific token templates or choice implementations
are added to the OpenZeppelin packages.

The separate application faucet package and contract tests consume the concrete
OpenZeppelin templates. A faucet claim exercises `TokenRules_OfferMint`, then
`TransferInstruction_Accept`, in the same transaction. The issuer-signed grant
and the recipient's authorization permit both steps. The claim records a receipt
for recovery and supports repeated claims with user-selected amounts. These
synthetic instruments have no connection to real assets. Operator service users
have no issuer act-as or read-as rights.

The core DEX contract package consumes Token Standard V2 interfaces through
`splice-token-standard-utils-2.0.0.dar`. Its `--package` build options expose the
embedded API packages. Swaps and liquidity operations exercise
`SettlementFactory_SettleBatch`; LP mint and burn use the standard special-account
allocations within settlement. The upstream factory checks exact coverage of
the transfer legs. As documented by [OpenZeppelin](https://github.com/OpenZeppelin/canton-contracts/blob/1899f7a4326c9e1b6b76cb434e490e2e82331d9c/packages/token/token-cip112-v1/README.md#security-caveats),
an admin and executors that exercise `Allocation_Settle` directly can bypass that
check. The admin must authorize settlement through the factory.

The upstream [trading example](https://github.com/OpenZeppelin/canton-contracts/tree/1899f7a4326c9e1b6b76cb434e490e2e82331d9c/examples/token/token-cip112-trading-test)
and [integration guide](https://github.com/OpenZeppelin/canton-contracts/blob/1899f7a4326c9e1b6b76cb434e490e2e82331d9c/packages/token/token-cip112-v1/integration-guide.md)
describe consuming the same token packages through the standard interfaces.

## Provenance and compatibility

`manifest.yaml` records each vendored DAR's exact source, package identity,
checksum and license. `splice-token-dependencies.yaml` preserves the upstream
provenance of the Splice dependency packages. The token uses SDK 3.5.8 and
Daml-LF 2.1; the DEX application packages use their own SDK/LF declarations.
The `source-tree-sha` entries identify the upstream Git trees verified against
the source files used for the build.

The Splice DARs are byte-identical to the official artifacts in release
[`0.8.3`](https://github.com/canton-network/splice/tree/0.8.3/daml/dars).
Consume these artifacts without rebuilding them: a local build can produce
different package IDs for the same names and versions. Every DEX consumer must
use the same interface package IDs. The generated backend package-ID check
rejects mismatched holding and allocation interfaces between the DEX and faucet.

An existing ledger built on the previous interface IDs cannot adopt these DARs
through an application restart. See [token package compatibility](../../docker/README.md#token-package-compatibility)
for isolated testing and development-state replacement.

## Reproduce the token build

Use DPM with SDK 3.5.8 and Java 21 or newer. Check out the pinned source into a
separate directory, then build from its repository root:

```sh
git clone https://github.com/OpenZeppelin/canton-contracts.git token-source
cd token-source
git checkout --detach 1899f7a4326c9e1b6b76cb434e490e2e82331d9c
git rev-parse HEAD:packages/token/token-cip112-types-v1
git rev-parse HEAD:packages/token/token-cip112-utils
git rev-parse HEAD:packages/token/token-cip112-v1
dpm install 3.5.8
DAML_PACKAGE=packages/token/token-cip112-types-v1 dpm build
DAML_PACKAGE=packages/token/token-cip112-utils dpm build
DAML_PACKAGE=packages/token/token-cip112-v1 dpm build
DAML_PACKAGE=test/token-cip112-types-v1-test dpm test --all
DAML_PACKAGE=test/token-cip112-utils-test dpm test --all
DAML_PACKAGE=test/token-cip112-v1-test dpm test --all
DAML_PACKAGE=examples/token/token-cip112-trading-test dpm test --all
```

The tree IDs printed by `git rev-parse` must match `source-tree-sha` in the
manifest. The three token DARs are under each package's `.daml/dist/` directory. Keep the
upstream sources and manifests unchanged, copy the official Splice utils DAR
from `dars/vendor/`, and verify the artifacts against this directory's manifests.

## Licenses

OpenZeppelin code retains the [MIT license](LICENSE-OpenZeppelin-MIT.txt).
The token and utils packages also contain modules derived from Splice, licensed
`MIT AND Apache-2.0`, with Digital Asset's copyright and attribution notices in
their sources. The Splice dependencies retain the
[Apache-2.0 license](LICENSE-Apache-2.0.txt). The DEX does not relicense these
dependencies.
