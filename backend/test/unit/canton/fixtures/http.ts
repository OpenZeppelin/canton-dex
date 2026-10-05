import { afterEach } from 'vitest';
import { fakeParticipant, type FakeParticipant, type Route } from '../../support/participant.js';

/** One fake HTTP participant per test, closed even when a test fails. */
export function participantFixture() {
  let participant: FakeParticipant | undefined;
  afterEach(async () => {
    await participant?.close();
    participant = undefined;
  });
  return {
    async open(routes: Readonly<Record<string, Route>>) {
      participant = await fakeParticipant(routes);
    },
    get url() {
      if (!participant) throw new Error('Participant fixture is not open');
      return participant.url;
    },
    get exchanges() {
      return participant?.exchanges ?? [];
    },
  };
}

/** A JSON Ledger API transaction with explicit identity, offset and synchronizer provenance. */
export function wireTransaction(
  updateId: string,
  offset: number,
  synchronizerId: string,
  recordTime: string,
  overrides: Record<string, unknown> = {},
) {
  return { updateId, effectiveAt: recordTime, events: [], offset, synchronizerId, recordTime, ...overrides };
}
