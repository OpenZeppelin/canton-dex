import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { DexProvider } from '../app/runtime';
import type { AsyncResult } from '../app/useAsync';
import { ActivePools } from '../features/governance/ActivePools';
import { OperatorAccess } from '../features/governance/OperatorAccess';
import { LiquidityHistory } from '../features/liquidity/LiquidityHistory';
import { Positions } from '../features/liquidity/Positions';
import { NewPoolProposals } from '../features/pools/NewPoolProposals';
import { SwapActivity } from '../features/swap/SwapActivity';
import type { GovernanceStatus, PoolProposalRecord } from '../lib/api/types';
import { keycloakSession, testClient } from './clients';
import { pick } from './listbox';
import { testWallet } from './wallets';
import {
  BALANCES,
  DEPOSIT_PREPARATION,
  POOL,
  POOL_ID,
  POOL_SUMMARY,
  TRADER,
  deposit,
  position,
  swap,
} from './venue-fixtures';

function loaded<T>(data: T): AsyncResult<T> {
  return { data, loading: false, error: undefined, reload: vi.fn() };
}

const signer = { sign: vi.fn(async () => 'signature') };
const venue: GovernanceStatus = {
  activeOperator: 'operator::1',
  operating: true,
  candidates: [],
  traders: [{ partyId: TRADER.partyId!, displayName: TRADER.displayName }],
  pools: [
    {
      poolId: POOL_ID,
      name: POOL.name,
      currentOperator: 'operator::1',
      paused: false,
      operatorChangePending: false,
      operatorReady: true,
      proposal: null,
      delegated: true,
      lastDecision: null,
    },
  ],
};

