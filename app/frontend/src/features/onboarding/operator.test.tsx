import type { DexClient, Onboarding } from '@canton-dex/client';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { reviewablePools } from '../../test/client';
import { applied, clickButton, clientForTest, createOnboardingIn, signer } from '../../test/onboarding';
import { OperatorOnboarding } from './OperatorOnboarding';

function setup(applications: Onboarding[] = [applied]) {
  const client: DexClient = clientForTest();
  const list = vi.spyOn(client.admin, 'listOnboardings').mockResolvedValue(applications);
  const listPools = vi.spyOn(client.pools, 'listPools').mockResolvedValue(reviewablePools);
  const review = vi.spyOn(client.admin, 'reviewOnboarding').mockResolvedValue(createOnboardingIn('AWAITING_PARTY'));
  render(<OperatorOnboarding client={client} />);
  return { client, list, listPools, review };
}

/** A time as the tables and the operator's application details show it: the date, then the time below it. */
function formatDateLines(time: string) {
  const date = new Date(time);
  return (
    date.toLocaleDateString(undefined, { dateStyle: 'medium' }) +
    date.toLocaleTimeString(undefined, { timeStyle: 'short' })
  );
}

async function openApplication(name = applied.application.legalName) {
  await clickButton(name);
  await screen.findByRole('heading', { name: 'Review this application' });
}

