# Quickstart changelog
This file tracks changes the DEX makes to the official Canton Network Quickstart.

| Change | PR |
| --- | --- |
| Imported the initial scaffold from [digital-asset/cn-quickstart@d643939](https://github.com/digital-asset/cn-quickstart/commit/d643939cd3a5f357318f0d28bcdc31c4d0cc0dc8). | [#2](https://github.com/OpenZeppelin/canton-dex/pull/2) |
| Updated LocalNet to Splice 0.6.12 to fix the [sequencing parameter reconciliation loop](https://github.com/canton-network/splice/commit/250021c1658e3e1f1e0e614160102ea8bd9ee403). | [#3](https://github.com/OpenZeppelin/canton-dex/pull/3) |
| Set Canton and Splice logs to INFO and retain three 50 MB files per container when observability is off. | [#5](https://github.com/OpenZeppelin/canton-dex/pull/5) |
| Onboarding previously ignored HTTP errors such as 401, 403, and 500 when looking up ledger users. It now reports the error and stops before granting rights. | [#6](https://github.com/OpenZeppelin/canton-dex/pull/6) |
| Removed the licensing demo and its tooling. LocalNet runs with SV and allows each AppProvider user to register one party. | [#7](https://github.com/OpenZeppelin/canton-dex/pull/7) |
| Renamed `quickstart/` to `app/` for the DEX layers and integration tests. Compose now uses `canton-dex`. Move any existing `quickstart/.env.local` to `app/.env.local`. | [#8](https://github.com/OpenZeppelin/canton-dex/pull/8) |
