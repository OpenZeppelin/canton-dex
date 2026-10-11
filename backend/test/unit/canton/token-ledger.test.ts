import { describe, expect, it, vi } from 'vitest';
import { ServiceCredentials } from '../../../src/canton/credentials.js';
import { record } from '../../../src/canton/decode.js';
import { LedgerHttp } from '../../../src/canton/http.js';
import { InteractiveTransactions } from '../../../src/canton/interactive.js';
import {
  createdEvent as decodeCreatedEvent,
  Ledger,
  type CreatedEvent,
  type StoredCommands,
} from '../../../src/canton/ledger.js';
import { OperatorCommands } from '../../../src/canton/operator-commands.js';
import {
  byPackageId,
  DEX_PACKAGE_ID,
  FAUCET_PACKAGE_ID,
  TestTokenGrant,
  TestTokenReceipt,
  type DamlName,
} from '../../../src/canton/packages.js';
import { CantonTokenLedger } from '../../../src/canton/token-ledger.js';
import type { CommandJournal, PreparedCommand } from '../../../src/operations/commands.js';
import type { Amount, Claim, Registry, Signer } from '../../../src/tokens/model.js';
import { GrantNotSubmitted } from '../../../src/tokens/ports.js';
import { createdEvent, transaction } from './fixtures.js';

const registry: Registry = {
  issuerPartyId: 'issuer',
  rulesId: 'rules',
  packageId: 'package',
  faucetFactoryId: 'factory',
  rulesCreatedEventBlob: 'rules-blob',
  synchronizerId: 'synchronizer',
};
const signer: Signer = {
  userId: 'trader-user',
  party: {
    preparationId: 'party-preparation',
    partyId: 'trader',
    confirmed: true,
    publicKey: 'public-key',
    publicKeyFingerprint: 'fingerprint',
    multiHash: 'hash',
    synchronizerId: 'synchronizer',
    status: 'CONFIRMED',
    participantId: 'participant',
    topologyTransactions: [],
  },
};
const bitcoin: Amount = {
  instrument: { admin: 'issuer', id: 'BTC' },
  symbol: 'BTC',
  decimals: 8,
  amount: '1.23456789',
};
const amounts: readonly Amount[] = [
  bitcoin,
  { instrument: { admin: 'issuer', id: 'USDC' }, symbol: 'USDC', decimals: 6, amount: '42.000001' },
];

function claim(overrides: Partial<Claim> = {}): Claim {
  return {
    accountId: 'account',
    grantId: 'grant-id',
    grantCommandId: 'grant-command',
    grantCid: 'grant',
    grantBeginOffset: 10n,
    grantStatus: 'SUBMITTING',
    preparationId: 'preparation',
    prepared: {
      preparedTransaction: 'transaction',
      preparedTransactionHash: 'hash',
      hashingSchemeVersion: 3,
      expiresAt: '2099-01-01T00:00:00Z',
    },
    claimBeginOffset: 11n,
    status: 'SUBMITTING',
    updateId: null,
    errorCode: null,
    error: null,
    signature: null,
    amounts,
    ...overrides,
  };
}

function offered(selected: readonly Amount[]) {
  return selected.map((amount) => ({ instrumentId: amount.instrument.id, amount: amount.amount }));
}

function effect(
  template: DamlName,
  current: Claim,
  selected: unknown = offered(current.amounts),
  overrides: Partial<CreatedEvent> = {},
) {
  return transaction([
    {
      created: createdEvent(
        template === TestTokenGrant ? 'grant' : 'receipt',
        byPackageId(template),
        {
          issuer: 'issuer',
          recipient: 'trader',
          rulesCid: 'rules',
          grantId: current.grantId,
          amounts: selected,
        },
        { signatories: ['issuer'], observers: ['trader', 'operator'], ...overrides },
      ),
    },
  ]);
}

