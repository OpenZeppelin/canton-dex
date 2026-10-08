import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { DexProvider } from '../app/runtime';
import { OperatorOnboardingList } from '../features/onboarding/OperatorOnboardingList';
import type { Onboarding } from '../lib/api/types';
import { keycloakSession, testClient } from './clients';
import { onboarded, OPERATOR } from './venue-fixtures';

const REQUESTS: Onboarding[] = [
  onboarded({
    id: 'older',
    application: { legalName: 'Alpha Trading', countryCode: 'PT', documents: [], documentReferences: [] },
    createdAt: '2026-09-18T07:00:00Z',
  }),
  onboarded({
    id: 'newer',
    application: { legalName: 'Beta Trading', countryCode: 'US', documents: [], documentReferences: [] },
    createdAt: '2026-09-19T07:00:00Z',
  }),
];

async function renderQueue() {
  const onOpen = vi.fn();
  const user = userEvent.setup();
  const client = testClient({ admin: { listOnboardings: () => Promise.resolve(REQUESTS) } });
  render(
    <DexProvider client={client} session={keycloakSession(OPERATOR)}>
      <OperatorOnboardingList onOpen={onOpen} />
    </DexProvider>,
  );
  await screen.findByRole('table', { name: 'Onboarding requests' });
  return { user, onOpen };
}

describe('opening an onboarding request', () => {
  it('opens the matching request from any noninteractive cell or row padding', async () => {
    const { user, onOpen } = await renderQueue();
    const row = screen.getByRole('button', { name: 'Beta Trading' }).closest('tr')!;
    const cells = within(row).getAllByRole('cell');

    // Cell padding, country, submitted date and status lead to the same review.
    for (const cell of cells) await user.click(cell);
    await user.click(row);

    expect(onOpen.mock.calls).toEqual([['newer'], ['newer'], ['newer'], ['newer'], ['newer']]);
  });

  it('opens once from the applicant button', async () => {
    const { user, onOpen } = await renderQueue();
    await user.click(screen.getByRole('button', { name: 'Beta Trading' }));

    expect(onOpen).toHaveBeenCalledExactlyOnceWith('newer');
  });

  it('preserves native keyboard activation and table semantics', async () => {
    const { user, onOpen } = await renderQueue();
    const applicant = screen.getByRole('button', { name: 'Beta Trading' });
    const row = applicant.closest('tr')!;

    // The filters and sortable headings lead to a native applicant button.
    for (let index = 0; index < 12 && document.activeElement !== applicant; index += 1) await user.tab();
    expect(applicant).toHaveFocus();
    expect(row).not.toHaveAttribute('role');
    expect(row).not.toHaveAttribute('tabindex');

    await user.keyboard('{Enter}');
    await user.keyboard(' ');
    expect(onOpen.mock.calls).toEqual([['newer'], ['newer']]);
  });

  it('sorts without opening a request, then opens the reordered row by identity', async () => {
    const { user, onOpen } = await renderQueue();
    await user.click(screen.getByRole('button', { name: 'Applicant, sort ascending' }));

    expect(onOpen).not.toHaveBeenCalled();
    const table = screen.getByRole('table', { name: 'Onboarding requests' });
    const [firstRow] = table.querySelectorAll('tbody tr');
    expect(within(firstRow as HTMLElement).getByRole('button', { name: 'Alpha Trading' })).toBeInTheDocument();

    for (const cell of within(firstRow as HTMLElement).getAllByRole('cell').slice(1)) {
      await user.click(cell);
    }
    expect(onOpen.mock.calls).toEqual([['older'], ['older'], ['older']]);
  });
});
