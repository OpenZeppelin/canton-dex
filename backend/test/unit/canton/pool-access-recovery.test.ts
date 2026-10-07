import { describe, expect, it, vi } from 'vitest';
import { ServiceCredentials } from '../../../src/canton/credentials.js';
import { record } from '../../../src/canton/decode.js';
import { LedgerHttp } from '../../../src/canton/http.js';
import { Ledger, type CreatedEvent, type StoredCommands, type Transaction } from '../../../src/canton/ledger.js';
import { CantonPoolAccess } from '../../../src/canton/pool-access.js';
import {
  byName,
  byPackageId,
  KycAttestation,
  Pool,
  PoolAccess,
  PoolConfig,
  isExactly,
} from '../../../src/canton/packages.js';
import { AccessApprovalFailed, AccessApprovalObsolete, type AccessApproval } from '../../../src/governance/access.js';
import type { CommandJournal, PreparedCommand } from '../../../src/operations/commands.js';
import { createdEvent, transaction } from './fixtures.js';

const approval: AccessApproval = {
  id: 'request',
  poolId: 'pool',
  trader: 'trader',
  displayName: 'Trader',
  status: 'APPROVING',
  createdAt: '2026-10-07T00:00:00Z',
  updatedAt: '2026-10-07T00:00:00Z',
  operator: 'operator',
  attestationCommandId: 'attestation-command',
  accessCommandId: 'access-command',
  beginOffset: 12n,
};

function fixture() {
  const ledger = Ledger.service(
    new LedgerHttp(new URL('http://participant.invalid')),
    new ServiceCredentials(new URL('http://participant.invalid/token'), {
      userId: 'operator-user',
      clientId: 'operator-client',
      clientSecret: 'secret',
    }),
  );
  vi.spyOn(ledger, 'primaryParty').mockResolvedValue('operator');
  vi.spyOn(ledger, 'ledgerEnd').mockResolvedValue(100n);
  let currentOperator = 'operator';
  const credentials: CreatedEvent[] = [];
  const history: Transaction[] = [];
  const read = vi.spyOn(ledger, 'activeContracts').mockImplementation((_party, template) => {
    if (template === Pool)
      return Promise.resolve([createdEvent('pool', byPackageId(Pool), { dvv: 'dvv' }, { signatories: ['dvv'] })]);
    if (template === PoolConfig)
      return Promise.resolve([
        createdEvent(
          'config',
          byPackageId(PoolConfig),
          {
            poolCid: 'pool',
            dvv: 'dvv',
            venueOperator: currentOperator,
            feeBps: '30',
            initialRatio: '1',
          },
          { signatories: ['dvv'] },
        ),
      ]);
    return Promise.resolve(credentials.filter((event) => isExactly(event.templateId, template)));
  });
  vi.spyOn(ledger, 'transactions').mockImplementation(() => Promise.resolve(history));
  const saved = new Map<string, PreparedCommand>();
  const journal: CommandJournal = {
    find: (id) => Promise.resolve(saved.get(id)),
    storeOnce: (id, _kind, prepared) => {
      saved.set(id, saved.get(id) ?? prepared);
      return Promise.resolve(saved.get(id) ?? prepared);
    },
  };
  const land = (command: StoredCommands): Transaction => {
    const isKyc = command.commandId === approval.attestationCommandId;
    const template = isKyc ? KycAttestation : PoolAccess;
    const body = record(command.commands[0]?.CreateCommand, 'grant command');
    if (body.templateId !== byName(template)) throw new Error('Unexpected grant command');
    const event = createdEvent(isKyc ? 'kyc' : 'grant', byPackageId(template), body.createArguments, {
      signatories: ['operator'],
      observers: ['trader'],
    });
    credentials.push(event);
    const tx = transaction([{ created: event }], undefined, { commandId: command.commandId, offset: 100n });
    history.push(tx);
    return tx;
  };
  const submit = vi.spyOn(ledger, 'submitStored').mockImplementation((command) => Promise.resolve(land(command)));
  const access = new CantonPoolAccess(ledger, 'dvv', new Map([['operator', ledger]]), journal, { warn: vi.fn() });
  return {
    ledger,
    read,
    submit,
    access,
    credentials,
    history,
    saved,
    land,
    changeOperator: () => {
      currentOperator = 'successor';
    },
  };
}

