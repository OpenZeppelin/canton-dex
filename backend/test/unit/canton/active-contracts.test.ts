import { describe, expect, it } from 'vitest';
import { ServiceCredentials } from '../../../src/canton/credentials.js';
import { LedgerHttp } from '../../../src/canton/http.js';
import { Ledger, type ActiveContractOptions } from '../../../src/canton/ledger.js';
import { byName, byPackageId, HoldingInterface, TokenRules, type DamlName } from '../../../src/canton/packages.js';
import { at } from '../../support/json.js';
import { participantFixture } from './fixtures/http.js';

const OPERATOR = { userId: 'operator', clientId: 'operator', clientSecret: 'unused' };

describe('caller active contracts', () => {
  const participant = participantFixture();

  /** Caller reads relay each token and preserve the snapshot and requested fields. */
  async function checkReads(
    template: DamlName,
    interfaceName?: DamlName,
    options?: ActiveContractOptions,
  ): Promise<void> {
    const includeCreatedEventBlob = options?.includeCreatedEventBlob ?? true;
    const createArgument = { issuer: 'issuer', amount: '12.3' };
    const viewValue = { owner: 'trader', amount: '12.3' };
    const blob = Buffer.from('opaque-participant-blob').toString('base64');
    const event = {
      offset: 5,
      nodeId: 0,
      contractId: 'holding-cid',
      templateId: `concrete-issuer-package:${template.module}:${template.entity}`,
      createArgument,
      ...(includeCreatedEventBlob ? { createdEventBlob: blob } : {}),
      interfaceViews:
        interfaceName === undefined
          ? []
          : [{ interfaceId: byPackageId(HoldingInterface), viewStatus: { code: 0, message: '' }, viewValue }],
      witnessParties: ['trader'],
      signatories: ['issuer'],
      observers: [],
      createdAt: '2026-01-01T00:00:00Z',
      packageName: template.packageName,
      representativePackageId: 'concrete-issuer-package',
      acsDelta: true,
    };
    await participant.open({
      'GET /v2/state/ledger-end': () => ({ body: { offset: 88 } }),
      'POST /v2/state/active-contracts': () => ({
        body: [
          {
            contractEntry: {
              JsActiveContract: { createdEvent: event, synchronizerId: 'sync', reassignmentCounter: 0 },
            },
          },
        ],
      }),
    });
    const ledger = Ledger.service(
      new LedgerHttp(participant.url),
      new ServiceCredentials(new URL('http://127.0.0.1:1'), OPERATOR),
    );
    expect(await ledger.forCaller('end-token').ledgerEnd()).toBe(88n);
    const read = (token: string, offset?: bigint) =>
      interfaceName === undefined
        ? ledger.forCaller(token).activeContracts('trader', template, offset, options)
        : ledger.forCaller(token).activeInterfaceContracts('trader', interfaceName, offset, options);
    for (const contracts of [await read('fixed-token', 77n), await read('fresh-token')]) {
      expect(contracts).toHaveLength(1);
      expect(contracts[0]).toMatchObject({
        contractId: 'holding-cid',
        templateId: event.templateId,
        createArgument,
        signatories: ['issuer'],
        createdEventBlob: includeCreatedEventBlob ? blob : '',
        interfaceViews: event.interfaceViews.map((view) => ({
          interfaceId: view.interfaceId,
          statusCode: 0,
          value: viewValue,
        })),
      });
    }
    expect(participant.exchanges.map((exchange) => exchange.authorization)).toEqual([
      'Bearer end-token',
      'Bearer fixed-token',
      'Bearer fresh-token',
      'Bearer fresh-token',
    ]);
    const requests = participant.exchanges
      .filter((exchange) => exchange.path === '/v2/state/active-contracts')
      .map((exchange) => exchange.body);
    expect(requests.map((request) => at(request, 'activeAtOffset'))).toEqual([77, 88]);
    for (const request of requests) {
      const filters = at(request, 'eventFormat', 'filtersByParty');
      expect(Object.keys(filters ?? {})).toEqual(['trader']);
      const expected =
        interfaceName === undefined
          ? { TemplateFilter: { value: { templateId: byName(template), includeCreatedEventBlob } } }
          : {
              InterfaceFilter: {
                value: {
                  interfaceId: byName(interfaceName),
                  includeInterfaceView: true,
                  includeCreatedEventBlob,
                },
              },
            };
      expect(at(filters, 'trader')).toEqual({ cumulative: [{ identifierFilter: expected }] });
      expect(at(request, 'eventFormat', 'verbose')).toBe(true);
    }
  }

  it('reads with fresh caller tokens, fixed offsets and canonical disclosure blobs', async () => {
    await checkReads({
      packageName: 'package',
      packageId: 'concrete-issuer-package',
      module: 'Test',
      entity: 'Holding',
    });
  });

  it('filters issuer templates by explicit package name', async () => {
    await checkReads(TokenRules);
    expect(byName(TokenRules)).toBe('#openzeppelin-token-cip112-v1:OpenZeppelin.Token.Cip112.V1.Registry:TokenRules');
  });

  it('reads interfaces with foreign template views, the caller token and the disclosure blob', async () => {
    await checkReads(
      { packageName: 'foreign', packageId: 'foreign-package', module: 'Issuer.Asset', entity: 'Balance' },
      HoldingInterface,
    );
  });

  it('can omit template disclosure blobs while retaining the caller, arguments and contract identity', async () => {
    await checkReads(TokenRules, undefined, { includeCreatedEventBlob: false });
  });

  it('can omit interface disclosure blobs while retaining complete views and the caller token', async () => {
    await checkReads(
      { packageName: 'foreign', packageId: 'foreign-package', module: 'Issuer.Asset', entity: 'Balance' },
      HoldingInterface,
      { includeCreatedEventBlob: false },
    );
  });

  it.each(['template', 'interface'] as const)(
    'keeps the caller, snapshot and omitted blobs across every %s page',
    async (kind) => {
      const viewValue = { owner: 'trader', amount: '1.5' };
      const contract = (index: number) => ({
        contractEntry: {
          JsActiveContract: {
            createdEvent: {
              offset: 5,
              contractId: `contract-${String(index)}`,
              templateId: byPackageId(TokenRules),
              createArgument: { index },
              interfaceViews:
                kind === 'interface'
                  ? [{ interfaceId: byPackageId(HoldingInterface), viewStatus: { code: 0 }, viewValue }]
                  : [],
              signatories: ['issuer'],
              observers: ['trader'],
              createdAt: '2026-01-01T00:00:00Z',
            },
          },
        },
        streamContinuationToken: `after-${String(index)}`,
      });
      await participant.open({
        'GET /v2/state/ledger-end': () => ({ body: { offset: 88 } }),
        'POST /v2/state/active-contracts': ({ body }) => ({
          body:
            at(body, 'streamContinuationToken') === undefined
              ? Array.from({ length: 200 }, (_, index) => contract(index))
              : [contract(200)],
        }),
      });
      const ledger = Ledger.service(
        new LedgerHttp(participant.url),
        new ServiceCredentials(new URL('http://127.0.0.1:1'), OPERATOR),
      ).forCaller('paginated-token');
      const options = { includeCreatedEventBlob: false };
      const contracts =
        kind === 'template'
          ? await ledger.activeContracts('trader', TokenRules, undefined, options)
          : await ledger.activeInterfaceContracts('trader', HoldingInterface, undefined, options);

      expect(contracts.map((event) => event.contractId)).toEqual(
        Array.from({ length: 201 }, (_, index) => `contract-${String(index)}`),
      );
      expect(contracts.map((event) => event.createArgument)).toEqual(
        Array.from({ length: 201 }, (_, index) => ({ index })),
      );
      expect(contracts.every((event) => event.createdEventBlob === '')).toBe(true);
      if (kind === 'interface')
        expect(contracts.every((event) => event.interfaceViews[0]?.value !== undefined)).toBe(true);
      const reads = participant.exchanges.filter((exchange) => exchange.path === '/v2/state/active-contracts');
      expect(reads.map((exchange) => at(exchange.body, 'streamContinuationToken'))).toEqual([undefined, 'after-199']);
      expect(reads.map((exchange) => at(exchange.body, 'activeAtOffset'))).toEqual([88, 88]);
      expect(at(reads[1]?.body, 'eventFormat')).toEqual(at(reads[0]?.body, 'eventFormat'));
      const expected =
        kind === 'template'
          ? { TemplateFilter: { value: { templateId: byName(TokenRules), includeCreatedEventBlob: false } } }
          : {
              InterfaceFilter: {
                value: {
                  interfaceId: byName(HoldingInterface),
                  includeInterfaceView: true,
                  includeCreatedEventBlob: false,
                },
              },
            };
      expect(at(reads[0]?.body, 'eventFormat')).toEqual({
        filtersByParty: { trader: { cumulative: [{ identifierFilter: expected }] } },
        verbose: true,
      });
      expect(participant.exchanges.map((exchange) => exchange.authorization)).toEqual([
        'Bearer paginated-token',
        'Bearer paginated-token',
        'Bearer paginated-token',
      ]);
    },
  );
});
