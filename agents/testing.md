# Testing

## Unit tests

Test the behavior owned by one module. Call its public interface from the test and mock the neighboring layers it calls. A frontend unit mocks the DEX client, a client unit mocks the backend and wallet, and a backend unit mocks its Canton and persistence dependencies as needed.

Under `app/backend/test/unit/`, group tests by the source module that owns the behavior. In `canton/`, test reusable Canton operations directly with a fake SDK provider or participant. Onboarding owns DEX decisions such as whether to admit a party.

## Integration tests

Exercise the interaction between real modules. Fake dependencies outside the interaction under test. For example, a party admission test can run the real admission logic through the real Canton adapter with an SDK provider that supplies the participant's responses. An onboarding API test can run the real routes and store against PostgreSQL. Put backend integration tests in `app/backend/test/integration/`.

## End-to-end tests

Exercise a flow through the running stack and check its externally visible outcome. A full remote-party onboarding test uses the real wizard, client, signing wallet, backend, database and both Canton participants. End-to-end tests live in `app/e2e/`.
