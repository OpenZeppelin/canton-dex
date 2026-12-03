# Testing

## Unit tests

Test one application layer through its public interface. The test acts as its caller and mocks the neighboring layers it calls. Mock the DEX client in frontend tests, the backend and wallet in client tests, and Canton in backend feature tests.

Group backend tests under `app/backend/test/unit/` by the code that owns the behavior. Use `app.inject()` for backend route tests and a private PostgreSQL schema when testing the backend's SQL or persisted state. Tests under `canton/` exercise reusable Canton primitives with a fake SDK provider or participant.

## End-to-end tests

Drive a user flow through the running application layers and services it needs. Check the result a user can observe. The client-driven suite in `app/e2e/` uses the real backend and a software wallet key for party registration. For a browser E2E, drive the wizard and wallet. Use both Canton participants when testing remote-party onboarding.
