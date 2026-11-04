import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { App } from '../App';
import { DexProvider, type Session } from '../app/runtime';
import { poolNoticesBetween } from '../features/pools/poolNotices';
import { VenuePools } from '../features/pools/VenuePools';
import type { DexClient } from '../lib/api/port';
import type {
  PoolAcceptanceOptions,
  PoolCreationOptions,
  PoolDetail,
  PoolProposalRecord,
  PoolProposalStatus,
  PoolProposalTerms,
  PoolTerms,
  Profile,
} from '../lib/api/types';
import { DomainError } from '../lib/api/types';
import { formatZonedDateTime } from '../lib/labels';
import { keycloakSession, operatedBy, testClient } from './clients';
import { pick } from './listbox';
// Lifecycle scenarios use a short passive cadence. polling.test.ts and
// settlement-polling.test.tsx verify production timing with fake clocks.
vi.mock('../app/polling', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../app/polling')>();
  return {
    ...actual,
    BACKGROUND_POLL_MS: actual.PENDING_OPERATION_POLL_MS,
    pollingInterval: () => actual.PENDING_OPERATION_POLL_MS,
  };
});

const OPERATOR: Profile = {
  accountId: 'acc-operator',
  displayName: 'Venue Operations',
  role: 'OPERATOR',
  partyId: 'operator-b::1220b',
};

/** What a proposal asks the dvv for: a pair and a fee, nothing the dvv configures. */
const PROPOSAL_TERMS: PoolProposalTerms = {
  dvv: 'dvv::1220dvv',
  baseInstrumentId: { admin: 'issuer-usdc::1220usdc', id: 'USDC' },
  quoteInstrumentId: { admin: 'issuer-eurc::1220eurc', id: 'EURC' },
  feeBps: '30',
};

/** What the dvv configured on acceptance: an empty pool at its initial ratio. */
const TERMS: PoolTerms = {
  ...PROPOSAL_TERMS,
  baseAccount: { owner: 'dvv::1220dvv', provider: null, id: 'usdc-eurc-base' },
  quoteAccount: {
    owner: 'dvv::1220dvv',
    provider: null,
    id: 'usdc-eurc-quote',
  },
  lpTokenInstrumentId: { admin: 'dvv::1220dvv', id: 'LP-USDC-EURC' },
  baseReserve: '0.0000000000',
  quoteReserve: '0.0000000000',
  lpTokenSupply: '0.0000000000',
  initialRatio: '0.9200000000',
};

const OPTIONS: PoolCreationOptions = {
  factoryId: '00factory0001',
  dvv: 'dvv::1220dvv',
  venueOperator: 'venue-operator::1220beef',
  instruments: [
    { admin: 'issuer-usdc::1220usdc', id: 'USDC', symbol: 'USDC', decimals: 6 },
    { admin: 'issuer-eurc::1220eurc', id: 'EURC', symbol: 'EURC', decimals: 6 },
  ],
};

/** The DVV's LP factories, two of each kind, so a test shows which one was chosen. */
const FACTORIES: PoolAcceptanceOptions = {
  allocationFactories: [
    { contractId: '00allocationfactory000001', templateId: 'pkg:Registry:TokenRules' },
    { contractId: '00allocationfactory000002', templateId: 'pkg:Registry:TokenRules' },
  ],
  settlementFactories: [
    { contractId: '00settlementfactory000001', templateId: 'pkg:Registry:TokenRules' },
    { contractId: '00settlementfactory000002', templateId: 'pkg:Registry:TokenRules' },
  ],
};

function proposal(overrides: Partial<PoolProposalRecord> = {}): PoolProposalRecord {
  return {
    proposalId: 'prop-0001',
    name: 'USDC / EURC',
    settings: PROPOSAL_TERMS,
    status: 'PENDING',
    decisionPending: false,
    createdAt: '2026-09-18T10:00:00Z',
    updatedAt: '2026-09-18T10:00:05Z',
    proposedBy: 'venue-operator::1220beef',
    proposalCid: '00proposal0001',
    factoryId: '00factory0001',
    poolId: null,
    updateId: null,
    error: null,
    ...overrides,
  };
}

const POOL: PoolDetail = {
  poolId: '00pool0001',
  name: 'USDC / EURC',
  settings: TERMS,
  configId: '00config0001',
  stateId: '00state0001',
  packageId: '1220package01',
  createdAt: '2026-09-18T10:04:00Z',
  updatedAt: '2026-09-18T10:04:00Z',
  paused: false,
  pausedAt: null,
};

function renderPools(parts: Parameters<typeof testClient>[0] = {}) {
  const client: DexClient = testClient({
    me: () => Promise.resolve(OPERATOR),
    ...parts,
    onboarding: { mine: () => Promise.resolve(null), ...parts.onboarding },
    pools: { list: () => Promise.resolve([]), ...parts.pools },
    admin: {
      listOnboardings: () => Promise.resolve([]),
      listPoolProposals: () => Promise.resolve([]),
      listPools: () => Promise.resolve([]),
      poolCreationOptions: () => Promise.resolve(OPTIONS),
      ...parts.admin,
    },
    governance: { status: operatedBy(OPERATOR.partyId!), ...parts.governance },
  });
  const session = keycloakSession(OPERATOR);
  render(
    <DexProvider client={client} session={session}>
      <App />
    </DexProvider>,
  );
  return userEvent.setup();
}

async function openPools(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByRole('button', { name: 'Pools' }));
  return screen.findByRole('heading', { name: 'Pools', level: 1 });
}

async function openNotifications(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole('button', { name: /^Notifications/ }));
  return screen.findByRole('dialog', { name: 'Notifications' });
}

async function openProposal(user: ReturnType<typeof userEvent.setup>, name = 'USDC / EURC') {
  const card = await screen.findByRole('article', {
    name: `Pool proposal ${name}`,
  });
  const summary = within(card).getByRole('button', {
    name: (label) => label.includes(name),
  });
  await user.click(summary);
  await waitFor(() => expect(summary).toHaveAttribute('aria-expanded', 'true'));
  return card;
}

/** Acceptance needs both LP factories. The second allocation factory shows the choice is not a default. */
async function chooseFactories(user: ReturnType<typeof userEvent.setup>) {
  await pick(user, 'LP allocation factory', 'TokenRules · 00allocati…000002');
  await pick(user, 'LP settlement factory', 'TokenRules · 00settleme…000001');
}

/** One proposal's own row, so a status never matches a filter chip or a count. */
async function row(name = 'USDC / EURC'): Promise<HTMLElement> {
  const found = await screen.findAllByText(name);
  const inRow = found
    .map((element) => element.closest<HTMLElement>('[data-slot="proposal-row"]'))
    .find((node): node is HTMLElement => node !== null);
  if (!inRow) {
    throw new Error(`Found ${found.length} element(s) reading "${name}", none inside a proposal row.`);
  }
  return inRow;
}

function renderAuthority(governance: Partial<DexClient['governance']>) {
  const dvv: Profile = {
    accountId: 'acc-dvv',
    displayName: 'Pool Authority',
    role: 'DVV',
    partyId: PROPOSAL_TERMS.dvv,
  };
  const client = testClient({
    governance: {
      status: operatedBy(OPERATOR.partyId!),
      poolProposalOptions: () => Promise.resolve(FACTORIES),
      ...governance,
    },
  });
  render(
    <DexProvider client={client} session={keycloakSession(dvv)}>
      <App />
    </DexProvider>,
  );
  return userEvent.setup();
}

