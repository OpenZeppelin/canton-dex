# DEX differences from [CN Quickstart](https://github.com/digital-asset/cn-quickstart/tree/d643939cd3a5f357318f0d28bcdc31c4d0cc0dc8)

Compose reads the [official files](../vendor/cn-quickstart) directly. CI [compares them with the pinned commit](../../scripts/check-quickstart.sh).

| Problem | Solution |
| --- | --- |
| The demo backend is Java. | Connect the TypeScript DEX backend through the [JSON Ledger API](https://docs.canton.network/appdev/modules/m4-backend-dev#backend-language). |
| Splice 0.6.11 loops on unchanged sequencing parameters, flooding the logs. | Pause the trigger until Quickstart includes the [0.6.12 fix](https://github.com/canton-network/splice/commit/250021c1658e3e1f1e0e614160102ea8bd9ee403). |
| Canton and Splice container logs have no retention limit in Compose. | Rotate three 50 MB files per container. |
| The demo onboarding script ignores failed user lookups such as HTTP 401 and 500. | Provision users with the [DEX bootstrap](../../backend/src/canton/admin.ts), which reports those errors. |
| The demo has no dedicated DEX participant. | Start one and grant it traffic during [bootstrap](participant-bootstrap.sc). |
| The demo starts AppProvider and AppUser validators. | Start them only with `LOCALNET_PROFILE=full`. |
| The demo initializes participants at protocol 34. | Use protocol 35 for the DEX's LF 2.3 DARs. |
| Splice waits for node identities on first boot. | Initialize the SV identities in Canton and reuse them on restart. |
| The demo routes Keycloak through a proxy and uses fixed container names and ports. | Connect to Keycloak directly and publish the DEX ports on loopback. |
