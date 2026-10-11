import { act, render, screen, waitFor, within } from '@testing-library/react';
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
    status: 'AWAITING_REVIEW',
    review: null,
    ledgerSteps: [],
    application: { legalName: 'Alpha Trading', countryCode: 'PT', documents: [], documentReferences: [] },
    createdAt: '2026-09-18T07:00:00Z',
  }),
  onboarded({
    id: 'newer',
    status: 'AWAITING_REVIEW',
    review: null,
    ledgerSteps: [],
    application: { legalName: 'Beta Trading', countryCode: 'US', documents: [], documentReferences: [] },
    createdAt: '2026-09-19T07:00:00Z',
  }),
];

async function renderQueue(requests = REQUESTS) {
  const onOpen = vi.fn();
  const user = userEvent.setup();
  const client = testClient({ admin: { listOnboardings: () => Promise.resolve([...requests]) } });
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

    for (const cell of within(firstRow as HTMLElement)
      .getAllByRole('cell')
      .slice(1)) {
      await user.click(cell);
    }
    expect(onOpen.mock.calls).toEqual([['older'], ['older'], ['older']]);
  });
});

describe('onboarding request tabs', () => {
  function request(status: Onboarding['status']): Onboarding {
    const reviewed = status !== 'AWAITING_REVIEW' && status !== 'AWAITING_REVIEW_AND_PARTY';
    return onboarded({
      id: status,
      status,
      application: { legalName: status, countryCode: 'US', documents: [], documentReferences: [] },
      review: !reviewed
        ? null
        : status === 'REJECTED'
          ? { ...onboarded().review!, decision: 'REJECTED', approvedPoolIds: [], partyHint: null }
          : onboarded().review,
      party: ['AWAITING_REVIEW_AND_PARTY', 'AWAITING_PARTY'].includes(status) ? null : onboarded().party,
    });
  }

  const awaiting: Onboarding['status'][] = ['AWAITING_REVIEW_AND_PARTY', 'AWAITING_REVIEW'];
  const accepted: Onboarding['status'][] = [
    'AWAITING_PARTY',
    'PARTY_SUBMITTING',
    'PARTY_UNRESOLVED',
    'PARTY_CONFLICT',
    'LEDGER_PENDING',
    'LEDGER_SUBMITTING',
    'LEDGER_UNRESOLVED',
  ];
  const final: Onboarding['status'][] = ['COMPLETED', 'REJECTED'];

  it('shows unreviewed requests in the active tabs and keeps accepted registration and ledger work in History', async () => {
    const { user } = await renderQueue([...awaiting, ...accepted, ...final].map(request));
    for (const status of awaiting) expect(screen.getByRole('button', { name: status })).toBeInTheDocument();
    for (const status of [...accepted, ...final])
      expect(screen.queryByRole('button', { name: status })).not.toBeInTheDocument();

    await user.click(screen.getByRole('tab', { name: 'Awaiting review' }));
    expect(screen.getByRole('button', { name: 'AWAITING_REVIEW' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'AWAITING_REVIEW_AND_PARTY' })).toBeInTheDocument();
    expect(screen.getByText('2 awaiting review · 11 applications')).toBeInTheDocument();
    for (const status of [...accepted, ...final])
      expect(screen.queryByRole('button', { name: status })).not.toBeInTheDocument();

    await user.click(screen.getByRole('tab', { name: 'History' }));
    for (const status of [...accepted, ...final])
      expect(screen.getByRole('button', { name: status })).toBeInTheDocument();
    for (const status of awaiting) expect(screen.queryByRole('button', { name: status })).not.toBeInTheDocument();
  });

  it('moves an accepted request to History immediately and keeps following ledger confirmation there', async () => {
    const requests = [request('AWAITING_REVIEW_AND_PARTY')];
    const { user } = await renderQueue(requests);
    await user.click(screen.getByRole('tab', { name: 'Awaiting review' }));

    requests[0] = request('AWAITING_PARTY');
    act(() => document.dispatchEvent(new Event('visibilitychange')));
    await screen.findByText('No requests awaiting review');
    expect(screen.getByRole('tab', { name: 'Awaiting review' })).toHaveAttribute('aria-selected', 'true');
    await user.click(screen.getByRole('tab', { name: 'History' }));
    expect(screen.getByRole('button', { name: 'AWAITING_PARTY' })).toBeInTheDocument();

    requests[0] = request('LEDGER_PENDING');
    act(() => document.dispatchEvent(new Event('visibilitychange')));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'AWAITING_PARTY' })).not.toBeInTheDocument());
    expect(screen.getByRole('button', { name: 'LEDGER_PENDING' })).toBeInTheDocument();

    requests[0] = request('COMPLETED');
    act(() => document.dispatchEvent(new Event('visibilitychange')));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'LEDGER_PENDING' })).not.toBeInTheDocument());
    expect(screen.getByRole('button', { name: 'COMPLETED' })).toBeInTheDocument();
  });

  it('applies applicant search inside each tab without resetting the search on a tab change', async () => {
    const { user } = await renderQueue([request('AWAITING_REVIEW'), request('COMPLETED')]);
    await user.type(screen.getByRole('textbox', { name: 'Search onboarding requests' }), 'complete');
    expect(screen.getByText('No matching applications')).toBeInTheDocument();
    await user.click(screen.getByRole('tab', { name: 'History' }));
    expect(screen.getByRole('button', { name: 'COMPLETED' })).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'Search onboarding requests' })).toHaveValue('complete');
    await user.click(screen.getByRole('tab', { name: 'Awaiting review' }));
    await user.click(screen.getByRole('button', { name: 'Clear search' }));
    expect(screen.getByRole('tab', { name: 'Awaiting review' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('button', { name: 'AWAITING_REVIEW' })).toBeInTheDocument();
  });

  it('describes an empty tab without offering a search reset when no search was entered', async () => {
    const { user } = await renderQueue([request('AWAITING_REVIEW')]);
    await user.click(screen.getByRole('tab', { name: 'History' }));
    expect(screen.getByText('No request history yet')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Clear search' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Clear filters' })).not.toBeInTheDocument();
  });
});
