import { createDexClient, type Profile } from '@canton-dex/client';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { App } from './App';
import type { AuthAdapter, AuthState } from './auth/types';

const anonymous: AuthState = { status: 'anonymous', principal: null, error: null };

function signedIn(subject: string): AuthState {
  return {
    status: 'authenticated',
    principal: { issuer: 'https://login.example/realms/Dex', subject, username: subject },
    error: null,
  };
}

function setup(initial = anonymous) {
  let publish: ((state: AuthState) => void) | undefined;
  const auth = {
    start: vi.fn((onChange: (state: AuthState) => void) => { publish = onChange; publish(initial); return Promise.resolve(); }),
    login: vi.fn(async () => {}),
    register: vi.fn(async () => {}),
    logout: vi.fn(async () => {}),
    accessToken: vi.fn(() => Promise.resolve('access-token')),
  } satisfies AuthAdapter;
  const client = createDexClient({ baseUrl: '/api' });
  const show = () => render(<App auth={auth} client={client} />);
  return { auth, client, show, emit: (state: AuthState) => { publish?.(state); } };
}

const trader: Profile = { accountId: 'account-a', displayName: 'Trader A', role: 'TRADER', partyId: null };

it('offers signup and retries failed sign-in without loading protected data', async () => {
  const { auth, client, show } = setup();
  auth.login.mockRejectedValueOnce(new Error('Identity provider unavailable'));
  const me = vi.spyOn(client, 'me');
  show();
  fireEvent.click(await screen.findByRole('button', { name: 'Create an account' }));
  expect(auth.register).toHaveBeenCalledOnce();
  await act(async () => {});
  fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
  await screen.findByText('Identity provider unavailable');
  fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
  expect(auth.login).toHaveBeenCalledTimes(2);
  expect(me).not.toHaveBeenCalled();
  expect(screen.queryByRole('button', { name: 'Get ledger version' })).toBeNull();
});

it('uses the backend operator role to open the review queue and can sign out', async () => {
  const { auth, client, show } = setup(signedIn('operator-subject'));
  vi.spyOn(client, 'me').mockResolvedValue({ ...trader, role: 'OPERATOR', displayName: 'Venue operator' });
  vi.spyOn(client.admin, 'listOnboardings').mockResolvedValue([]);
  const mine = vi.spyOn(client.onboarding, 'mine');
  show();
  await screen.findByRole('heading', { name: 'Onboarding requests' });
  expect(mine).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Sign out' }));
  expect(auth.logout).toHaveBeenCalledOnce();
});

it('waits for a successful account read before opening the trader application', async () => {
  const { client, show } = setup(signedIn('trader-subject'));
  vi.spyOn(client, 'me').mockRejectedValueOnce(new Error('API unavailable')).mockResolvedValue(trader);
  const mine = vi.spyOn(client.onboarding, 'mine').mockResolvedValue(null);
  show();
  await screen.findByText('API unavailable');
  expect(mine).not.toHaveBeenCalled();
  expect(screen.queryByRole('button', { name: 'Submit application' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  await screen.findByRole('button', { name: 'Submit application' });
});

it('removes the previous account screen immediately when the login subject changes', async () => {
  const { client, show, emit } = setup(signedIn('subject-a'));
  let resolveNext!: (profile: Profile) => void;
  vi.spyOn(client, 'me').mockResolvedValueOnce(trader).mockImplementationOnce(() => new Promise((resolve) => { resolveNext = resolve; }));
  vi.spyOn(client.onboarding, 'mine').mockResolvedValue(null);
  show();
  await screen.findByRole('button', { name: 'Submit application' });
  fireEvent.change(screen.getByRole('textbox', { name: 'Legal name' }), { target: { value: 'Private application draft' } });

  act(() => { emit(signedIn('subject-b')); });
  expect(screen.queryByText('Trader A')).toBeNull();
  expect(screen.queryByDisplayValue('Private application draft')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Submit application' })).toBeNull();
  act(() => { resolveNext({ ...trader, accountId: 'account-b', displayName: 'Trader B' }); });
  await screen.findByText('Trader B');
  const legalName = await screen.findByRole<HTMLInputElement>('textbox', { name: 'Legal name' });
  expect(legalName.value).toBe('');
});