function fixture(current = claim()) {
  const http = new LedgerHttp(new URL('http://participant.invalid'));
  const operator = Ledger.service(
    http,
    new ServiceCredentials(new URL('http://participant.invalid/token'), {
      userId: 'operator-user',
      clientId: 'operator-client',
      clientSecret: 'secret',
    }),
  );
  vi.spyOn(operator, 'primaryParty').mockResolvedValue('operator');
  const submit = vi.spyOn(operator, 'submitStored').mockResolvedValue(effect(TestTokenGrant, current));
  const history = vi.spyOn(operator, 'history').mockResolvedValue({
    transactions: [],
    recordTime: '2026-10-10T00:00:00Z',
    endOffset: 12n,
  });
  const interactive = new InteractiveTransactions(http);
  const execute = vi.spyOn(interactive, 'execute').mockResolvedValue(effect(TestTokenReceipt, current));
  const saved = new Map<string, PreparedCommand>();
  const journal: CommandJournal = {
    find: (id) => Promise.resolve(saved.get(id)),
    storeOnce: (id, _kind, prepared) => {
      const existing = saved.get(id) ?? prepared;
      saved.set(id, existing);
      return Promise.resolve(existing);
    },
  };
  const adapter = new CantonTokenLedger(
    operator,
    interactive,
    { registry: () => Promise.resolve(registry) },
    { instruments: () => Promise.resolve([]) },
    new OperatorCommands(operator, journal, { warn: vi.fn() }),
    { debug: vi.fn() },
    operator,
  );
  return { adapter, submit, execute, history, saved };
}

