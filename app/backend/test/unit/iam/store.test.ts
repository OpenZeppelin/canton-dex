import { describe, expect, it } from 'vitest';
import { findOrCreateAccount } from '../../../src/iam/store.js';
import { hasDatabase, useOnboardingApp } from '../onboarding/harness.js';

describe.skipIf(!hasDatabase)('accounts', () => {
  const app = useOnboardingApp();

  it('creates one account for concurrent first requests and then reads it unchanged', async () => {
    const create = (name: string) => findOrCreateAccount(app.db, 'issuer', 'account-subject', name);
    const first = await Promise.all([create('First'), create('Second')]);
    expect(first[1]).toEqual(first[0]);
    expect(await create('Renamed')).toEqual(first[0]);
    expect(first[0]).toMatchObject({ subject: 'account-subject', role: 'TRADER' });
  });
});
