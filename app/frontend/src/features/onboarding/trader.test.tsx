import type { OnboardingStatus } from '@canton-dex/client';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { createBalanceForTest, createPoolForTest } from '../../test/client';
import { applied, clickButton, clientForTest, createOnboardingIn, renderTrader } from '../../test/onboarding';

interface StatusView {
  /** The line that screen readers get for the step the trader is on. */
  step: string;
  review: RegExp;
  message?: string;
  offersWallet?: true;
  retry?: string;
  updatesPaused?: true;
}

const approvedReview = /Application approved\./;
const awaitingReview = /Waiting for the venue operator/;

// Every status must be listed: adding one to the API fails this file until its screen is decided.
const views: Record<Exclude<OnboardingStatus, 'COMPLETED'>, StatusView> = {
  AWAITING_REVIEW_AND_PARTY: { step: 'Venue review: current', review: awaitingReview },
  AWAITING_REVIEW: { step: 'Venue review: current', review: awaitingReview },
  REJECTED: {
    step: 'Application rejected: stopped',
    review: /Application rejected by the venue\./,
    updatesPaused: true,
  },
  AWAITING_PARTY: { step: 'Choose a party: current', review: approvedReview, offersWallet: true },
  PARTY_SUBMITTING: {
    step: 'Registering party: current',
    review: approvedReview,
    message: 'Waiting for the participant to confirm your signed registration.',
  },
  PARTY_REJECTED: {
    step: 'Prepare registration again: current',
    review: approvedReview,
    message: 'The participant rejected the registration. Prepare a new request with your wallet.',
    offersWallet: true,
  },
  PARTY_CONFLICT: {
    step: 'Choose another party: current',
    review: approvedReview,
    offersWallet: true,
  },
  PARTY_UNRESOLVED: {
    step: 'Confirming party: current',
    review: approvedReview,
    message: 'Your signature is saved. You can check for confirmation or retry the same signed registration.',
    retry: 'Retry signed registration',
  },
  LEDGER_PENDING: {
    step: 'Confirm access: current',
    review: approvedReview,
    message: 'Your party is verified. Pool access is pending.',
    retry: 'Retry pool access',
  },
  LEDGER_SUBMITTING: {
    step: 'Confirm access: current',
    review: approvedReview,
    message: 'Waiting for Canton to confirm your pool access.',
  },
  LEDGER_UNRESOLVED: {
    step: 'Confirming access: current',
    review: approvedReview,
    message: 'Canton has not confirmed your pool access yet.',
    retry: 'Retry pool access',
  },
};
/** Each balance card's name, the identity on hover and whether the name shows the LP badge. */
const listBalanceNames = () =>
  within(screen.getByRole('region', { name: 'Balances' }))
    .getAllByRole('heading', { level: 3 })
    .map((heading) => [heading.textContent, heading.title, within(heading).queryByText('LP') !== null]);

const allMessages = Object.values(views).flatMap((view) => (view.message ? [view.message] : []));
const retryLabels = ['Retry signed registration', 'Retry pool access'];