describe('test-token ledger grants', () => {
  it('stores the selected quantities and original operator authority before sending a grant', async () => {
    const current = claim();
    const { adapter, submit, saved } = fixture(current);
    expect(await adapter.issueGrant(current, signer)).toEqual({ contractId: 'grant', updateId: 'update' });
    const command = submit.mock.calls[0]?.[0];
    expect(command).toMatchObject({
      commandId: current.grantCommandId,
      actAs: ['operator'],
      packageIdSelectionPreference: [DEX_PACKAGE_ID, FAUCET_PACKAGE_ID],
      deduplicationPeriod: { DeduplicationOffset: { value: 10n } },
      commands: [
        {
          ExerciseCommand: {
            contractId: 'factory',
            choice: 'TestTokenFaucet_IssueGrant',
            choiceArgument: { recipient: 'trader', grantId: current.grantId, requestedAmounts: offered(amounts) },
          },
        },
      ],
    });
    expect(saved.has(current.grantCommandId)).toBe(true);
  });

  it('issues independent subsequent grants from the same faucet with each claim quantity', async () => {
    const first = claim();
    const next = claim({ grantId: 'next-grant', grantCommandId: 'next-command', amounts: [bitcoin] });
    const { adapter, submit } = fixture(first);
    await adapter.issueGrant(first, signer);
    submit.mockResolvedValueOnce(effect(TestTokenGrant, next));
    await adapter.issueGrant(next, signer);
    expect(submit).toHaveBeenCalledTimes(2);
    expect(
      submit.mock.calls.map(([command]) => record(command.commands[0]?.ExerciseCommand, 'grant').choiceArgument),
    ).toEqual([
      { recipient: 'trader', grantId: first.grantId, requestedAmounts: offered(first.amounts) },
      { recipient: 'trader', grantId: next.grantId, requestedAmounts: offered(next.amounts) },
    ]);
  });

  it('recovers matching quantities despite ledger decimal padding or instrument ordering', async () => {
    const current = claim();
    const { adapter, submit, history } = fixture(current);
    history.mockResolvedValueOnce({
      transactions: [
        effect(TestTokenGrant, current, [
          { instrumentId: 'USDC', amount: '42.0000010000' },
          { instrumentId: 'BTC', amount: '1.2345678900' },
        ]),
      ],
      recordTime: '2026-10-10T00:00:00Z',
      endOffset: 12n,
    });
    expect(await adapter.recoverGrant(current, signer)).toEqual({ contractId: 'grant', updateId: 'update' });
    expect(submit).not.toHaveBeenCalled();
  });

  it.each([
    [{ instrumentId: 'BTC', amount: '1.23456789' }],
    [
      { instrumentId: 'BTC', amount: '1.23456788' },
      { instrumentId: 'USDC', amount: '42.000001' },
    ],
    [
      { instrumentId: 'BTC', amount: '1.23456789' },
      { instrumentId: 'OTHER', amount: '42.000001' },
    ],
    [
      { instrumentId: 'BTC', amount: '1.23456789' },
      { instrumentId: 'BTC', amount: '1.23456789' },
    ],
  ])('rejects a grant that does not carry every selected quantity: %j', async (...selected) => {
    const current = claim();
    const { adapter, submit } = fixture(current);
    submit.mockResolvedValueOnce(effect(TestTokenGrant, current, selected));
    await expect(adapter.issueGrant(current, signer)).rejects.toThrow('Grant transaction has no matching grant');
  });

  it('does not confirm a receipt with quantities different from the signed claim', async () => {
    const current = claim();
    const { adapter, execute, history } = fixture(current);
    const wrong = effect(TestTokenReceipt, current, [{ instrumentId: 'USDC', amount: '10000' }]);
    execute.mockResolvedValueOnce(wrong);
    await expect(adapter.claim(current, signer, 'caller-token', 'signature')).rejects.toThrow(
      'Claim transaction has no matching receipt',
    );
    history.mockResolvedValueOnce({ transactions: [wrong], recordTime: '2026-10-10T00:00:00Z', endOffset: 12n });
    expect(await adapter.recoverClaim(current, signer)).toBeUndefined();
  });

  it('preserves the participant package name when decoding older contract events', () => {
    const event = createdEvent(
      'grant',
      'old-faucet:TestTokenFaucet.Faucet:TestTokenGrant',
      {},
      {
        packageName: TestTokenGrant.packageName,
      },
    );
    expect(decodeCreatedEvent({ ...event, offset: 1 }).packageName).toBe(TestTokenGrant.packageName);
  });

  it.each([TestTokenGrant, TestTokenReceipt])(
    'recovers older %j effects within the same faucet package',
    async (template) => {
      const current = claim();
      const { adapter, submit, history } = fixture(current);
      history.mockResolvedValueOnce({
        transactions: [
          effect(template, current, offered(current.amounts), {
            templateId: `old-faucet:${template.module}:${template.entity}`,
            packageName: template.packageName,
          }),
        ],
        recordTime: '2026-10-10T00:00:00Z',
        endOffset: 12n,
      });
      const confirmed =
        template === TestTokenGrant
          ? await adapter.recoverGrant(current, signer)
          : await adapter.recoverClaim(current, signer);
      expect(confirmed).toEqual({ contractId: template === TestTokenGrant ? 'grant' : 'receipt', updateId: 'update' });
      expect(submit).not.toHaveBeenCalled();
    },
  );

  it.each(['unrelated-package', undefined])(
    'does not trust an older matching module without faucet package metadata: %s',
    async (packageName) => {
      const current = claim();
      const { adapter, history } = fixture(current);
      history.mockResolvedValueOnce({
        transactions: [
          effect(TestTokenReceipt, current, offered(current.amounts), {
            templateId: 'old-faucet:TestTokenFaucet.Faucet:TestTokenReceipt',
            packageName,
          }),
        ],
        recordTime: '2026-10-10T00:00:00Z',
        endOffset: 12n,
      });
      expect(await adapter.recoverClaim(current, signer)).toBeUndefined();
    },
  );

  it('rejects an instrument owned by a different issuer before dispatch', async () => {
    const current = claim({ amounts: [{ ...bitcoin, instrument: { admin: 'other-issuer', id: 'BTC' } }] });
    const { adapter, submit } = fixture(current);
    await expect(adapter.issueGrant(current, signer)).rejects.toBeInstanceOf(GrantNotSubmitted);
    expect(submit).not.toHaveBeenCalled();
  });

  it('retries a lost grant reply with the original persisted quantities and offset', async () => {
    const current = claim();
    const { adapter, submit, saved } = fixture(current);
    submit.mockRejectedValueOnce(new Error('response lost'));
    await expect(adapter.issueGrant(current, signer)).rejects.toThrow('response lost');
    const original: StoredCommands | undefined = submit.mock.calls[0]?.[0];
    const persisted = saved.get(current.grantCommandId);
    await adapter.recoverGrant(current, signer);
    expect(submit.mock.calls[1]?.[0]).toEqual(original);
    expect(saved.get(current.grantCommandId)).toEqual(persisted);
  });

  it('excludes an old factory command after compatible-package history proves that factory was retired', async () => {
    const current = claim();
    const { adapter, submit, history } = fixture(current);
    submit.mockRejectedValueOnce(new Error('response lost'));
    await expect(adapter.issueGrant(current, signer)).rejects.toThrow('response lost');
    history.mockResolvedValueOnce({
      transactions: [
        transaction([
          {
            exercised: {
              contractId: 'factory',
              templateId: 'old-faucet:TestTokenFaucet.Faucet:TestTokenFaucet',
              packageName: TestTokenGrant.packageName,
              choice: 'Archive',
              consuming: true,
              actingParties: ['issuer'],
              choiceArgument: {},
              exerciseResult: {},
            },
          },
        ]),
      ],
      recordTime: '2026-10-10T00:00:00Z',
      endOffset: 12n,
    });
    await expect(adapter.recoverGrant(current, signer)).rejects.toBeInstanceOf(GrantNotSubmitted);
    expect(submit).toHaveBeenCalledTimes(1);
  });
});