describe('DVV pool decisions', () => {
  it('starts every proposal collapsed and expands each row independently', async () => {
    const user = renderAuthority({
      listPoolProposals: () =>
        Promise.resolve([
          proposal({ name: 'Euro liquidity', proposedBy: 'Venue Operations' }),
          proposal({
            proposalId: 'prop-0002',
            name: 'Second proposal',
            proposedBy: 'Other operator',
          }),
        ]),
    });
    const first = await screen.findByRole('article', {
      name: 'Pool proposal Euro liquidity',
    });
    const second = await screen.findByRole('article', {
      name: 'Pool proposal Second proposal',
    });
    const firstSummary = within(first).getByRole('button', {
      name: /Euro liquidity/,
    });
    const secondSummary = within(second).getByRole('button', {
      name: /Second proposal/,
    });
    for (const { card, summary } of [
      { card: first, summary: firstSummary },
      { card: second, summary: secondSummary },
    ]) {
      expect(summary).toHaveAttribute('aria-expanded', 'false');
      expect(within(card).queryByRole('textbox', { name: 'Initial price' })).not.toBeInTheDocument();
      expect(within(card).queryByRole('button', { name: 'Accept' })).not.toBeInTheDocument();
      expect(within(card).queryByRole('button', { name: 'Reject' })).not.toBeInTheDocument();
    }
    expect(firstSummary).toHaveAccessibleName(/Euro liquidity.*USDC \/ EURC.*Awaiting your decision/);

    await user.click(firstSummary);
    expect(await within(first).findByRole('textbox', { name: 'Initial price' })).toBeInTheDocument();
    expect(within(first).getByText('Venue Operations')).toBeInTheDocument();
    expect(within(first).getByRole('button', { name: 'Reject' })).toBeInTheDocument();
    expect(secondSummary).toHaveAttribute('aria-expanded', 'false');
    await user.click(secondSummary);
    expect(await within(second).findByRole('textbox', { name: 'Initial price' })).toBeInTheDocument();
    expect(firstSummary).toHaveAttribute('aria-expanded', 'true');
    await user.click(firstSummary);
    expect(firstSummary).toHaveAttribute('aria-expanded', 'false');
    expect(within(first).queryByRole('textbox', { name: 'Initial price' })).not.toBeInTheDocument();
    expect(secondSummary).toHaveAttribute('aria-expanded', 'true');
  });

  it('supports keyboard expansion and keeps the initial price when a proposal is closed and reopened', async () => {
    const user = renderAuthority({
      listPoolProposals: () => Promise.resolve([proposal()]),
    });
    const card = await screen.findByRole('article', {
      name: 'Pool proposal USDC / EURC',
    });
    const summary = within(card).getByRole('button', { name: /USDC \/ EURC/ });
    act(() => summary.focus());
    await user.keyboard('{Enter}');
    await user.type(await within(card).findByRole('textbox', { name: 'Initial price' }), '0.92');
    await chooseFactories(user);
    await user.click(summary);
    expect(summary).toHaveAttribute('aria-expanded', 'false');
    expect(summary).toHaveFocus();
    await user.keyboard(' ');
    expect(summary).toHaveAttribute('aria-expanded', 'true');
    expect(await within(card).findByRole('textbox', { name: 'Initial price' })).toHaveValue('0.92');
    expect(within(card).getByRole('button', { name: 'Accept' })).toBeEnabled();
  });

  it('flags a pending proposal error while collapsed and shows its reason when expanded', async () => {
    const error = 'Withdrawal refused: already accepted';
    const user = renderAuthority({
      listPoolProposals: () => Promise.resolve([proposal({ error })]),
    });
    const card = await screen.findByRole('article', {
      name: 'Pool proposal USDC / EURC',
    });
    const summary = within(card).getByRole('button', { name: /USDC \/ EURC/ });
    expect(summary).toHaveAttribute('aria-expanded', 'false');
    expect(within(summary).getByText('Needs attention')).toHaveClass('bg-warning/20');
    expect(within(card).queryByText(error)).not.toBeInTheDocument();
    await user.click(summary);
    expect(await within(card).findByText(error)).toBeInTheDocument();
    expect(within(card).getByRole('button', { name: 'Reject' })).toBeEnabled();
  });

  it('opens the authority queue with proposer, type and pair configuration and accepts an exact initial price', async () => {
    let queue = [proposal({ name: 'Euro liquidity', proposedBy: 'Venue Operations' })];
    const decidePoolProposal = vi.fn(async () => {
      const created = proposal({
        name: 'Euro liquidity',
        status: 'CREATED',
        poolId: POOL.poolId,
      });
      queue = [created];
      return created;
    });
    const user = renderAuthority({
      listPoolProposals: () => Promise.resolve(queue),
      decidePoolProposal,
    });
    expect(
      await screen.findByRole('heading', {
        name: 'New pool proposals',
        level: 1,
      }),
    ).toBeInTheDocument();
    const card = await openProposal(user, 'Euro liquidity');
    expect(within(card).getByText('Venue Operations')).toBeInTheDocument();
    expect(within(card).getByText('Constant product')).toBeInTheDocument();
    expect(within(card).getByRole('button', { name: /USDC \/ EURC/ })).toBeInTheDocument();
    expect(within(card).getByText('30 bps')).toBeInTheDocument();
    expect(within(card).getByText('EURC per USDC')).toBeInTheDocument();
    await user.click(within(card).getByRole('button', { name: 'Proposal details' }));
    expect(within(card).getByText('issuer-usdc::1220usdc')).toBeInTheDocument();
    expect(within(card).getByText('issuer-eurc::1220eurc')).toBeInTheDocument();
    const price = '1234567890123456789012345678.1234567890';
    await user.type(within(card).getByRole('textbox', { name: 'Initial price' }), price);
    await chooseFactories(user);
    await user.click(within(card).getByRole('button', { name: 'Accept' }));
    expect(decidePoolProposal).not.toHaveBeenCalled();
    expect(within(card).getByRole('heading', { name: 'Review acceptance' })).toHaveFocus();
    expect(within(card).getByText('00allocationfactory000002')).toBeInTheDocument();
    expect(within(card).getByText('00settlementfactory000001')).toBeInTheDocument();
    const layout = card.querySelector('.pool-flow-layout')!;
    expect(layout.children[0]).toHaveClass('pool-setup-summary');
    expect(layout.children[1]).toHaveClass('pool-decision-form');
    expect(
      within(card).getByRole('list', { name: 'Decision progress' }).querySelector('[aria-current="step"]'),
    ).toHaveTextContent('Review');
    fireEvent.click(within(card).getByRole('button', { name: 'Confirm acceptance' }), { detail: 2 });
    expect(decidePoolProposal).not.toHaveBeenCalled();
    await user.click(within(card).getByRole('button', { name: 'Confirm acceptance' }));
    expect(decidePoolProposal).toHaveBeenCalledWith('prop-0001', {
      action: 'accept',
      initialRatio: price,
      lpAllocationFactory: '00allocationfactory000002',
      lpSettlementFactory: '00settlementfactory000001',
    });
    expect(await screen.findByText('Euro liquidity created')).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole('heading', { name: 'New pool proposals', level: 1 })).toHaveFocus());
    await user.click(screen.getByRole('button', { name: 'All' }));
    expect(await screen.findByText('Created')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Accept' })).not.toBeInTheDocument();
  });

  it('refuses invalid prices and missing LP factories, but can reject without a price and prevents competing clicks', async () => {
    let finish!: (value: PoolProposalRecord) => void;
    const decidePoolProposal = vi.fn(
      () =>
        new Promise<PoolProposalRecord>((resolve) => {
          finish = resolve;
        }),
    );
    const user = renderAuthority({
      listPoolProposals: () => Promise.resolve([proposal()]),
      decidePoolProposal,
    });
    await openProposal(user);
    const price = await screen.findByRole('textbox', { name: 'Initial price' });
    const accept = screen.getByRole('button', { name: 'Accept' });
    for (const invalid of ['0', '-1', '1e3', '0.00000000001', '01', '10000000000000000000000000000']) {
      await user.clear(price);
      await user.type(price, invalid);
      expect(accept).toBeDisabled();
      expect(price).toHaveAttribute('aria-invalid', 'true');
    }
    await user.clear(price);
    await user.type(price, '0.0000000001');
    expect(accept).toBeDisabled();
    await pick(user, 'LP allocation factory', 'TokenRules · 00allocati…000002');
    expect(accept).toBeDisabled();
    await pick(user, 'LP settlement factory', 'TokenRules · 00settleme…000001');
    expect(accept).toBeEnabled();
    await user.dblClick(screen.getByRole('button', { name: 'Reject' }));
    expect(decidePoolProposal).not.toHaveBeenCalled();
    expect(screen.getByRole('heading', { name: 'Review rejection' })).toHaveFocus();
    await user.dblClick(screen.getByRole('button', { name: 'Confirm rejection' }));
    expect(decidePoolProposal).toHaveBeenCalledTimes(1);
    expect(decidePoolProposal).toHaveBeenCalledWith('prop-0001', {
      action: 'reject',
    });
    expect(screen.queryByRole('button', { name: 'Accept' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Confirm rejection' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Edit decision' })).toBeDisabled();
    await act(async () => finish(proposal({ status: 'REJECTED' })));
  });

  it('loads the LP factories, retries a failed read and refreshes an empty list once a factory exists', async () => {
    let fail!: (error: Error) => void;
    const poolProposalOptions = vi
      .fn<DexClient['governance']['poolProposalOptions']>()
      .mockReturnValueOnce(new Promise((_, reject) => (fail = reject)))
      .mockResolvedValueOnce({ allocationFactories: [], settlementFactories: [] })
      .mockResolvedValue(FACTORIES);
    const user = renderAuthority({
      listPoolProposals: () => Promise.resolve([proposal()]),
      poolProposalOptions,
    });
    const card = await openProposal(user);
    expect(within(card).getByText('Loading LP factories…')).toBeInTheDocument();
    await act(async () => fail(new Error('Factories are unavailable')));
    expect(await within(card).findByText('Could not load the LP factories')).toBeInTheDocument();
    expect(within(card).getByText(/Factories are unavailable/)).toBeInTheDocument();
    expect(within(card).getByRole('button', { name: 'Reject' })).toBeEnabled();
    await user.click(within(card).getByRole('button', { name: 'Try again' }));
    expect(await within(card).findByText('No LP factories')).toBeInTheDocument();
    expect(within(card).getByLabelText('LP allocation factory')).toBeDisabled();
    await user.type(within(card).getByRole('textbox', { name: 'Initial price' }), '0.92');
    expect(within(card).getByRole('button', { name: 'Accept' })).toBeDisabled();
    await user.click(within(card).getByRole('button', { name: 'Refresh factories' }));
    await waitFor(() => expect(within(card).queryByText('No LP factories')).not.toBeInTheDocument());
    await chooseFactories(user);
    expect(within(card).getByRole('button', { name: 'Accept' })).toBeEnabled();
    expect(poolProposalOptions).toHaveBeenCalledTimes(3);
  });

  it('keeps a reviewed factory that a refresh drops, and confirms only another explicit choice', async () => {
    const decidePoolProposal = vi.fn(async () => proposal({ status: 'CREATED', poolId: POOL.poolId }));
    const poolProposalOptions = vi
      .fn<DexClient['governance']['poolProposalOptions']>()
      .mockResolvedValueOnce(FACTORIES)
      .mockResolvedValue({ ...FACTORIES, allocationFactories: FACTORIES.allocationFactories.slice(0, 1) });
    const user = renderAuthority({
      listPoolProposals: () =>
        Promise.resolve([proposal(), proposal({ proposalId: 'prop-0002', name: 'Second proposal' })]),
      poolProposalOptions,
      decidePoolProposal,
    });
    const card = await openProposal(user);
    await user.type(within(card).getByRole('textbox', { name: 'Initial price' }), '0.92');
    await chooseFactories(user);
    await user.click(within(card).getByRole('button', { name: 'Accept' }));
    const confirm = within(card).getByRole('button', { name: 'Confirm acceptance' });
    expect(confirm).toBeEnabled();
    // The page shares one factory list, so another proposal's refresh can drop the reviewed factory.
    const other = await openProposal(user, 'Second proposal');
    await user.click(within(other).getByRole('button', { name: 'Refresh factories' }));
    await waitFor(() => expect(confirm).toBeDisabled());
    expect(confirm).toHaveAccessibleDescription(
      'A chosen LP factory is no longer active. Edit the decision to choose another.',
    );
    expect(within(card).getByText('00allocationfactory000002')).toBeInTheDocument();
    await user.click(within(other).getByRole('button', { name: /Second proposal/ }));
    await user.click(within(card).getByRole('button', { name: 'Edit decision' }));
    expect(within(card).getByText('This factory is no longer active. Choose another.')).toBeInTheDocument();
    expect(within(card).getByRole('button', { name: 'Accept' })).toBeDisabled();
    await pick(user, 'LP allocation factory', 'TokenRules · 00allocati…000001');
    await user.click(within(card).getByRole('button', { name: 'Accept' }));
    await user.click(within(card).getByRole('button', { name: 'Confirm acceptance' }));
    expect(decidePoolProposal).toHaveBeenCalledWith('prop-0001', {
      action: 'accept',
      initialRatio: '0.92',
      lpAllocationFactory: '00allocationfactory000001',
      lpSettlementFactory: '00settlementfactory000001',
    });
  });

  it('returns focus to the queue heading after a confirmed rejection removes its row', async () => {
    let queue = [proposal()];
    const user = renderAuthority({
      listPoolProposals: () => Promise.resolve(queue),
      decidePoolProposal: async () => {
        const rejected = proposal({ status: 'REJECTED' });
        queue = [rejected];
        return rejected;
      },
    });
    await openProposal(user);
    await user.click(screen.getByRole('button', { name: 'Reject' }));
    await user.click(screen.getByRole('button', { name: 'Confirm rejection' }));
    expect(await screen.findByText('No new pool proposals')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'New pool proposals', level: 1 })).toHaveFocus();
  });

  it('restores queue focus when a local decision removes the row before its response arrives', async () => {
    let queue = [proposal()];
    let release!: (value: PoolProposalRecord) => void;
    const user = renderAuthority({
      listPoolProposals: () => Promise.resolve(queue),
      decidePoolProposal: () => new Promise<PoolProposalRecord>((resolve) => (release = resolve)),
    });
    await openProposal(user);
    await user.click(screen.getByRole('button', { name: 'Reject' }));
    await user.click(screen.getByRole('button', { name: 'Confirm rejection' }));
    const rejected = proposal({ status: 'REJECTED' });
    queue = [rejected];
    expect(await screen.findByText('No new pool proposals', {}, { timeout: 5_000 })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'New pool proposals', level: 1 })).toHaveFocus();
    await act(async () => release(rejected));
    expect(screen.getByRole('heading', { name: 'New pool proposals', level: 1 })).toHaveFocus();
  });

  it('preserves another proposal input when a local decision completes', async () => {
    const second = proposal({ proposalId: 'prop-0002', name: 'Second proposal' });
    let queue = [proposal(), second];
    let release!: (value: PoolProposalRecord) => void;
    const user = renderAuthority({
      listPoolProposals: () => Promise.resolve(queue),
      decidePoolProposal: () => new Promise<PoolProposalRecord>((resolve) => (release = resolve)),
    });
    await openProposal(user);
    await user.click(screen.getByRole('button', { name: 'Reject' }));
    await user.click(screen.getByRole('button', { name: 'Confirm rejection' }));
    const other = await openProposal(user, 'Second proposal');
    const price = within(other).getByRole('textbox', { name: 'Initial price' });
    await user.type(price, '0.95');
    const rejected = proposal({ status: 'REJECTED' });
    queue = [rejected, second];
    await act(async () => release(rejected));
    await waitFor(() =>
      expect(screen.queryByRole('article', { name: 'Pool proposal USDC / EURC' })).not.toBeInTheDocument(),
    );
    expect(price).toHaveFocus();
    expect(price).toHaveValue('0.95');
  });

  it('preserves the active input when polling removes a proposal decided in another session', async () => {
    const second = proposal({ proposalId: 'prop-0002', name: 'Second proposal' });
    let queue = [proposal(), second];
    const user = renderAuthority({ listPoolProposals: () => Promise.resolve(queue) });
    const other = await openProposal(user, 'Second proposal');
    const price = within(other).getByRole('textbox', { name: 'Initial price' });
    await user.type(price, '0.95');
    queue = [proposal({ status: 'REJECTED' }), second];
    await waitFor(
      () => expect(screen.queryByRole('article', { name: 'Pool proposal USDC / EURC' })).not.toBeInTheDocument(),
      { timeout: 5_000 },
    );
    expect(price).toHaveFocus();
    expect(price).toHaveValue('0.95');
  });

  it('keeps a partially accepted pool open and announces success only after settlement permission recovers', async () => {
    let queue = [proposal()];
    const recovering = proposal({
      status: 'CREATED',
      poolId: POOL.poolId,
      error: 'Settlement permission pending',
      decisionPending: true,
    });
    const user = renderAuthority({
      listPoolProposals: () => Promise.resolve(queue),
      decidePoolProposal: async () => {
        queue = [recovering];
        return recovering;
      },
    });
    const card = await openProposal(user);
    await user.type(await screen.findByRole('textbox', { name: 'Initial price' }), '0.92');
    await chooseFactories(user);
    await user.click(screen.getByRole('button', { name: 'Accept' }));
    await user.click(screen.getByRole('button', { name: 'Confirm acceptance' }));
    expect(await screen.findByText('Finishing acceptance')).toBeInTheDocument();
    expect(screen.getByText('Settlement permission pending')).toBeInTheDocument();
    expect(screen.queryByText('USDC / EURC created')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Accept' })).not.toBeInTheDocument();
    expect(within(card).getByRole('button', { name: /USDC \/ EURC.*Finishing acceptance/ })).toHaveFocus();
    expect(screen.getByRole('heading', { name: 'New pool proposals', level: 1 })).not.toHaveFocus();
    queue = [{ ...recovering, error: null, decisionPending: false }];
    expect(await screen.findByText('USDC / EURC created', {}, { timeout: 12_000 })).toBeInTheDocument();
    expect(await screen.findByText('No new pool proposals')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'New pool proposals', level: 1 })).toHaveFocus();
  });

  it('announces a terminal acceptance failure even after the pool leaves the open queue', async () => {
    const recovering = proposal({
      status: 'CREATED',
      poolId: POOL.poolId,
      decisionPending: true,
    });
    let queue = [recovering];
    const user = renderAuthority({
      listPoolProposals: () => Promise.resolve(queue),
    });
    expect(await screen.findByText('Finishing acceptance')).toBeInTheDocument();

    queue = [
      {
        ...recovering,
        decisionPending: false,
        error: 'Operator identity changed',
      },
    ];

    const title = 'USDC / EURC acceptance needs attention';
    expect(await screen.findByText(title, {}, { timeout: 12_000 })).toBeInTheDocument();
    const updates = within(await openNotifications(user));
    expect(updates.getByText('Operator identity changed')).toBeInTheDocument();
    expect(screen.getByText('No new pool proposals')).toBeInTheDocument();
    expect(screen.queryByText('USDC / EURC created')).not.toBeInTheDocument();
    expect(screen.queryByText('Finishing acceptance')).not.toBeInTheDocument();
    // The same completed decision is not announced again by later polls.
    expect(poolNoticesBetween(queue, queue)).toEqual([]);
    await user.click(updates.getByRole('button', { name: `Dismiss: ${title}` }));
    expect(screen.queryByText(title)).not.toBeInTheDocument();
  });

  it('shows a refused decision without hiding the proposal and allows another decision', async () => {
    const decidePoolProposal = vi
      .fn()
      .mockRejectedValueOnce(new Error('Proposal decision refused'))
      .mockResolvedValue(proposal({ status: 'REJECTED' }));
    const user = renderAuthority({
      listPoolProposals: () => Promise.resolve([proposal()]),
      decidePoolProposal,
    });
    await openProposal(user);
    await user.click(await screen.findByRole('button', { name: 'Reject' }));
    await user.click(screen.getByRole('button', { name: 'Confirm rejection' }));
    expect(await screen.findByText('Proposal decision refused')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Edit decision' }));
    await user.type(screen.getByRole('textbox', { name: 'Initial price' }), '0.92');
    await chooseFactories(user);
    await user.click(screen.getByRole('button', { name: 'Accept' }));
    await user.click(screen.getByRole('button', { name: 'Confirm acceptance' }));
    expect(decidePoolProposal).toHaveBeenLastCalledWith('prop-0001', {
      action: 'accept',
      initialRatio: '0.92',
      lpAllocationFactory: '00allocationfactory000002',
      lpSettlementFactory: '00settlementfactory000001',
    });
  });

  it('locks a saved decision while confirming and keeps terminal acceptance errors out of the working queue', async () => {
    const user = renderAuthority({
      listPoolProposals: () =>
        Promise.resolve([
          proposal({ decisionPending: true }),
          proposal({
            proposalId: 'prop-0002',
            name: 'Needs repair',
            status: 'CREATED',
            error: 'Operator identity changed',
          }),
        ]),
    });
    expect(await screen.findByText('Confirming decision')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Accept' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Reject' })).not.toBeInTheDocument();
    expect(screen.queryByText('Needs repair')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'All' }));
    expect(await screen.findByText('Acceptance needs attention')).toBeInTheDocument();
    await openProposal(user, 'Needs repair');
    expect(screen.getByText('Operator identity changed')).toBeInTheDocument();
    expect(screen.queryByText('Finishing acceptance')).not.toBeInTheDocument();
    expect(screen.queryByText('Needs repair created')).not.toBeInTheDocument();
  });
});

