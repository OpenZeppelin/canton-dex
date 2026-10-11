import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { PageHeader } from '../ui/PageHeader';

describe('page heading focus', () => {
  it('focuses the visible title by default, without adding a keyboard tab stop', () => {
    render(<PageHeader title="Positions" />);

    const heading = screen.getByRole('heading', { name: 'Positions', level: 1 });
    expect(heading).toBeVisible();
    expect(heading).toHaveAttribute('tabindex', '-1');
    expect(heading).toHaveFocus();
  });

  it('moves focus for navigation and preserves it through data rerenders', () => {
    const { rerender } = render(
      <>
        <PageHeader title="Positions" description="Loading balances" autoFocus focusKey="positions" />
        <button>Refresh balances</button>
      </>,
    );
    const refresh = screen.getByRole('button', { name: 'Refresh balances' });
    refresh.focus();

    rerender(
      <>
        <PageHeader title="Positions" description="Balances updated" autoFocus focusKey="positions" />
        <button>Refresh balances</button>
      </>,
    );
    expect(refresh).toHaveFocus();

    rerender(
      <>
        <PageHeader title="Create position" autoFocus focusKey="create-position" />
        <button>Refresh balances</button>
      </>,
    );
    expect(screen.getByRole('heading', { name: 'Create position', level: 1 })).toHaveFocus();
  });

  it('leaves focus alone until autofocus is enabled', () => {
    const { rerender } = render(
      <>
        <PageHeader title="Pools" autoFocus={false} />
        <button>Keep focus</button>
      </>,
    );
    const control = screen.getByRole('button', { name: 'Keep focus' });
    control.focus();

    rerender(
      <>
        <PageHeader title="Create pool" autoFocus={false} focusKey="create" />
        <button>Keep focus</button>
      </>,
    );
    expect(control).toHaveFocus();

    rerender(
      <>
        <PageHeader title="Create pool" autoFocus focusKey="create" />
        <button>Keep focus</button>
      </>,
    );
    expect(screen.getByRole('heading', { name: 'Create pool', level: 1 })).toHaveFocus();
  });

  it('does not focus a heading inside an inactive panel', () => {
    render(
      <>
        <PageHeader title="Positions" autoFocus />
        <section hidden>
          <PageHeader title="Create position" autoFocus />
        </section>
      </>,
    );

    expect(screen.getByRole('heading', { name: 'Positions', level: 1 })).toHaveFocus();
  });
});
