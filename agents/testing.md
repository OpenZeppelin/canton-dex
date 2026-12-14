# Testing

## Unit tests

Test one application layer through its public interface. The test acts as its caller and mocks the neighboring layers it calls. Mock the DEX client in frontend tests, the backend and wallet in client tests, and Canton in backend feature tests.

Group backend tests under `app/backend/test/unit/` by the code that owns the behavior. Use `app.inject()` for backend route tests and a private PostgreSQL schema when testing the backend's SQL or persisted state. Tests under `canton/` exercise reusable Canton primitives with a fake SDK provider or participant.

### Writing a unit test

- Cases that differ only in their input use `it.each`. Give each case a label that completes the title: `it.each([['no document', []], …])('answers 400 to an application with %s', …)`. Do not loop over cases inside a test.
- To check every item of one result, assert on the whole list: `expect(responses.map((response) => response.statusCode)).toEqual([200, 200])`. Do not call `expect` in a loop.
- When the cases of a table share a database, each case applies with its own subject: `toSubject('faucet-forger', label)`.
- Write "called once" as `toHaveBeenCalledOnce()`, not `toHaveBeenCalledTimes(1)`.
- A helper or fixture that two test files use lives in the package's fixture files: `backend/test/*-fixture.ts`, `backend/test/unit/onboarding/harness.ts`, `client/src/test-support.ts`, `frontend/src/test/`. Look there before you write one.
- A helper name has one meaning in the whole test tree. `registerSigner` is the trader with pool access, so the trader who only prepared a party is `prepareSigner`.

## End-to-end tests

Drive a user flow through the running application layers and services it needs. Check the result a user can observe, and what the ledger records. Run the suite locally with `make test-e2e` on a running stack after every large change; it has no CI job.

- Group scenarios by section of `docs/user-stories.md`, a file per section, except a scenario that restarts the backend, which has a file of its own. `app/e2e/README.md` lists every scenario in plain words under its section, with its file. Add a row there with each new scenario.
- A scenario that settles seeds a pool of its own with `seedTestPool` from `app/e2e/venue.ts`. The pool is paused, checked and archived when the scenario ends, so the demo pools keep the prices the other scenarios read. The seeded pool reuses the demo bitcoin pool's token pair, which the faucet funds: the demo `AddPool` is the one tool that skips the `poolId`, LP instrument and pair checks in Application structure, so `seedTestPool` gives each pool a whole UUID.
- The check is `expectPoolHoldsItsState` from `app/e2e/invariants.ts`: the pool account's holdings equal the reserves, and the LP holdings equal the supply less the pool's locked supply.
- Scenarios run concurrently in `describe.concurrent`, each on its own traders and seeded pools, and two files run in parallel, within what the participant can serve. `app/e2e/vitest.config.ts` runs the restart file alone, after the others.
- A scenario that must arrange the ledger before the backend settles pauses its pool first, and resumes it after. A paused pool gives no quote or first preparation, so its traders sign their requests before the pause and submit them after it.
- A Snap wallet is a software key. A CIP-0103 wallet is the trader's own Ledger API user, which submits the commands the venue prepares (`app/e2e/cip103-wallet.ts`), as a Wallet Gateway does with the participant as signing provider.
- LocalNet exposes one participant, so the suite covers external parties on it and does not cover onboarding a party hosted on another participant.