describe('the list of applications', () => {
  it('shows a loading line and then an empty list', async () => {
    setup([]);
    expect(screen.getByRole('status').textContent).toBe('Loading onboardings…');
    await screen.findByText('No applications yet.');
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('shows a failure with a retry that loads the list', async () => {
    const client = clientForTest();
    const list = vi
      .spyOn(client.admin, 'listOnboardings')
      .mockRejectedValueOnce(new Error('HTTP 403: This account cannot perform that operation'))
      .mockResolvedValue([applied]);
    render(<OperatorOnboarding client={client} />);
    await screen.findByText(/This account cannot perform that operation/);
    expect(screen.queryByRole('status')).toBeNull();
    await clickButton('Try again');
    await screen.findByRole('button', { name: applied.application.legalName });
    expect(list).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['AWAITING_REVIEW_AND_PARTY', 'Pending review', 'warning'],
    ['AWAITING_PARTY', 'Approved', 'success'],
    ['COMPLETED', 'Approved', 'success'],
    ['REJECTED', 'Rejected', 'danger'],
  ] as const)('labels an application in %s as %s with a %s badge', async (status, label, tone) => {
    setup([createOnboardingIn(status)]);
    const row = (await screen.findByRole('button', { name: applied.application.legalName })).closest('tr');
    expect(row).not.toBeNull();
    expect(within(row as HTMLElement).getAllByRole('cell').map(({ textContent }) => textContent)).toEqual([
      applied.application.legalName,
      'AR',
      formatDateLines(applied.createdAt),
      label,
      '',
    ]);
    expect(within(row as HTMLElement).getByText(label).className).toContain(`request-table-badge-${tone}`);
  });

  it('opens an application below the way back to the list and returns to the list', async () => {
    const other = {
      ...applied,
      id: 'application-2',
      application: { ...applied.application, legalName: 'Andes Capital' },
    };
    setup([applied, other]);
    await openApplication('Andes Capital');
    const back = screen.getByRole('button', { name: 'All onboardings' });
    const title = screen.getByRole('heading', { level: 1 });
    expect(screen.getAllByRole('heading', { level: 1 })).toEqual([title]);
    expect(title.textContent).toBe('Andes Capital');
    expect(back.compareDocumentPosition(title) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(within(title.parentElement as HTMLElement).getByText('Pending review')).toBeDefined();
    const submitted = screen.getByText('Submitted').nextElementSibling;
    expect(submitted?.textContent).toBe(formatDateLines(applied.createdAt));
    expect(submitted?.querySelector('time')?.dateTime).toBe(new Date(applied.createdAt).toISOString());
    expect(screen.queryByRole('button', { name: applied.application.legalName })).toBeNull();
    expect(screen.getByText('passport.pdf')).toBeDefined();
    await clickButton('All onboardings');
    expect(screen.getByRole('heading', { name: 'Onboardings' })).toBeDefined();
    expect(screen.getByRole('button', { name: applied.application.legalName })).toBeDefined();
    expect(screen.queryByRole('button', { name: 'All onboardings' })).toBeNull();
  });

  it('opens an application from a click on its row, as a request table does', async () => {
    setup();
    const row = (await screen.findByRole('button', { name: applied.application.legalName })).closest('tr');
    fireEvent.click(within(row as HTMLElement).getByText('AR'));
    await screen.findByRole('heading', { name: 'Review this application' });
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe(applied.application.legalName);
  });

  it('shows the saved decision instead of the review controls', async () => {
    const { listPools } = setup([createOnboardingIn('AWAITING_PARTY')]);
    await clickButton(applied.application.legalName);
    await screen.findByRole('heading', { name: 'Venue decision' });
    expect(screen.getByText('Approved').className).toContain('request-table-badge-success');
    expect(screen.getByText('Application approved.')).toBeDefined();
    expect(screen.getByText('2 pools approved.')).toBeDefined();
    expect(screen.queryByRole('button', { name: /Accept with/ })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Reject' })).toBeNull();
    expect(listPools).not.toHaveBeenCalled();
  });

  it.each([
    ['no party before the trader verifies one', createOnboardingIn('AWAITING_PARTY'), 'None yet'],
    ['a party registered with the Snap', createOnboardingIn('COMPLETED'), `dex_patagonia::${signer.fingerprint}`],
    [
      'a party linked from a wallet',
      { ...createOnboardingIn('AWAITING_PARTY'), status: 'COMPLETED', verifiedPartyId: 'alice::1220ab' },
      'alice::1220ab',
    ],
  ] as const)('shows %s', async (_, onboarding, party) => {
    setup([onboarding]);
    await clickButton(applied.application.legalName);
    expect((await screen.findByText('Verified party')).nextElementSibling?.textContent).toBe(party);
  });
});

describe('sorting the list of applications', () => {
  const patagonia: Onboarding = { ...applied, createdAt: '2026-12-10T12:00:00Z' };
  const andes: Onboarding = {
    ...createOnboardingIn('REJECTED'),
    id: 'application-2',
    application: { ...applied.application, legalName: 'Andes Capital', countryCode: 'UY' },
    createdAt: '2026-12-09T12:00:00Z',
  };
  const lago: Onboarding = {
    ...createOnboardingIn('AWAITING_PARTY'),
    id: 'application-3',
    application: { ...applied.application, legalName: 'Lago Markets', countryCode: 'CL' },
    createdAt: '2026-12-11T12:00:00Z',
  };

  function listApplicantNames() {
    const [, ...rows] = within(screen.getByRole('table', { name: 'Onboardings' })).getAllByRole('row');
    return rows.map((row) => within(row).getAllByRole('cell')[0]?.textContent);
  }

  it.each([
    ['Applicant', ['Andes Capital', 'Lago Markets', 'Patagonia Markets']],
    ['Country', ['Patagonia Markets', 'Lago Markets', 'Andes Capital']],
    ['Submitted', ['Andes Capital', 'Patagonia Markets', 'Lago Markets']],
    ['Review', ['Lago Markets', 'Patagonia Markets', 'Andes Capital']],
  ])('sorts by %s ascending on the first click and descending on the second', async (column, ascending) => {
    setup([patagonia, andes, lago]);
    await screen.findByRole('button', { name: patagonia.application.legalName });
    expect(listApplicantNames()).toEqual(['Patagonia Markets', 'Andes Capital', 'Lago Markets']);

    fireEvent.click(screen.getByRole('button', { name: `Sort by ${column}` }));
    expect(listApplicantNames()).toEqual(ascending);
    const header = screen.getByRole('button', { name: `Sort by ${column}, ascending` }).closest('th');
    expect(header?.getAttribute('aria-sort')).toBe('ascending');

    fireEvent.click(screen.getByRole('button', { name: `Sort by ${column}, ascending` }));
    expect(listApplicantNames()).toEqual(ascending.toReversed());
    expect(header?.getAttribute('aria-sort')).toBe('descending');
  });

  it('keeps the chosen order after the operator returns from an application', async () => {
    setup([patagonia, andes, lago]);
    await clickButton('Sort by Applicant');
    await openApplication(patagonia.application.legalName);
    await clickButton('All onboardings');
    expect(listApplicantNames()).toEqual(['Andes Capital', 'Lago Markets', 'Patagonia Markets']);
    expect(screen.getByRole('button', { name: 'Sort by Applicant, ascending' })).toBeDefined();
  });
});

describe('reviewing an application', () => {
  it('blocks approval of 21 pools and accepts the 20 remaining after one is removed', async () => {
    const { listPools, review } = setup();
    const available = Array.from({ length: 21 }, (_, index) => ({
      poolId: `pool-${String(index)}`,
      name: `Pool ${String(index)}`,
      baseSymbol: 'USD',
      quoteSymbol: 'EUR',
      baseAdmin: 'dvv',
      quoteAdmin: 'dvv',
      baseDecimals: 2,
      quoteDecimals: 2,
      spotPrice: null,
      hasPoolAccess: true,
      lpSymbol: `lp:pool-${String(index)}`,
      lpAdmin: 'dvv',
      reserves: null,
      paused: false,
    }));
    listPools.mockResolvedValue(available);
    await openApplication();
    const choices = await screen.findAllByRole('checkbox');
    for (const choice of choices) fireEvent.click(choice);
    await clickButton('Accept with 21 pools');
    expect((await screen.findByRole('alert')).textContent).toBe('Select up to 20 eligible pools.');
    expect(review).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('checkbox', { name: 'Pool 0' }));
    await clickButton('Accept with 20 pools');
    await waitFor(() => {
      expect(review).toHaveBeenCalledExactlyOnceWith(applied.id, {
        decision: 'APPROVED',
        approvedPoolIds: available.slice(1).map(({ poolId }) => poolId),
        partyHint: applied.suggestedPartyHint,
      });
    });
  });

  it('offers the suggested party name and requires a pool', async () => {
    const { review } = setup();
    await openApplication();
    await screen.findByRole('checkbox', { name: 'dCBTC/cUSDC' });
    expect(screen.getByRole<HTMLInputElement>('textbox', { name: 'Party name' }).value).toBe(
      applied.suggestedPartyHint,
    );
    expect(screen.queryByRole('alert')).toBeNull();
    await clickButton('Accept with 0 pools');
    expect((await screen.findByRole('alert')).textContent).toBe('Select at least one pool.');
    expect(review).not.toHaveBeenCalled();
  });

  it.each(['invalid-name', 'dex_', 'dex_Upper', 'DEX_acme', 'dex_' + 'a'.repeat(61), ''])(
    'refuses the party name %j',
    async (partyHint) => {
      const { review } = setup();
      await openApplication();
      fireEvent.click(await screen.findByRole('checkbox', { name: 'dCBTC/cUSDC' }));
      fireEvent.change(screen.getByRole('textbox', { name: 'Party name' }), { target: { value: partyHint } });
      await clickButton('Accept with 1 pool');
      await screen.findByText('Start with dex_ and use lowercase letters, digits or underscores.');
      expect(review).not.toHaveBeenCalled();
    },
  );

  it('trims the party name and approves the chosen pools only', async () => {
    const { review, list } = setup();
    await openApplication();
    const first = await screen.findByRole('checkbox', { name: 'dCBTC/cUSDC' });
    fireEvent.click(first);
    fireEvent.click(screen.getByRole('checkbox', { name: 'deXAU/cUSDC' }));
    fireEvent.click(first);
    fireEvent.change(screen.getByRole('textbox', { name: 'Party name' }), { target: { value: '  dex_acme_1  ' } });
    list.mockResolvedValue([createOnboardingIn('AWAITING_PARTY')]);
    await clickButton('Accept with 1 pool');
    await waitFor(() => {
      expect(review).toHaveBeenCalledExactlyOnceWith(applied.id, {
        decision: 'APPROVED',
        approvedPoolIds: ['p2'],
        partyHint: 'dex_acme_1',
      });
    });
    await screen.findByRole('heading', { name: 'Venue decision' });
  });

  it('shows why an approval failed and keeps the choices for another attempt', async () => {
    const { review } = setup();
    review.mockRejectedValueOnce(new Error('HTTP 400: Unknown or incompatible pool'));
    await openApplication();
    fireEvent.click(await screen.findByRole('checkbox', { name: 'dCBTC/cUSDC' }));
    await clickButton('Accept with 1 pool');
    await screen.findByText(/Unknown or incompatible pool/);
    expect(screen.getByRole('checkbox', { name: 'dCBTC/cUSDC' }).getAttribute('aria-checked')).toBe('true');
    await clickButton('Accept with 1 pool');
    await waitFor(() => {
      expect(review).toHaveBeenCalledTimes(2);
    });
  });

  it('shows a pool loading failure, blocks approval and retries', async () => {
    const { listPools } = setup();
    listPools
      .mockReset()
      .mockRejectedValueOnce(new Error('HTTP 503: Ledger unavailable'))
      .mockResolvedValue(reviewablePools);
    await openApplication();
    await screen.findByText(/Ledger unavailable/);
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Accept with 0 pools' }).disabled).toBe(true);
    // A rejection needs no pool, so it stays available.
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Reject' }).disabled).toBe(false);
    await clickButton('Try again');
    await screen.findByRole('checkbox', { name: 'dCBTC/cUSDC' });
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Accept with 0 pools' }).disabled).toBe(false);
  });

  it('blocks approval while the venue has no pool', async () => {
    const { listPools, review } = setup();
    listPools.mockResolvedValue([]);
    await openApplication();
    await screen.findByText('No eligible pools. Approval requires a pool managed by your venue.');
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Accept with 0 pools' }).disabled).toBe(true);
    expect(review).not.toHaveBeenCalled();
  });

  it('asks before rejecting and sends nothing when the operator keeps reviewing', async () => {
    const { review } = setup();
    await openApplication();
    await clickButton('Reject');
    const dialog = await screen.findByRole('dialog', { name: 'Reject this application?' });
    expect(within(dialog).getByText('This decision is final. The applicant will see the rejection.')).toBeDefined();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Keep reviewing' }));
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });
    expect(review).not.toHaveBeenCalled();
    expect(screen.getByRole('heading', { name: 'Review this application' })).toBeDefined();
  });

  it('rejects without pools or a party name, whatever was selected', async () => {
    const { review, list } = setup();
    await openApplication();
    fireEvent.click(await screen.findByRole('checkbox', { name: 'dCBTC/cUSDC' }));
    list.mockResolvedValue([createOnboardingIn('REJECTED')]);
    await clickButton('Reject');
    const dialog = await screen.findByRole('dialog', { name: 'Reject this application?' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Yes, reject' }));
    await waitFor(() => {
      expect(review).toHaveBeenCalledExactlyOnceWith(applied.id, {
        decision: 'REJECTED',
        approvedPoolIds: [],
        partyHint: null,
      });
    });
    await screen.findByText('Application rejected by the venue.');
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('keeps the confirmation open and explains a failed rejection', async () => {
    const { review } = setup();
    review.mockRejectedValueOnce(new Error('HTTP 409: This request already has a different review'));
    await openApplication();
    await clickButton('Reject');
    const dialog = await screen.findByRole('dialog', { name: 'Reject this application?' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Yes, reject' }));
    await within(dialog).findByText(/This request already has a different review/);
    expect(screen.getAllByText(/This request already has a different review/)).toHaveLength(1);
  });
});