describe('the trader screen for each onboarding status', () => {
  it.each(Object.entries(views))('%s', async (status, view) => {
    const client = clientForTest();
    vi.spyOn(client.onboarding, 'loadOwnOnboarding').mockResolvedValue(createOnboardingIn(status as OnboardingStatus));
    renderTrader(client);
    await screen.findByText(view.step);
    expect(screen.getByRole('heading', { name: 'Trader onboarding' })).toBeDefined();
    expect(screen.getByText(view.review)).toBeDefined();
    expect(allMessages.filter((message) => screen.queryByText(message) !== null)).toEqual(
      view.message ? [view.message] : [],
    );
    expect(retryLabels.filter((label) => screen.queryByRole('button', { name: label }) !== null)).toEqual(
      view.retry ? [view.retry] : [],
    );
    expect(screen.queryByRole('button', { name: 'Create a new party' }) !== null).toBe(view.offersWallet === true);
    expect(screen.queryByRole('button', { name: 'Use an existing party' }) !== null).toBe(view.offersWallet === true);
    expect(screen.queryByRole('button', { name: 'Check for updates' }) !== null).toBe(view.updatesPaused !== true);
    expect(screen.queryByRole('alert') !== null).toBe(status === 'PARTY_CONFLICT');
    // The registration panel needs a connected wallet, and the application cannot be sent twice.
    expect(screen.queryByRole('heading', { name: 'Register your party' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Submit application' })).toBeNull();
    expect(screen.getByText('Patagonia Markets')).toBeDefined();
  });

  it('COMPLETED', async () => {
    const client = clientForTest();
    vi.spyOn(client.onboarding, 'loadOwnOnboarding').mockResolvedValue(createOnboardingIn('COMPLETED'));
    const balance = { ...createBalanceForTest('LP-dCBTC-cUSDC', '12450.5'), locked: '500' };
    client.faucet.listBalances.mockResolvedValue([balance]);
    renderTrader(client);
    await screen.findByRole('heading', { level: 3, name: 'LP-dCBTC-cUSDC' });
    expect(screen.getByRole('heading', { level: 2, name: 'Balances' })).toBeDefined();
    expect(screen.getByText('12,450.5')).toBeDefined();
    expect(screen.getByText('500')).toBeDefined();
    expect(screen.getAllByRole('button').map(({ textContent }) => textContent)).toEqual(['Refresh balances']);
    expect(screen.queryByRole('heading', { name: 'Trader onboarding' })).toBeNull();
    expect(client.faucet.listBalances).toHaveBeenCalledOnce();
    const options = client.faucet.listBalances.mock.calls[0]?.[0];
    expect(Object.keys(options ?? {})).toEqual(['signal']);
    expect(options?.signal).toBeInstanceOf(AbortSignal);

    client.faucet.listBalances.mockRejectedValueOnce(new Error('Balances unavailable'));
    await clickButton('Refresh balances');
    await screen.findByText(/Balances unavailable/);
    expect(screen.queryByText('12,450.5')).toBeNull();
    await clickButton('Try again');
    await screen.findByText('12,450.5');
  });

  it('names an LP token by its pool with an LP badge, apart from tokens of another admin or name', async () => {
    const client = clientForTest();
    vi.spyOn(client.onboarding, 'loadOwnOnboarding').mockResolvedValue(createOnboardingIn('COMPLETED'));
    const pool = createPoolForTest('dex-local-1:dCBTC-cUSDC', 'dCBTC');
    client.pools.listPools.mockResolvedValue([pool]);
    client.faucet.listBalances.mockResolvedValue([
      createBalanceForTest(pool.lpSymbol, '3'),
      createBalanceForTest('dCBTC', '1'),
      { ...createBalanceForTest(pool.lpSymbol, '2'), admin: 'other' },
      { ...createBalanceForTest('dCBTC/cUSDC LP', '4'), admin: 'other' },
      createBalanceForTest('cUSDC', '5'),
    ]);
    renderTrader(client);
    await screen.findByRole('heading', { level: 3, name: 'dCBTC/cUSDC LP token' });
    expect(listBalanceNames()).toEqual([
      ['cUSDC', 'cUSDC · dvv', false],
      ['dCBTC', 'dCBTC · dvv', false],
      ['dCBTC/cUSDC LP', 'dCBTC/cUSDC LP · other', false],
      ['lp:dex-local-1:dCBTC-cUSDC', 'lp:dex-local-1:dCBTC-cUSDC · other', false],
      ['dCBTC/cUSDC LP token', 'lp:dex-local-1:dCBTC-cUSDC · dvv', true],
    ]);
  });

  it('keeps the instrument ID of an LP token that more than one pool lists, after the other tokens', async () => {
    const client = clientForTest();
    vi.spyOn(client.onboarding, 'loadOwnOnboarding').mockResolvedValue(createOnboardingIn('COMPLETED'));
    const pool = createPoolForTest('dex-local-1:dCBTC-cUSDC', 'dCBTC');
    const alias = { ...createPoolForTest('dex-local-9:dCBTC-cUSDC', 'dCBTC'), lpSymbol: pool.lpSymbol };
    const gold = createPoolForTest('dex-local-2:deXAU-cUSDC', 'deXAU');
    client.pools.listPools.mockResolvedValue([pool, alias, gold]);
    client.faucet.listBalances.mockResolvedValue([
      createBalanceForTest(pool.lpSymbol, '3'),
      createBalanceForTest(gold.lpSymbol, '4'),
      createBalanceForTest('cUSDC', '5'),
    ]);
    renderTrader(client);
    await screen.findByRole('heading', { level: 3, name: 'deXAU/cUSDC LP token' });
    expect(listBalanceNames()).toEqual([
      ['cUSDC', 'cUSDC · dvv', false],
      ['deXAU/cUSDC LP token', 'lp:dex-local-2:deXAU-cUSDC · dvv', true],
      ['lp:dex-local-1:dCBTC-cUSDC', 'lp:dex-local-1:dCBTC-cUSDC · dvv', false],
    ]);
  });

  it('offers another party after a conflict and can show a reopened venue review', async () => {
    const client = clientForTest();
    vi.spyOn(client.onboarding, 'loadOwnOnboarding')
      .mockResolvedValueOnce(createOnboardingIn('PARTY_CONFLICT'))
      .mockResolvedValue(createOnboardingIn('AWAITING_REVIEW_AND_PARTY'));
    renderTrader(client);
    expect((await screen.findByRole('alert')).textContent).toBe(
      'The DEX couldn’t link this party to your account. Choose another party.',
    );
    expect(screen.getByText('2 pools approved.')).toBeDefined();
    await clickButton('Check for updates');
    await screen.findByText('Waiting for the venue operator to review your application.');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it.each([
    [
      'REJECTED',
      ['Details sent: complete', 'Application rejected: stopped', 'Choose a party: pending', 'Confirm access: pending'],
    ],
    [
      'PARTY_CONFLICT',
      [
        'Details sent: complete',
        'Venue approved: complete',
        'Choose another party: current',
        'Confirm access: pending',
      ],
    ],
    [
      'AWAITING_REVIEW',
      ['Details sent: complete', 'Venue review: current', 'Party verified: complete', 'Confirm access: pending'],
    ],
    [
      'LEDGER_UNRESOLVED',
      ['Details sent: complete', 'Venue approved: complete', 'Party verified: complete', 'Confirming access: current'],
    ],
  ] as const)('lists the four journey steps for %s', async (status, steps) => {
    const client = clientForTest();
    vi.spyOn(client.onboarding, 'loadOwnOnboarding').mockResolvedValue(createOnboardingIn(status));
    renderTrader(client);
    const list = await screen.findByRole('list', { name: 'Onboarding steps' });
    expect(Array.from(list.children, (item) => item.textContent)).toEqual(steps);
    expect(list.querySelectorAll('[aria-current="step"]')).toHaveLength(
      steps.some((step) => step.endsWith('current')) ? 1 : 0,
    );
  });

  it('shows the first step before the trader has applied', async () => {
    const client = clientForTest();
    vi.spyOn(client.onboarding, 'loadOwnOnboarding').mockResolvedValue(null);
    renderTrader(client);
    await screen.findByText('Your details: current');
    expect(screen.getByRole('button', { name: 'Submit application' })).toBeDefined();
    expect(screen.queryByRole('heading', { name: 'Venue review' })).toBeNull();
  });
});

describe('loading and retrying', () => {
  it('shows a loading line, then the failure with a retry that loads the application', async () => {
    const client = clientForTest();
    const loadOwnOnboarding = vi
      .spyOn(client.onboarding, 'loadOwnOnboarding')
      .mockRejectedValueOnce(new Error('API unavailable'))
      .mockResolvedValue(createOnboardingIn('AWAITING_PARTY'));
    renderTrader(client);
    expect(screen.getByRole('status').textContent).toBe('Loading your application…');
    await screen.findByText(/API unavailable/);
    expect(screen.queryByRole('status')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Submit application' })).toBeNull();
    await clickButton('Try again');
    await screen.findByText('Choose a party: current');
    expect(loadOwnOnboarding).toHaveBeenCalledTimes(2);
  });

  it('only offers signed registration retry for a saved preparation', async () => {
    const client = clientForTest();
    const onboarding = createOnboardingIn('PARTY_UNRESOLVED');
    vi.spyOn(client.onboarding, 'loadOwnOnboarding').mockResolvedValue({ ...onboarding, party: null });
    renderTrader(client);
    await screen.findByText('Confirming party: current');
    expect(screen.queryByRole('button', { name: /^Retry / })).toBeNull();
  });

  it.each(['PARTY_UNRESOLVED', 'LEDGER_PENDING', 'LEDGER_UNRESOLVED'] as const)(
    'retries %s without requesting a new signature',
    async (status) => {
      const client = clientForTest();
      const request = createOnboardingIn(status);
      const onboarding = status === 'PARTY_UNRESOLVED' ? request : { ...request, party: null };
      const loadOwnOnboarding = vi.spyOn(client.onboarding, 'loadOwnOnboarding').mockResolvedValue(onboarding);
      const submitParty = vi.spyOn(client.onboarding, 'submitParty').mockResolvedValue(onboarding);
      const retryIssuance = vi.spyOn(client.onboarding, 'retryIssuance').mockResolvedValue(onboarding);
      renderTrader(client);
      await clickButton(/^Retry /);
      await waitFor(() => {
        expect(loadOwnOnboarding).toHaveBeenCalledTimes(2);
      });
      if (status === 'PARTY_UNRESOLVED') {
        expect(submitParty).toHaveBeenCalledExactlyOnceWith(applied.id, { preparationId: 'prep' });
        expect(retryIssuance).not.toHaveBeenCalled();
      } else {
        expect(retryIssuance).toHaveBeenCalledExactlyOnceWith(applied.id);
        expect(submitParty).not.toHaveBeenCalled();
      }
    },
  );

  it('shows a failed retry, reloads the application and allows another attempt', async () => {
    const client = clientForTest();
    const onboarding = createOnboardingIn('LEDGER_UNRESOLVED');
    const loadOwnOnboarding = vi.spyOn(client.onboarding, 'loadOwnOnboarding').mockResolvedValue(onboarding);
    const retryIssuance = vi
      .spyOn(client.onboarding, 'retryIssuance')
      .mockRejectedValueOnce(new Error('HTTP 503: The reviewing operator is unavailable'))
      .mockResolvedValue(createOnboardingIn('COMPLETED'));
    renderTrader(client);
    await clickButton('Retry pool access');
    await screen.findByText(/The reviewing operator is unavailable/);
    await waitFor(() => {
      expect(loadOwnOnboarding).toHaveBeenCalledTimes(2);
    });
    loadOwnOnboarding.mockResolvedValue(createOnboardingIn('COMPLETED'));
    await clickButton('Retry pool access');
    await screen.findByRole('heading', { name: 'Balances' });
    expect(retryIssuance).toHaveBeenCalledTimes(2);
  });

  it('sends one retry for a double click', async () => {
    const client = clientForTest();
    const onboarding = createOnboardingIn('PARTY_UNRESOLVED');
    vi.spyOn(client.onboarding, 'loadOwnOnboarding').mockResolvedValue(onboarding);
    let finish!: () => void;
    const submitParty = vi.spyOn(client.onboarding, 'submitParty').mockReturnValue(
      new Promise((resolve) => {
        finish = () => {
          resolve(onboarding);
        };
      }),
    );
    renderTrader(client);
    const retry = await screen.findByRole('button', { name: 'Retry signed registration' });
    fireEvent.click(retry);
    fireEvent.click(retry);
    await waitFor(() => {
      expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Retry signed registration' }).disabled).toBe(true);
    });
    finish();
    await waitFor(() => {
      expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Retry signed registration' }).disabled).toBe(false);
    });
    expect(submitParty).toHaveBeenCalledOnce();
  });

  it('reads the application again on request', async () => {
    const client = clientForTest();
    const loadOwnOnboarding = vi
      .spyOn(client.onboarding, 'loadOwnOnboarding')
      .mockResolvedValueOnce(createOnboardingIn('AWAITING_REVIEW_AND_PARTY'))
      .mockResolvedValue(createOnboardingIn('AWAITING_PARTY'));
    renderTrader(client);
    await clickButton('Check for updates');
    await screen.findByText('Choose a party: current');
    expect(loadOwnOnboarding).toHaveBeenCalledTimes(2);
  });
});

describe('the application form', () => {
  async function openForm() {
    const client = clientForTest();
    vi.spyOn(client.onboarding, 'loadOwnOnboarding').mockResolvedValue(null);
    const submit = vi.spyOn(client.onboarding, 'submitApplication').mockResolvedValue(applied);
    renderTrader(client);
    const button = await screen.findByRole('button', { name: 'Submit application' });
    const fill = (name: string, value: string) => {
      fireEvent.change(screen.getByRole('textbox', { name }), { target: { value } });
    };
    return { client, submit, button, fill };
  }

  it.each([
    ['a blank legal name', '   ', 'AR', true, 'Legal name is required'],
    ['a legal name of 121 characters', 'x'.repeat(121), 'AR', true, 'Legal name must be at most 120 characters'],
    ['a three-letter country', 'Acme', 'ARG', true, 'Use a two-letter ISO country code'],
    ['a country with a digit', 'Acme', 'A1', true, 'Use a two-letter ISO country code'],
    ['no country', 'Acme', '', true, 'Use a two-letter ISO country code'],
    ['no document', 'Acme', 'AR', false, 'Choose at least one supporting document'],
  ])('refuses %s', async (_name, legalName, country, chooseDocument, message) => {
    const { submit, button, fill } = await openForm();
    fill('Legal name', legalName);
    fill('Country of incorporation', country);
    if (chooseDocument) fireEvent.click(screen.getByRole('checkbox', { name: 'passport.pdf' }));
    fireEvent.click(button);
    await screen.findByText(new RegExp(message));
    expect(submit).not.toHaveBeenCalled();
  });

  it('accepts a legal name of exactly 120 characters and upper-cases the country', async () => {
    const { submit, button, fill } = await openForm();
    fill('Legal name', 'x'.repeat(120));
    fill('Country of incorporation', 'pt');
    fireEvent.click(screen.getByRole('checkbox', { name: 'utility-bill.pdf' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'source-of-funds.pdf' }));
    expect(screen.getByText('2 documents selected')).toBeDefined();
    fireEvent.click(button);
    await waitFor(() => {
      expect(submit).toHaveBeenCalledOnce();
    });
    const [application] = submit.mock.calls[0] ?? [];
    expect(application).toMatchObject({ legalName: 'x'.repeat(120), countryCode: 'PT' });
    expect(application?.documents.map(({ category, fileName, simulated }) => [category, fileName, simulated])).toEqual([
      ['ADDRESS', 'utility-bill.pdf', true],
      ['OTHER', 'source-of-funds.pdf', true],
    ]);
    expect(new Set(application?.documents.map((document) => document.id)).size).toBe(2);
  });

  it('counts documents as they are chosen and removed', async () => {
    await openForm();
    const passport = screen.getByRole('checkbox', { name: 'passport.pdf' });
    expect(screen.getByText('0 documents selected')).toBeDefined();
    fireEvent.click(passport);
    expect(screen.getByText('1 document selected')).toBeDefined();
    fireEvent.click(passport);
    expect(screen.getByText('0 documents selected')).toBeDefined();
    await screen.findByText('Choose at least one supporting document');
  });

  it('keeps the form and shows the reason when the venue refuses the application', async () => {
    const { submit, button, fill } = await openForm();
    submit.mockRejectedValueOnce(new Error('HTTP 409: An onboarding already exists for this account'));
    fill('Legal name', 'Acme');
    fill('Country of incorporation', 'AR');
    fireEvent.click(screen.getByRole('checkbox', { name: 'passport.pdf' }));
    fireEvent.click(button);
    await screen.findByText(/An onboarding already exists for this account/);
    expect(screen.getByRole<HTMLInputElement>('textbox', { name: 'Legal name' }).value).toBe('Acme');
    fireEvent.click(button);
    await waitFor(() => {
      expect(submit).toHaveBeenCalledTimes(2);
    });
  });
});