describe('disabled business actions', () => {
  it.each([
    {
      name: 'access',
      openPoolIds: [],
      availableLp: '1',
      allocatedLp: '0',
      paused: false,
      reason: 'Pool access is required',
    },
    {
      name: 'pause',
      openPoolIds: [POOL_ID],
      availableLp: '1',
      allocatedLp: '0',
      paused: true,
      reason: 'Pool is paused',
    },
    {
      name: 'balance',
      openPoolIds: [POOL_ID],
      availableLp: '0',
      allocatedLp: '0',
      paused: false,
      reason: 'LP available',
    },
    {
      name: 'open withdrawal',
      openPoolIds: [POOL_ID],
      availableLp: '0',
      allocatedLp: '1',
      paused: false,
      reason: 'LP in withdrawals',
    },
  ])(
    'keeps $name position details available before a transactional action',
    async ({ openPoolIds, availableLp, allocatedLp, paused, reason }) => {
      const onManage = vi.fn();
      const held = position({ availableLp, allocatedLp });
      render(
        <DexProvider client={testClient({})} session={keycloakSession(TRADER)} wallet={testWallet()}>
          <Positions
            positions={loaded({ items: [held], asOfOffset: 1 })}
            balances={BALANCES.balances}
            catalogue={[{ ...POOL_SUMMARY, paused }]}
            openPoolIds={openPoolIds}
            onManage={onManage}
          />
        </DexProvider>,
      );
      const button = await screen.findByRole('button', { name: `Manage position · ${POOL.name}` });
      expect(button).toBeEnabled();
      expect(screen.getByText(reason)).toBeVisible();
      await userEvent.click(button);
      expect(onManage).toHaveBeenCalledExactlyOnceWith(held, button);
    },
  );

  it('explains reclaim access and removes the reason when access returns', async () => {
    const client = testClient({});
    const wallet = testWallet();
    const view = (openPoolIds: string[]) => (
      <DexProvider client={client} session={keycloakSession(TRADER)} wallet={wallet}>
        <SwapActivity
          activity={loaded({ items: [swap({ status: 'EXPIRED', canWithdraw: true })], nextCursor: null })}
          balances={BALANCES.balances}
          signer={signer}
          openPoolIds={openPoolIds}
          recovering={undefined}
          olderCursor={undefined}
          canShowNewer={false}
          onShowOlder={vi.fn()}
          onShowNewer={vi.fn()}
          onReclaimed={vi.fn()}
        />
      </DexProvider>
    );
    const { rerender } = render(view([]));
    expect(await screen.findByRole('button', { name: 'Reclaim' })).toHaveAccessibleDescription(
      'Pool access is required.',
    );
    rerender(view([POOL_ID]));
    expect(screen.getByRole('button', { name: 'Reclaim' })).toBeEnabled();
    expect(screen.queryByText('Pool access is required.')).not.toBeInTheDocument();
  });

  it('explains recovery access and an open recovery without sending another request', async () => {
    const request = deposit({ status: 'EXPIRED', canRecover: true });
    const prepareRecovery = vi.fn(async () => ({
      ...DEPOSIT_PREPARATION,
      action: 'RECOVER' as const,
      recoveryEffects: [],
    }));
    const client = testClient({});
    const wallet = testWallet();
    const view = (openPoolIds: string[]) => (
      <DexProvider client={client} session={keycloakSession(TRADER)} wallet={wallet}>
        <LiquidityHistory
          title="Your deposits"
          history={{
            activity: loaded({ items: [request], nextCursor: null }),
            recovering: undefined,
            dispatched: vi.fn(),
            recoverySubmissions: {},
            submitRecovery: async () => request,
            olderCursor: undefined,
            canShowNewer: false,
            showOlder: vi.fn(),
            showNewer: vi.fn(),
          }}
          balances={BALANCES.balances}
          signer={signer}
          openPoolIds={openPoolIds}
          prepareRecovery={prepareRecovery}
          onRecovered={vi.fn()}
        />
      </DexProvider>
    );
    const { rerender } = render(view([]));
    const button = await screen.findByRole('button', { name: 'Recover funds' });
    expect(button).toHaveAccessibleDescription('Pool access is required.');
    expect(button).toBeDisabled();
    rerender(view([POOL_ID]));
    await userEvent.click(screen.getByRole('button', { name: 'Recover funds' }));
    await screen.findByRole('button', { name: 'Sign recovery' });
    expect(button).toHaveAccessibleDescription('Finish or cancel the open recovery first.');
    expect(prepareRecovery).toHaveBeenCalledOnce();
  });

  it('explains the successor requirement until a party is entered', async () => {
    render(
      <DexProvider client={testClient({})} session={keycloakSession({ ...TRADER, role: 'DVV' })}>
        <ActivePools status={loaded(venue)} />
      </DexProvider>,
    );
    await userEvent.click(screen.getByRole('button', { name: /^Propose successor/ }));
    const dialog = within(await screen.findByRole('dialog', { name: 'Propose successor' }));
    const button = dialog.getByRole('button', { name: 'Propose successor' });
    expect(button).toHaveAccessibleDescription('Enter the successor party ID.');
    await userEvent.type(dialog.getByLabelText('Successor party'), 'successor::1');
    expect(button).toBeEnabled();
    expect(button).not.toHaveAttribute('aria-describedby');
  });

  it('explains access approval selections until both are chosen', async () => {
    render(
      <DexProvider
        client={testClient({})}
        session={keycloakSession({ ...TRADER, role: 'OPERATOR', partyId: venue.activeOperator })}
      >
        <OperatorAccess status={loaded(venue)} />
      </DexProvider>,
    );
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Approve access' }));
    const dialog = within(screen.getByRole('dialog', { name: 'Approve access' }));
    const button = dialog.getByRole('button', { name: 'Approve access' });
    expect(button).toHaveAccessibleDescription('Choose a trader and a pool.');
    await pick(user, 'Trader', TRADER.displayName);
    await pick(user, 'Pool', POOL.name);
    expect(button).toBeEnabled();
    expect(button).not.toHaveAttribute('aria-describedby');
  });

  it('explains why an unpriced pool proposal cannot be accepted', async () => {
    const proposal: PoolProposalRecord = {
      proposalId: 'proposal-1',
      name: POOL.name,
      settings: POOL.settings,
      status: 'PENDING',
      decisionPending: false,
      createdAt: '2026-09-19T08:00:00Z',
      updatedAt: POOL.updatedAt,
      proposedBy: venue.activeOperator,
      proposalCid: 'proposal-cid',
      factoryId: 'factory-1',
      poolId: null,
      updateId: null,
      error: null,
    };
    render(
      <DexProvider
        client={testClient({
          governance: {
            listPoolProposals: async () => [proposal],
            poolProposalOptions: async () => ({
              allocationFactories: [{ contractId: 'allocation-1', templateId: 'pkg:Registry:TokenRules' }],
              settlementFactories: [{ contractId: 'settlement-1', templateId: 'pkg:Registry:TokenRules' }],
            }),
          },
        })}
        session={keycloakSession({ ...TRADER, role: 'DVV' })}
      >
        <NewPoolProposals />
      </DexProvider>,
    );
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: new RegExp(POOL.name) }));
    const button = await screen.findByRole('button', { name: 'Accept' });
    expect(button).toHaveAccessibleDescription('Enter a valid initial price and choose both LP factories to accept.');
    await user.type(screen.getByLabelText('Initial price'), '60000');
    await pick(user, 'LP allocation factory', 'TokenRules · allocation-1');
    await pick(user, 'LP settlement factory', 'TokenRules · settlement-1');
    expect(button).toBeEnabled();
    expect(button).not.toHaveAttribute('aria-describedby');
  });
});
