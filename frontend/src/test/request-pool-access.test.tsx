import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { DexProvider } from '../app/runtime';
import { RequestPoolAccessButton } from '../features/pools/RequestPoolAccessButton';
import type { PoolAccessRequest } from '../lib/api/types';
import { keycloakSession, testClient } from './clients';
import { POOL_ID, POOL_SUMMARY, TRADER } from './venue-fixtures';

const REQUEST: PoolAccessRequest = {
  id: 'pool-access-0001',
  poolId: POOL_ID,
  trader: TRADER.partyId!,
  displayName: TRADER.displayName,
  status: 'PENDING',
  createdAt: '2026-10-10T12:00:00Z',
  updatedAt: '2026-10-10T12:00:00Z',
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function setup(requestAccess = vi.fn(async () => REQUEST), disabled = false, requested = false) {
  const onRequested = vi.fn();
  const client = testClient({ pools: { requestAccess } });
  const show = (disabled: boolean) => (
    <DexProvider client={client} session={keycloakSession(TRADER)}>
      <RequestPoolAccessButton
        pool={POOL_SUMMARY}
        disabled={disabled}
        requested={requested}
        aria-label={`Request access to ${POOL_SUMMARY.name}`}
        onRequested={onRequested}
      />
    </DexProvider>
  );
  const rendered = render(show(disabled));
  return {
    user: userEvent.setup(),
    requestAccess,
    onRequested,
    setDisabled: (disabled: boolean) => rendered.rerender(show(disabled)),
  };
}

async function open(user: ReturnType<typeof userEvent.setup>) {
  const trigger = screen.getByRole('button', { name: `Request access to ${POOL_SUMMARY.name}` });
  await user.click(trigger);
  const dialog = await screen.findByRole('dialog', { name: 'Request pool access?' });
  expect(dialog).toHaveAccessibleDescription(expect.stringContaining(POOL_SUMMARY.name));
  return { trigger, dialog };
}

describe('confirming a pool access request', () => {
  it.each(['Cancel', 'Escape'])('closes with %s without sending and restores focus to the trigger', async (close) => {
    const { user, requestAccess, onRequested } = setup();
    const { trigger, dialog } = await open(user);
    expect(requestAccess).not.toHaveBeenCalled();
    if (close === 'Cancel') await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    else await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    await waitFor(() => expect(trigger).toHaveFocus());
    expect(requestAccess).not.toHaveBeenCalled();
    expect(onRequested).not.toHaveBeenCalled();
  });

  it('sends only the selected pool after confirmation and refreshes once after success', async () => {
    const { user, requestAccess, onRequested } = setup();
    const { dialog } = await open(user);
    expect(requestAccess).not.toHaveBeenCalled();
    await user.click(within(dialog).getByRole('button', { name: 'Request access' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(requestAccess).toHaveBeenCalledOnce();
    expect(requestAccess).toHaveBeenCalledWith(POOL_ID);
    expect(onRequested).toHaveBeenCalledOnce();
  });

  it('does not send if requesting becomes disabled while the dialog is open', async () => {
    const { user, requestAccess, onRequested, setDisabled } = setup();
    const { dialog } = await open(user);
    setDisabled(true);
    const confirm = within(dialog).getByRole('button', { name: 'Request access' });
    expect(confirm).toBeDisabled();
    await user.click(confirm);
    expect(requestAccess).not.toHaveBeenCalled();
    expect(onRequested).not.toHaveBeenCalled();
    expect(dialog).toBeInTheDocument();
  });

  it('blocks repeated confirmations and dismissal while the request is in flight', async () => {
    const answer = deferred<PoolAccessRequest>();
    const requestAccess = vi.fn(() => answer.promise);
    const { user, onRequested } = setup(requestAccess);
    const { dialog } = await open(user);
    const confirm = within(dialog).getByRole('button', { name: 'Request access' });
    await user.dblClick(confirm);
    expect(requestAccess).toHaveBeenCalledOnce();
    expect(confirm).toBeDisabled();
    const cancel = within(dialog).getByRole('button', { name: 'Cancel' });
    expect(cancel).toBeDisabled();
    await user.click(cancel);
    await user.keyboard('{Escape}');
    await user.click(within(dialog).getByRole('button', { name: 'Close' }));
    expect(dialog).toBeInTheDocument();
    expect(onRequested).not.toHaveBeenCalled();
    await act(async () => answer.resolve(REQUEST));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(requestAccess).toHaveBeenCalledOnce();
    expect(onRequested).toHaveBeenCalledOnce();
  });

  it('keeps a refused request open without claiming access is pending and clears the error on reopening', async () => {
    const requestAccess = vi.fn<() => Promise<PoolAccessRequest>>().mockRejectedValue(new Error('Request not saved'));
    const { user, onRequested } = setup(requestAccess);
    let { dialog } = await open(user);
    await user.click(within(dialog).getByRole('button', { name: 'Request access' }));
    expect(await within(dialog).findByText('Request not saved')).toBeVisible();
    expect(dialog).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Request access' })).toBeEnabled();
    expect(screen.queryByText('Access pending')).not.toBeInTheDocument();
    expect(onRequested).not.toHaveBeenCalled();
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    ({ dialog } = await open(user));
    expect(within(dialog).queryByText('Request not saved')).not.toBeInTheDocument();
    expect(requestAccess).toHaveBeenCalledOnce();
    requestAccess.mockResolvedValue(REQUEST);
    await user.click(within(dialog).getByRole('button', { name: 'Request access' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(onRequested).toHaveBeenCalledOnce();
    expect(requestAccess).toHaveBeenCalledTimes(2);
  });

  it.each([
    { disabled: true, requested: false },
    { disabled: false, requested: true },
  ])(
    'does not open a new request when disabled=$disabled and requested=$requested',
    async ({ disabled, requested }) => {
      const { user, requestAccess } = setup(undefined, disabled, requested);
      const trigger = screen.getByRole('button', { name: `Request access to ${POOL_SUMMARY.name}` });
      expect(trigger).toBeDisabled();
      await user.click(trigger);
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      expect(requestAccess).not.toHaveBeenCalled();
    },
  );
});
