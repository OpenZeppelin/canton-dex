import { act, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import venueMark from './assets/venue-mark.svg';
import * as keycloak from './auth/keycloak';

it('mounts the Canton DEX logo on the home page', async () => {
  vi.spyOn(keycloak, 'createKeycloakAuth').mockReturnValue({
    start: (publish) => { publish({ status: 'anonymous', principal: null, error: null }); return Promise.resolve(); },
    login: async () => {},
    register: async () => {},
    logout: async () => {},
    accessToken: () => Promise.resolve(null),
  });
  document.body.innerHTML = '<main id="root"></main>';
  await act(async () => {
    await import('./main');
  });

  const logo = screen.getByRole('img', { name: 'Canton DEX' });
  expect(logo.getAttribute('src')).toBe(venueMark);
});