describe('pool access approval recovery', () => {
  it('persists immutable commands with the approval original offset before dispatch', async () => {
    const { access, submit, saved } = fixture();
    await access.approve(approval);
    expect(submit).toHaveBeenCalledTimes(2);
    for (const [command] of submit.mock.calls) {
      expect(saved.has(command.commandId)).toBe(true);
      expect(command.deduplicationPeriod).toEqual({ DeduplicationOffset: { value: 12n } });
      expect(command.actAs).toEqual(['operator']);
    }
  });

  it('recovers a lost attestation response without creating another attestation', async () => {
    const { access, submit, land, credentials } = fixture();
    submit.mockImplementationOnce((command) => {
      land(command);
      return Promise.reject(new Error('response lost'));
    });
    await expect(access.approve(approval)).rejects.toThrow('response lost');
    await access.approve(approval);
    expect(submit.mock.calls.map(([command]) => command.commandId)).toEqual([
      approval.attestationCommandId,
      approval.accessCommandId,
    ]);
    expect(credentials).toHaveLength(2);
  });

  it('recovers a confirmed grant from history and never restores a subsequently revoked grant', async () => {
    const { access, submit, land, credentials } = fixture();
    submit.mockImplementation((command) => {
      const tx = land(command);
      return command.commandId === approval.accessCommandId
        ? Promise.reject(new Error('response lost'))
        : Promise.resolve(tx);
    });
    await expect(access.approve(approval)).rejects.toThrow('response lost');
    credentials.splice(0);
    await access.approve(approval);
    expect(submit).toHaveBeenCalledTimes(2);
  });

  it('replays an unconfirmed grant with the original payload and offset', async () => {
    const { access, submit, land } = fixture();
    let attempt = 0;
    submit.mockImplementation((command) => {
      attempt++;
      return attempt === 2 ? Promise.reject(new Error('offline')) : Promise.resolve(land(command));
    });
    await expect(access.approve(approval)).rejects.toThrow('offline');
    await access.approve(approval);
    expect(submit.mock.calls[1]?.[0]).toEqual(submit.mock.calls[2]?.[0]);
  });

  it('fails without recreating its attestation if it was revoked after a lost response', async () => {
    const { access, submit, land, credentials } = fixture();
    submit.mockImplementationOnce((command) => {
      land(command);
      return Promise.reject(new Error('response lost'));
    });
    await expect(access.approve(approval)).rejects.toThrow('response lost');
    credentials.splice(0);
    await expect(access.approve(approval)).rejects.toThrow('KYC was revoked');
    expect(submit).toHaveBeenCalledOnce();
  });

  it('does not replace pre-existing KYC referenced by a saved grant after revocation', async () => {
    const { access, submit, credentials } = fixture();
    credentials.push(
      createdEvent(
        'original-kyc',
        byPackageId(KycAttestation),
        {
          venueOperator: 'operator',
          trader: 'trader',
          pools: ['pool'],
        },
        { signatories: ['operator'], observers: ['trader'] },
      ),
    );
    submit.mockRejectedValueOnce(new Error('offline'));
    await expect(access.approve(approval)).rejects.toThrow('offline');
    credentials.splice(0);
    await expect(access.approve(approval)).rejects.toThrow('KYC was revoked');
    expect(submit).toHaveBeenCalledOnce();
    expect(submit.mock.calls[0]?.[0].commandId).toBe(approval.accessCommandId);
  });

  it('ends a durable preparation failure without a ledger dispatch', async () => {
    const { access, submit, saved } = fixture();
    saved.set(approval.attestationCommandId, { error: 'not prepared' });
    await expect(access.approve(approval)).rejects.toBeInstanceOf(AccessApprovalFailed);
    expect(submit).not.toHaveBeenCalled();
  });

  it('keeps unknown submissions pending and refuses an old operator approval after handover', async () => {
    const { access, submit, changeOperator } = fixture();
    submit.mockRejectedValue(new Error('offline'));
    await expect(access.approve(approval)).rejects.toThrow('offline');
    changeOperator();
    await expect(access.approve(approval)).rejects.toBeInstanceOf(AccessApprovalObsolete);
    expect(submit).toHaveBeenCalledOnce();
  });

  it('reads the access and KYC contracts at the same offset as the current operator', async () => {
    const { access, read } = fixture();
    await access.approve(approval);
    read.mockClear();
    expect((await access.current('trader', ['pool'])).get('pool')).toBe(true);
    expect(read.mock.calls.every(([, , offset]) => offset === 100n)).toBe(true);
  });
});
