import { act, screen } from '@testing-library/react';
import { expect, it } from 'vitest';
import venueMark from './assets/venue-mark.svg';

it('mounts the Canton DEX logo on the home page', async () => {
  document.body.innerHTML = '<main id="root"></main>';
  await act(async () => {
    await import('./main');
  });

  const logo = screen.getByRole('img', { name: 'Canton DEX' });
  expect(logo.getAttribute('src')).toBe(venueMark);
});