describe('the venue pools console', () => {
  it('gives a successor its workspace and access approval once the accepted pool is ready', async () => {
    const previous = 'operator-a::1220a';
    let ready = false;
    let current = previous;
    const decide = vi.fn(async () => {
      current = OPERATOR.partyId!;
    });
    const offer = {
      proposalId: 'op-0001',
      previousOperator: previous,
      successor: OPERATOR.partyId!,
    };
    // An earlier offer to this operator, which it rejected before the venue asked again.
    const rejected = {
      ...offer,
      proposalId: 'op-0000',
      action: 'reject' as const,
      actor: OPERATOR.partyId!,
      decidedAt: '2026-10-04T09:00:00Z',
    };
    const accepted = {
      ...offer,
      action: 'accept' as const,
      actor: OPERATOR.partyId!,
      decidedAt: '2026-10-05T10:00:00Z',
    };
    const approveAccess = vi.fn(() => Promise.resolve());
    const user = renderPools({
      admin: {
        listOnboardings: () => Promise.resolve([]),
        listPoolProposals: () => Promise.resolve([proposal()]),
        listPools: () => Promise.resolve([POOL]),
      },
      governance: {
        status: () =>
          Promise.resolve({
            activeOperator: previous,
            operating: current === OPERATOR.partyId && ready,
            candidates: [
              { partyId: previous, displayName: 'Operator A' },
              { partyId: OPERATOR.partyId!, displayName: 'Operator B' },
            ],
            traders: [{ partyId: 'alice::1220a', displayName: 'Alice Carter' }],
            pools: [
              {
                poolId: POOL.poolId,
                name: POOL.name,
                currentOperator: current,
                operatorReady: ready,
                paused: true,
                operatorChangePending: current !== previous && !ready,
                proposal: current === previous ? offer : null,
                delegated: current !== previous,
                lastDecision: current === previous ? rejected : accepted,
              },
            ],
          }),
        decide,
        approveAccess,
      },
    });
    // An invitation opens the successor's own view without adding DVV panels.
    const invitation = await screen.findByRole('button', {
      name: /^View: .*succession invitation/,
    });
    expect(screen.queryByRole('button', { name: 'Accept' })).not.toBeInTheDocument();
    expect(screen.queryByRole('navigation', { name: 'Governance' })).not.toBeInTheDocument();
    await user.click(invitation);
    await screen.findByRole('heading', {
      name: 'Succession invitation',
      level: 1,
    });
    expect(screen.getByRole('button', { name: 'Accept' })).toBeInTheDocument();

    // The invitation remains available while operator activation is pending.
    await user.click(await screen.findByRole('button', { name: 'Accept' }));
    expect(decide).toHaveBeenCalledWith(POOL.poolId, 'accept');
    expect(await screen.findByText('Activation')).toBeInTheDocument();
    expect(screen.queryByRole('navigation', { name: 'Sections' })).not.toBeInTheDocument();
    expect(screen.queryByRole('navigation', { name: 'Governance' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Approve access' })).not.toBeInTheDocument();
    expect(screen.getByText('Accepted')).toBeInTheDocument();
    expect(screen.getByText('Granted')).toBeInTheDocument();
    expect(screen.getByText('Pending release')).toBeInTheDocument();

    ready = true;
    await screen.findByRole('button', { name: 'Pools' }, { timeout: 5_000 });
    await openPools(user);

    expect(await screen.findByText('Awaiting DVV')).toBeInTheDocument();
    expect(await screen.findByRole('heading', { name: 'USDC / EURC' })).toBeInTheDocument();
    // Pool decisions belong to the DVV's own workspace.
    expect(
      within(screen.getByRole('main')).queryByRole('button', {
        name: /Accept|Approve/,
      }),
    ).not.toBeInTheDocument();

    // Access from the previous operator does not carry over, so each trader is approved again.
    await user.click(screen.getByRole('button', { name: 'Pool access' }));
    await user.click(await screen.findByRole('button', { name: 'Approve access' }));
    const access = within(await screen.findByRole('dialog', { name: 'Approve access' }));
    await pick(user, 'Trader', 'Alice Carter');
    await pick(user, 'Pool', 'USDC / EURC');
    await user.click(access.getByRole('button', { name: 'Approve access' }));
    expect(approveAccess).toHaveBeenCalledWith(POOL.poolId, 'alice::1220a');
    const notifications = await openNotifications(user);
    expect(within(notifications).getByText('Alice Carter can now use USDC / EURC.')).toBeInTheDocument();
  });

  it.each([
    ['SUBMITTING' as const, 'Submitting'],
    ['PENDING' as const, 'Awaiting DVV'],
    ['CREATED' as const, 'Created'],
    ['REJECTED' as const, 'Rejected by DVV'],
    ['WITHDRAWN' as const, 'Withdrawn'],
    ['UNRESOLVED' as const, 'Confirming'],
    ['FAILED' as const, 'Failed'],
  ])('shows a %s proposal as %s', async (status: PoolProposalStatus, label) => {
    const user = renderPools({
      admin: {
        listOnboardings: () => Promise.resolve([]),
        listPoolProposals: () => Promise.resolve([proposal({ status })]),
        listPools: () => Promise.resolve([]),
      },
    });

    await openPools(user);
    await user.click(await screen.findByRole('button', { name: 'All' }));

    expect(within(await row()).getByText(label)).toBeInTheDocument();
  });

  it('shows the venue’s error on a failed proposal, and keeps the record', async () => {
    const user = renderPools({
      admin: {
        listOnboardings: () => Promise.resolve([]),
        listPoolProposals: () =>
          Promise.resolve([
            proposal({
              status: 'FAILED',
              error: 'DUPLICATE_KEY: pool already exists',
            }),
          ]),
        listPools: () => Promise.resolve([]),
      },
    });

    await openPools(user);
    await user.click(await screen.findByRole('button', { name: 'All' }));

    const failed = await row();
    expect(within(failed).getByText('Failed')).toBeInTheDocument();
    await openProposal(user);
    expect(within(failed).getByText('DUPLICATE_KEY: pool already exists')).toBeInTheDocument();
  });

  it('shows an error a pending proposal carries, without calling it an outcome', async () => {
    const user = renderPools({
      admin: {
        listOnboardings: () => Promise.resolve([]),
        listPoolProposals: () => Promise.resolve([proposal({ error: 'Withdrawal refused: already accepted' })]),
        listPools: () => Promise.resolve([]),
      },
    });

    await openPools(user);

    const pending = await row();
    expect(within(pending).getByText('Needs attention')).toBeInTheDocument();
    await openProposal(user);
    expect(within(pending).getByText('Withdrawal refused: already accepted')).toBeInTheDocument();
  });

  it('withdraws a pending proposal, and nothing else', async () => {
    const withdrawPoolProposal = vi.fn(() => Promise.resolve(proposal({ status: 'WITHDRAWN' })));
    let current = [
      proposal(),
      proposal({
        proposalId: 'prop-0002',
        name: 'Created pool',
        status: 'CREATED',
      }),
    ];
    const user = renderPools({
      admin: {
        listOnboardings: () => Promise.resolve([]),
        listPoolProposals: () => Promise.resolve(current),
        listPools: () => Promise.resolve([]),
        withdrawPoolProposal,
      },
    });

    await openPools(user);
    await user.click(await screen.findByRole('button', { name: 'All' }));
    await openProposal(user);

    const buttons = screen.getAllByRole('button', { name: 'Withdraw' });
    expect(buttons).toHaveLength(1);

    current = [proposal({ status: 'WITHDRAWN' })];
    await user.click(buttons[0]!);

    expect(withdrawPoolProposal).toHaveBeenCalledWith('prop-0001');
  });

  it('reports a refused withdrawal without losing the proposal', async () => {
    const user = renderPools({
      admin: {
        listOnboardings: () => Promise.resolve([]),
        listPoolProposals: () => Promise.resolve([proposal()]),
        listPools: () => Promise.resolve([]),
        withdrawPoolProposal: () => Promise.reject(new DomainError('The dvv already accepted it', 'CONFLICT')),
      },
    });

    await openPools(user);
    await openProposal(user);
    await user.click(await screen.findByRole('button', { name: 'Withdraw' }));

    expect(await screen.findByText('The dvv already accepted it')).toBeInTheDocument();
    expect(screen.getByText('Awaiting DVV')).toBeInTheDocument();
  });

  it('keeps the list a failed refresh already read', async () => {
    let reachable = true;
    const user = renderPools({
      admin: {
        listOnboardings: () => Promise.resolve([]),
        listPoolProposals: () => {
          return reachable ? Promise.resolve([proposal()]) : Promise.reject(new Error('The venue is unreachable'));
        },
        listPools: () => Promise.resolve([]),
      },
    });

    await openPools(user);
    await row();
    reachable = false;
    await screen.findByText('The venue is unreachable', {}, { timeout: 10_000 });

    // The proposal it already read is still there, and no count claims zero.
    expect(within(await row()).getByText('Awaiting DVV')).toBeInTheDocument();
    expect(within(screen.getByRole('region', { name: 'Proposals' })).getAllByRole('article')).toHaveLength(1);
    expect(screen.queryByText('No matching proposals')).not.toBeInTheDocument();
  });

  it('filters and searches what is already loaded', async () => {
    const user = renderPools({
      admin: {
        listOnboardings: () => Promise.resolve([]),
        listPoolProposals: () =>
          Promise.resolve([
            proposal(),
            proposal({
              proposalId: 'prop-0002',
              name: 'TBILL / USDC',
              status: 'CREATED',
              settings: {
                ...PROPOSAL_TERMS,
                baseInstrumentId: { admin: 'issuer-tbill::1220t', id: 'TBILL' },
                quoteInstrumentId: {
                  admin: 'issuer-usdc::1220usdc',
                  id: 'USDC',
                },
              },
            }),
          ]),
        listPools: () =>
          Promise.resolve([
            POOL,
            {
              ...POOL,
              poolId: '00pool0002',
              name: 'TBILL / USDC',
              settings: {
                ...TERMS,
                baseInstrumentId: { admin: 'issuer-tbill::1220t', id: 'TBILL' },
              },
            },
          ]),
      },
    });

    await openPools(user);
    const proposals = await screen.findByRole('region', { name: 'Proposals' });
    const named = (scope: HTMLElement, name: string) =>
      within(scope).queryAllByRole('article', { name: `Pool proposal ${name}` }).length;

    expect(named(proposals, 'USDC / EURC')).toBeGreaterThan(0);
    expect(named(proposals, 'TBILL / USDC')).toBe(0);

    await user.click(within(proposals).getByRole('button', { name: 'Created' }));
    expect(named(proposals, 'TBILL / USDC')).toBeGreaterThan(0);
    expect(named(proposals, 'USDC / EURC')).toBe(0);

    await user.type(screen.getByLabelText('Search pools'), 'tbill');
    const pools = screen.getByRole('region', { name: 'Live pools' });
    expect(within(pools).getByRole('heading', { name: 'TBILL / USDC' })).toBeInTheDocument();
    expect(within(pools).queryByRole('heading', { name: 'USDC / EURC' })).not.toBeInTheDocument();
  });

  it('uses the registered instruments for pool marks when its editable name does not describe the pair', async () => {
    const user = renderPools({
      admin: {
        listPools: () =>
          Promise.resolve([
            {
              ...POOL,
              name: 'Main market',
              settings: {
                ...TERMS,
                baseInstrumentId: { admin: 'issuer-btc::1220btc', id: 'BTC' },
                quoteInstrumentId: { admin: 'issuer-usdc::1220usdc', id: 'USDC' },
              },
            },
          ]),
      },
    });

    await openPools(user);
    const card = (await screen.findByRole('heading', { name: 'Main market' })).closest<HTMLElement>(
      '[data-slot="card"]',
    )!;
    expect(within(card).getByText('BT')).toBeInTheDocument();
    expect(within(card).getByText('US')).toBeInTheDocument();
    expect(within(card).getByText('BTC / USDC')).toBeInTheDocument();
    expect(within(card).queryByText('MA')).not.toBeInTheDocument();
  });

  it('offers the proposal identifier and its contract, each named for what it is', async () => {
    const user = renderPools({
      admin: {
        listOnboardings: () => Promise.resolve([]),
        listPoolProposals: () => Promise.resolve([proposal()]),
        listPools: () => Promise.resolve([]),
      },
    });

    await openPools(user);
    const details = await openProposal(user);
    await user.click(within(details).getByRole('button', { name: 'Proposal details' }));

    const identifier = within(details).getByText('Proposal ID').closest<HTMLElement>('[data-slot="copy-field"]')!;
    expect(within(identifier as HTMLElement).getByText('prop-0001')).toBeInTheDocument();
    const contract = within(details).getByText('Proposal contract').closest<HTMLElement>('[data-slot="copy-field"]')!;
    expect(within(contract as HTMLElement).getByText('00proposal0001')).toBeInTheDocument();
  });

  it('keeps decided proposals out of Open and reveals them through their filters', async () => {
    const user = renderPools({
      admin: {
        listOnboardings: () => Promise.resolve([]),
        listPoolProposals: () =>
          Promise.resolve([
            proposal({
              proposalId: 'prop-0001',
              status: 'FAILED',
              error: 'Refused',
            }),
            proposal({ proposalId: 'prop-0002', status: 'REJECTED' }),
            proposal({ proposalId: 'prop-0003', status: 'PENDING' }),
          ]),
        listPools: () => Promise.resolve([]),
      },
    });

    await openPools(user);
    const proposals = await screen.findByRole('region', { name: 'Proposals' });

    expect(within(proposals).getAllByText(/Awaiting DVV|Failed|Rejected by DVV/)).toHaveLength(1);
    expect(within(proposals).getByText('Awaiting DVV')).toBeInTheDocument();
    await user.click(within(proposals).getByRole('button', { name: 'Attention' }));
    expect(within(proposals).getAllByRole('article')).toHaveLength(1);
    expect(within(proposals).getByText('Failed')).toBeInTheDocument();

    await user.click(within(proposals).getByRole('button', { name: 'All' }));
    expect(within(proposals).getAllByText(/Awaiting DVV|Failed|Rejected by DVV/)).toHaveLength(3);
  });

  it('reports a failed refresh once, with one way back', async () => {
    let reachable = true;
    const user = renderPools({
      admin: {
        listOnboardings: () => Promise.resolve([]),
        listPoolProposals: () => {
          return reachable ? Promise.resolve([proposal()]) : Promise.reject(new Error('The venue is unreachable'));
        },
        listPools: () => Promise.resolve([]),
      },
    });

    await openPools(user);
    await screen.findByText('Awaiting DVV');
    reachable = false;

    await screen.findByText('The venue is unreachable', {}, { timeout: 10_000 });
    expect(screen.getAllByText('The venue is unreachable')).toHaveLength(1);
    expect(screen.getAllByRole('button', { name: 'Try again' })).toHaveLength(1);
  });

  it('carries the contracts a pool is made of, under its own disclosure, beside its pause', async () => {
    const pausedAt = '2026-10-03T14:05:00Z';
    const user = renderPools({
      admin: {
        listOnboardings: () => Promise.resolve([]),
        listPoolProposals: () => Promise.resolve([]),
        listPools: () => Promise.resolve([{ ...POOL, paused: true, pausedAt }]),
      },
    });

    await openPools(user);
    const card = (await screen.findByRole('heading', { name: 'USDC / EURC' })).closest<HTMLElement>(
      '[data-slot="card"]',
    )!;

    expect(within(card).getByText('30 bps')).toBeInTheDocument();
    expect(within(card).getByText('Paused')).toBeInTheDocument();
    await user.click(within(card).getByRole('button', { name: 'View pool USDC / EURC' }));
    const dialog = await screen.findByRole('dialog', { name: 'USDC / EURC' });
    expect(within(dialog).getByText(formatZonedDateTime(pausedAt))).toHaveAttribute('datetime', pausedAt);
    await user.click(
      within(dialog).getByRole('button', {
        name: 'Pool contracts and configuration',
      }),
    );
    const details = await screen.findByRole('region', {
      name: 'Pool contracts and configuration',
    });
    expect(within(details).getByText('00pool0001')).toBeInTheDocument();
    expect(within(details).getByText('00config0001')).toBeInTheDocument();
    expect(within(details).getByText('00state0001')).toBeInTheDocument();
    expect(within(details).getByText('dvv::1220dvv')).toBeInTheDocument();
    // The ratio the dvv configured, read from the confirmed pool.
    expect(within(details).getByText('0.92 EURC per USDC')).toBeInTheDocument();
    // Nothing here invents a price, a volume or a value.
    expect(card.textContent).not.toMatch(/TVL|APR|APY|\$|volume|NaN|Infinity/i);
  });
});

describe('proposing a pool', () => {
  async function fillPair(user: ReturnType<typeof userEvent.setup>) {
    await pick(user, 'Base instrument', 'USDC');
    await pick(user, 'Quote instrument', 'EURC');
  }

  it('suspends the hidden pool lists while creating and reads fresh lists on return', async () => {
    vi.useFakeTimers();
    try {
      const listPoolProposals = vi.fn(() => Promise.resolve([proposal({ status: 'UNRESOLVED' })]));
      const listPools = vi.fn(() => Promise.resolve([POOL]));
      const poolCreationOptions = vi.fn(() => Promise.resolve(OPTIONS));
      const client = testClient({ admin: { listPoolProposals, listPools, poolCreationOptions } });
      render(
        <DexProvider client={client} session={keycloakSession(OPERATOR)}>
          <VenuePools />
        </DexProvider>,
      );
      await act(async () => {});
      expect(listPoolProposals).toHaveBeenCalledTimes(1);
      expect(listPools).toHaveBeenCalledTimes(1);

      fireEvent.click(screen.getByRole('button', { name: 'Create pool' }));
      await act(async () => {});
      expect(screen.getByRole('heading', { name: 'New pool proposal', level: 1 })).toBeInTheDocument();
      expect(poolCreationOptions).toHaveBeenCalledTimes(1);
      await act(async () => vi.advanceTimersByTimeAsync(60_000));
      expect(listPoolProposals).toHaveBeenCalledTimes(1);
      expect(listPools).toHaveBeenCalledTimes(1);

      listPoolProposals.mockResolvedValue([proposal({ name: 'New external proposal' })]);
      listPools.mockResolvedValue([{ ...POOL, name: 'Updated pool' }]);
      const header = screen.getByRole('heading', { name: 'New pool proposal', level: 1 }).closest('header')!;
      fireEvent.click(within(header).getByRole('button', { name: 'Pools' }));
      await act(async () => {});
      expect(listPoolProposals).toHaveBeenCalledTimes(2);
      expect(listPools).toHaveBeenCalledTimes(2);
      expect(screen.getByRole('article', { name: 'Pool proposal New external proposal' })).toBeInTheDocument();
      expect(screen.getByRole('heading', { name: 'Updated pool' })).toBeInTheDocument();
    } finally {
      cleanup();
      vi.useRealTimers();
    }
  });

  it('sends the pair, the name and the fee, and nothing the dvv configures', async () => {
    const createPoolProposal = vi.fn(() => Promise.resolve(proposal({ status: 'SUBMITTING' })));
    const user = renderPools({ admin: { createPoolProposal } });

    await openPools(user);
    await user.click(screen.getByRole('button', { name: 'Create pool' }));
    expect(screen.getByRole('heading', { name: 'New pool proposal', level: 1 })).toHaveFocus();
    await fillPair(user);

    // The name the pair implies is filled in, and stays editable.
    expect(screen.getByLabelText('Pool name')).toHaveValue('USDC / EURC');
    for (const field of ['Base reserve', 'LP supply', 'LP token', 'Base account']) {
      expect(screen.queryByLabelText(field)).not.toBeInTheDocument();
    }

    await user.click(screen.getByRole('button', { name: 'Review' }));
    const review = screen
      .getByRole('heading', { name: 'Review pool proposal' })
      .closest<HTMLElement>('[data-slot="card"]')!;
    expect(screen.getByRole('heading', { name: 'Review pool proposal' })).toHaveFocus();
    for (const label of ['Pool name', 'Fee', 'DVV'])
      expect(within(review).getByText(label, { selector: 'dt' })).toBeInTheDocument();
    expect(within(review).getByText('USDC / EURC')).toBeInTheDocument();
    expect(within(review).getByText('30 bps')).toBeInTheDocument();
    expect(within(review).getByText(OPTIONS.dvv)).toBeInTheDocument();
    expect(
      within(review).getByRole('list', { name: 'Proposal progress' }).querySelector('[aria-current="step"]'),
    ).toHaveTextContent('Review');
    const layout = review.parentElement!;
    expect(layout.children[0]).toHaveClass('pool-setup-summary');
    expect(layout.children[1]).toBe(review);
    await user.click(screen.getByRole('button', { name: 'Submit proposal' }));

    expect(createPoolProposal).toHaveBeenCalledWith({
      name: 'USDC / EURC',
      baseInstrumentId: { admin: 'issuer-usdc::1220usdc', id: 'USDC' },
      quoteInstrumentId: { admin: 'issuer-eurc::1220eurc', id: 'EURC' },
      feeBps: '30',
    });
  });

  it('refuses to send what the venue would reject', async () => {
    const createPoolProposal = vi.fn(() => Promise.resolve(proposal()));
    const user = renderPools({ admin: { createPoolProposal } });

    await openPools(user);
    await user.click(screen.getByRole('button', { name: 'Create pool' }));
    await user.clear(screen.getByLabelText('Fee, bps'));
    await user.type(screen.getByLabelText('Fee, bps'), '2.5');
    await user.click(screen.getByRole('button', { name: 'Review' }));

    expect(await screen.findByText('Fee must be whole basis points, from 0 to 9999')).toBeInTheDocument();
    expect(screen.getByText('Base instrument is required')).toBeInTheDocument();
    expect(createPoolProposal).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'Submit proposal' })).not.toBeInTheDocument();
  });

  it('keeps what was entered when the venue reports a duplicate pair', async () => {
    const user = renderPools({
      admin: {
        createPoolProposal: () => Promise.reject(new DomainError('A pool for USDC/EURC already exists', 'CONFLICT')),
      },
    });

    await openPools(user);
    await user.click(screen.getByRole('button', { name: 'Create pool' }));
    await fillPair(user);
    await user.click(screen.getByRole('button', { name: 'Review' }));
    await user.click(screen.getByRole('button', { name: 'Submit proposal' }));

    expect(await screen.findByText('A pool for USDC/EURC already exists')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Edit' }));
    expect(screen.getByLabelText('Pool name')).toHaveValue('USDC / EURC');
    expect(screen.getByLabelText('Base instrument')).toHaveTextContent('USDC');
  });

  it('sends one proposal however often the button is clicked', async () => {
    let release!: () => void;
    const createPoolProposal = vi.fn(async () => {
      await new Promise<void>((resolve) => (release = resolve));
      return proposal();
    });
    const user = renderPools({ admin: { createPoolProposal } });

    await openPools(user);
    await user.click(screen.getByRole('button', { name: 'Create pool' }));
    await fillPair(user);
    await user.click(screen.getByRole('button', { name: 'Review' }));

    const submit = screen.getByRole('button', { name: 'Submit proposal' });
    await user.click(submit);
    await user.click(submit);
    await user.click(submit);

    expect(createPoolProposal).toHaveBeenCalledTimes(1);
    // Let the one request settle, so the screen is not left mid-update.
    await act(async () => release());
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Submit proposal' })).not.toBeInTheDocument());
  });

  it('keeps a new draft open when a submission from the previous form finishes', async () => {
    let release!: (value: PoolProposalRecord) => void;
    const createPoolProposal = vi.fn(() => new Promise<PoolProposalRecord>((resolve) => (release = resolve)));
    const user = renderPools({ admin: { createPoolProposal } });

    await openPools(user);
    await user.click(screen.getByRole('button', { name: 'Create pool' }));
    await fillPair(user);
    await user.click(screen.getByRole('button', { name: 'Review' }));
    await user.click(screen.getByRole('button', { name: 'Submit proposal' }));
    expect(createPoolProposal).toHaveBeenCalledTimes(1);

    const header = screen.getByRole('heading', { name: 'New pool proposal', level: 1 }).closest<HTMLElement>('header')!;
    await user.click(within(header).getByRole('button', { name: 'Pools' }));
    await user.click(screen.getByRole('button', { name: 'Create pool' }));
    await user.type(screen.getByLabelText('Pool name'), 'A fresh draft');

    await act(async () => release(proposal()));
    expect(screen.getByRole('heading', { name: 'New pool proposal', level: 1 })).toBeInTheDocument();
    expect(screen.getByLabelText('Pool name')).toHaveValue('A fresh draft');
    expect(createPoolProposal).toHaveBeenCalledTimes(1);
  });

  it('reports a catalogue it could not load, and offers no instrument', async () => {
    const user = renderPools({
      admin: {
        poolCreationOptions: () => Promise.reject(new Error('The venue is unreachable')),
      },
    });

    await openPools(user);
    await user.click(screen.getByRole('button', { name: 'Create pool' }));

    expect(await screen.findByText('Could not load the registered instruments')).toBeInTheDocument();
    // With nothing to offer, the listbox stands on its placeholder.
    expect(screen.getByLabelText('Base instrument')).toHaveTextContent('Select an instrument');
  });
});

describe('what the operator is told, and when', () => {
  it('announces a pool the dvv accepted while they watched, once', () => {
    const before = [proposal()];
    const after = [proposal({ status: 'CREATED', poolId: '00pool0001' })];

    const [notice] = poolNoticesBetween(before, after);
    expect(notice?.title).toBe('USDC / EURC created');
    expect(notice?.tone).toBe('success');
    expect(notice?.contract).toEqual({
      label: 'Pool contract',
      value: '00pool0001',
    });
    // The same reading twice is not a second event.
    expect(poolNoticesBetween(after, after)).toEqual([]);
  });

  it('announces outcomes completed between reads, while an unchanged baseline stays quiet', () => {
    const created = proposal({ status: 'CREATED', poolId: '00pool0001' });
    expect(poolNoticesBetween([created], [created])).toEqual([]);
    expect(poolNoticesBetween([], [created])[0]).toMatchObject({
      title: 'USDC / EURC created',
      tone: 'success',
      contract: { label: 'Pool contract', value: '00pool0001' },
    });
    expect(poolNoticesBetween([], [proposal({ status: 'FAILED' })])[0]).toMatchObject({
      title: 'USDC / EURC failed',
      tone: 'error',
    });
  });

  it('announces a rejection and a failure with the reason the venue gave', () => {
    const rejected = poolNoticesBetween([proposal()], [proposal({ status: 'REJECTED', error: 'The dvv declined' })]);
    expect(rejected[0]?.detail).toBe('The dvv declined');
    expect(rejected[0]?.tone).toBe('warning');

    const failed = poolNoticesBetween([proposal()], [proposal({ status: 'FAILED', error: 'CONTRACT_NOT_FOUND' })]);
    expect(failed[0]?.detail).toBe('CONTRACT_NOT_FOUND');
    expect(failed[0]?.tone).toBe('error');
  });

  it('announces a confirmed proposal withdrawal once', () => {
    const withdrawn = proposal({ status: 'WITHDRAWN' });
    expect(poolNoticesBetween([proposal()], [withdrawn])[0]).toMatchObject({
      title: 'USDC / EURC proposal withdrawn',
      tone: 'success',
    });
    expect(poolNoticesBetween([withdrawn], [withdrawn])).toEqual([]);
  });

  it('refreshes the pools once acceptance lands, and announces it in the screen', async () => {
    const listPools = vi.fn(() => Promise.resolve<PoolDetail[]>([]));
    let queue = [proposal()];
    const user = renderPools({
      admin: {
        listOnboardings: () => Promise.resolve([]),
        listPoolProposals: () => Promise.resolve(queue),
        listPools,
      },
    });

    await openPools(user);
    expect(await screen.findByText('Awaiting DVV')).toBeInTheDocument();
    const reads = listPools.mock.calls.length;

    queue = [proposal({ status: 'CREATED', poolId: '00pool0001' })];
    listPools.mockImplementation(() => Promise.resolve([POOL]));

    expect(await screen.findByText('USDC / EURC created', {}, { timeout: 10_000 })).toBeInTheDocument();
    await waitFor(() => expect(listPools.mock.calls.length).toBeGreaterThan(reads));

    // The announcement does not come back on the next poll.
    await act(() => new Promise((resolve) => setTimeout(resolve, 3_200)));
    expect(screen.getAllByText('USDC / EURC created')).toHaveLength(1);
  });
});

describe('keeping the catalogue in step with the queue', () => {
  it('reads the pools again for an acceptance that was already there on arrival', async () => {
    const listPools = vi.fn(() => Promise.resolve<PoolDetail[]>([]));
    const user = renderPools({
      admin: {
        listOnboardings: () => Promise.resolve([]),
        // The pool was accepted before this screen opened, so there is no
        // transition to observe and no notice to derive anything from.
        listPoolProposals: () => Promise.resolve([proposal({ status: 'CREATED', poolId: '00pool0001' })]),
        listPools,
      },
    });

    await openPools(user);
    await waitFor(() => expect(listPools.mock.calls.length).toBeGreaterThan(1));
    expect(screen.queryByText('USDC / EURC created')).not.toBeInTheDocument();
  });

  it('reads them again for a second acceptance, after the first was dismissed', async () => {
    const listPools = vi.fn(() => Promise.resolve<PoolDetail[]>([]));
    let queue = [proposal(), proposal({ proposalId: 'prop-0002', name: 'TBILL / USDC' })];
    const user = renderPools({
      admin: {
        listOnboardings: () => Promise.resolve([]),
        listPoolProposals: () => Promise.resolve(queue),
        listPools,
      },
    });

    await openPools(user);
    await screen.findAllByText('Awaiting DVV');

    queue = [
      proposal({ status: 'CREATED', poolId: '00pool0001' }),
      proposal({ proposalId: 'prop-0002', name: 'TBILL / USDC' }),
    ];
    await screen.findByText('USDC / EURC created', {}, { timeout: 10_000 });
    const updates = within(await openNotifications(user));
    await user.click(updates.getByRole('button', { name: 'Dismiss: USDC / EURC created' }));
    await user.keyboard('{Escape}');
    const afterFirst = listPools.mock.calls.length;

    queue = [
      proposal({ status: 'CREATED', poolId: '00pool0001' }),
      proposal({
        proposalId: 'prop-0002',
        name: 'TBILL / USDC',
        status: 'CREATED',
        poolId: '00pool0002',
      }),
    ];

    await waitFor(() => expect(listPools.mock.calls.length).toBeGreaterThan(afterFirst), {
      timeout: 10_000,
    });
  });
});

describe('polling the queue', () => {
  it('keeps reading an empty queue, and shows what another session proposed', async () => {
    let queue: PoolProposalRecord[] = [];
    const user = renderPools({
      admin: {
        listOnboardings: () => Promise.resolve([]),
        listPoolProposals: () => Promise.resolve(queue),
        listPools: () => Promise.resolve([]),
      },
    });

    await openPools(user);
    expect(await screen.findByText('No proposals yet')).toBeInTheDocument();

    queue = [proposal()];

    expect(await screen.findByText('Awaiting DVV', {}, { timeout: 10_000 })).toBeInTheDocument();
  });

  it('keeps reading a queue where everything has been decided', async () => {
    let queue = [proposal({ status: 'WITHDRAWN' })];
    const listPoolProposals = vi.fn(() => Promise.resolve(queue));
    const user = renderPools({
      admin: {
        listOnboardings: () => Promise.resolve([]),
        listPoolProposals,
        listPools: () => Promise.resolve([]),
      },
    });

    await openPools(user);
    // Decided proposals are not in Open, which is the filter this opens on.
    await screen.findByText('No matching proposals');
    const reads = listPoolProposals.mock.calls.length;

    queue = [proposal({ status: 'WITHDRAWN' }), proposal({ proposalId: 'prop-0002' })];
    await waitFor(() => expect(listPoolProposals.mock.calls.length).toBeGreaterThan(reads), {
      timeout: 10_000,
    });
  });

  it('stops reading once the screen is gone', async () => {
    const listPoolProposals = vi.fn(() => Promise.resolve([proposal()]));
    const user = renderPools({
      admin: {
        listOnboardings: () => Promise.resolve([]),
        listPoolProposals,
        listPools: () => Promise.resolve([]),
      },
    });

    await openPools(user);
    await screen.findByText('Awaiting DVV');
    const reads = listPoolProposals.mock.calls.length;

    cleanup();
    await act(() => new Promise((resolve) => setTimeout(resolve, 3_200)));

    expect(listPoolProposals.mock.calls.length).toBe(reads);
  });

  it('asks nothing while the tab is hidden', async () => {
    const listPoolProposals = vi.fn(() => Promise.resolve([proposal()]));
    const user = renderPools({
      admin: {
        listOnboardings: () => Promise.resolve([]),
        listPoolProposals,
        listPools: () => Promise.resolve([]),
      },
    });

    await openPools(user);
    await screen.findByText('Awaiting DVV');
    const reads = listPoolProposals.mock.calls.length;

    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await act(() => new Promise((resolve) => setTimeout(resolve, 3_200)));
    expect(listPoolProposals.mock.calls.length).toBe(reads);

    await act(async () => {
      visibility.mockReturnValue('visible');
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await waitFor(() => expect(listPoolProposals.mock.calls.length).toBeGreaterThan(reads));
    visibility.mockRestore();
  });

  it('aborts the read in flight when the screen goes away', async () => {
    const seen: AbortSignal[] = [];
    const user = renderPools({
      admin: {
        listOnboardings: () => Promise.resolve([]),
        listPoolProposals: (options) => {
          if (options?.signal) seen.push(options.signal);
          // Never answers, so the read is still in flight at unmount.
          return new Promise(() => {});
        },
        listPools: () => Promise.resolve([]),
      },
    });

    await openPools(user);
    await waitFor(() => expect(seen.length).toBeGreaterThan(0));
    expect(seen[0]?.aborted).toBe(false);

    cleanup();
    expect(seen[0]?.aborted).toBe(true);
  });
});

describe('the demo keeps its own pools', () => {
  it('never reads the venue’s pool routes', async () => {
    const listPoolProposals = vi.fn(() => Promise.reject(new Error('the demo must not call this')));
    const client = testClient({
      me: () => Promise.resolve(OPERATOR),
      onboarding: { mine: () => Promise.resolve(null) },
      pools: { list: () => Promise.resolve([]) },
      admin: { listOnboardings: () => Promise.resolve([]), listPoolProposals },
    });
    const session: Session = {
      mode: 'demo',
      current: OPERATOR,
      loading: false,
    };
    render(
      <DexProvider client={client} session={session} demo={{ pools: {}, swaps: {} } as never}>
        <App />
      </DexProvider>,
    );
    const user = userEvent.setup();

    await user.click(await screen.findByRole('button', { name: 'Pools' }));

    expect(listPoolProposals).not.toHaveBeenCalled();
  });
});
