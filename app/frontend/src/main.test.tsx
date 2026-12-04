import { act, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import venueMark from './assets/venue-mark.svg';
import * as keycloak from './auth/keycloak';

const anonymous = { status: 'anonymous' } as const;

it('mounts the OpenZeppelin logo on the home page', async () => {
  vi.spyOn(keycloak, 'createKeycloakAuth').mockReturnValue({
    start: () => {},
    subscribe: () => () => {},
    getSnapshot: () => anonymous,
    login: async () => {},
    register: async () => {},
    logout: async () => {},
    loadAccessToken: () => Promise.resolve(null),
  });
  document.body.innerHTML = '<main id="root"></main>';
  await act(async () => {
    await import('./main');
  });

  const logo = screen.getByRole('img', { name: 'OpenZeppelin' });
  expect(logo.getAttribute('src')).toBe(venueMark);
  // Importing the whole application can exceed the default five seconds on a busy machine.
}, 20_000);
