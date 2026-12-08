import { randomUUID } from 'node:crypto';
import type { LedgerCommonSchemas } from '@canton-network/core-ledger-client-types';
import { createDexClient, type PoolSummary } from '@canton-dex/client';
import {
  decimalToUnits,
  PREPARED_TRANSACTION_HASHING_SCHEME,
  REQUEST_LIQUIDITY_DEPOSIT_CHOICE,
  unitsToDecimal,
  type DepositQuote,
} from '@canton-dex/shared';
import { verifyPreparedDeposit } from '@canton-dex/shared/prepared-request';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  approveTrader,
  backendUrl,
  createWallet,
  expectProblem,
  loadSeededVenue,
  registerParty,
  requestLedger,
  type Session,
} from './stack.js';

const settlementTimeoutMs = 30_000;

let operator: Session;
let pool: PoolSummary;

beforeAll(async () => {
  ({ operator, pool } = await loadSeededVenue());
});

describe('deposit requests', () => {
  it('requires authentication to list requests', async () => {
    const response = await fetch(`${backendUrl}/v1/deposit-requests`);
    expect(response.status).toBe(401);
    expect(response.headers.get('content-type')).toBe('application/problem+json');
  });

  it('recovers a lost deposit response and settles a wallet-submitted deposit without client reconciliation', async () => {
    const { trader, id } = await approveTrader(operator, pool.poolId);
    const { faucet, depositRequests } = trader.client;
    const wallet = await createWallet('ED25519');
    const { verifiedPartyId: partyId } = await registerParty(trader, id, wallet);
    if (!partyId) throw new Error('The registration confirmed no party');

    const { poolId, baseSymbol, quoteSymbol, lpSymbol } = pool;
    const amounts = [
      { instrumentId: baseSymbol, amount: '0.1' },
      { instrumentId: quoteSymbol, amount: '20000' },
    ];
    const funding = await faucet.prepareClaim({ amounts });
    await faucet.submitClaim({ grantId: funding.grantId, signature: wallet.sign(funding.hash) });

    const signDeposit = async (requestId: string, quote: DepositQuote) => {
      const prepared = await depositRequests.prepareDeposit(requestId, quote);
      if (prepared.outcome !== 'prepared' || prepared.wallet !== 'snap')
        throw new Error('The venue returned no Snap preparation');
      const { hash } = await verifyPreparedDeposit(prepared, quote, partyId);
      return { prepared, signature: wallet.sign(Buffer.from(hash).toString('base64')) };
    };
    const requestId = randomUUID();
    const quote = await depositRequests.quoteDeposit({ poolId, amount: '0.01', side: 'base', slippageBps: 50 });
    // The demo pool opens at 100,000 quote tokens per base token.
    expect(quote).toMatchObject({ baseAmount: '0.01', quoteAmount: '1000', baseDecimals: 6, quoteDecimals: 6 });
    const { prepared, signature } = await signDeposit(requestId, quote);
    expect(prepared.command.partyId).toBe(partyId);
    expect(await depositRequests.prepareDeposit(requestId, quote)).toEqual(prepared);

    const { depositRequests: interrupted } = createDexClient({
      baseUrl: backendUrl,
      loadAccessToken: () => trader.accessToken,
      fetchImpl: async (url, options) => {
        const response = await fetch(url, options);
        if (!response.ok) return response;
        await response.body?.cancel();
        throw new Error('Connection closed before the client received the confirmation');
      },
    });
    const { offset: beginOffsetExclusive } = await requestLedger<{ offset: number }>(trader, '/v2/state/ledger-end');
    await expect(interrupted.submitDeposit(requestId, { signature })).rejects.toMatchObject({ kind: 'network' });

    const confirmed = { outcome: 'confirmed', requestId };
    await expect.poll(() => depositRequests.reconcileDeposit(requestId)).toEqual(confirmed);
    await expect(depositRequests.prepareDeposit(requestId, quote)).resolves.toEqual(confirmed);
    await expect(depositRequests.submitDeposit(requestId, { signature })).resolves.toEqual(confirmed);
    const expectSettledBalances = (baseAvailable: string, quoteAvailable: string, mintedLp: string) =>
      expect
        .poll(async () => (await faucet.listBalances()).sort((a, b) => a.instrumentId.localeCompare(b.instrumentId)), {
          timeout: settlementTimeoutMs,
        })
        .toMatchObject(
          [
            { instrumentId: baseSymbol, available: baseAvailable, locked: '0' },
            { instrumentId: quoteSymbol, available: quoteAvailable, locked: '0' },
            { instrumentId: lpSymbol, available: mintedLp, locked: '0' },
          ].sort((a, b) => a.instrumentId.localeCompare(b.instrumentId)),
        );
    await expectSettledBalances('0.09', '19000', quote.expectedLpAmount);

    const nextRequestId = randomUUID();
    const nextQuote = await depositRequests.quoteDeposit({ ...quote.input, amount: '0.005' });
    expect(nextQuote.stateCid).not.toBe(quote.stateCid);
    const next = await signDeposit(nextRequestId, nextQuote);
    // The wallet commits directly on Canton, then disconnects before asking the DEX to reconcile.
    await requestLedger(trader, '/v2/interactive-submission/executeAndWait', {
      preparedTransaction: next.prepared.snap.preparedTransaction,
      partySignatures: {
        signatures: [
          {
            party: partyId,
            signatures: [
              {
                format: 'SIGNATURE_FORMAT_CONCAT',
                signature: next.signature,
                signedBy: wallet.fingerprint,
                signingAlgorithmSpec: 'SIGNING_ALGORITHM_SPEC_ED25519',
              },
            ],
          },
        ],
      },
      deduplicationPeriod: { Empty: {} },
      submissionId: randomUUID(),
      hashingSchemeVersion: PREPARED_TRANSACTION_HASHING_SCHEME,
    });
    const totalLp = unitsToDecimal(decimalToUnits(quote.expectedLpAmount) + decimalToUnits(nextQuote.expectedLpAmount));
    await expectSettledBalances('0.085', '18500', totalLp);

    // The trader can still see both lock exercises after their allocations were consumed.
    const { offset: endOffsetInclusive } = await requestLedger<{ offset: number }>(trader, '/v2/state/ledger-end');
    const updates = await requestLedger<LedgerCommonSchemas['JsGetUpdatesResponse'][]>(trader, '/v2/updates', {
      beginOffsetExclusive,
      endOffsetInclusive,
      updateFormat: {
        includeTransactions: {
          transactionShape: 'TRANSACTION_SHAPE_LEDGER_EFFECTS',
          eventFormat: {
            verbose: true,
            filtersByParty: {
              [partyId]: { cumulative: [{ identifierFilter: { WildcardFilter: { value: {} } } }] },
            },
          },
        },
      },
    });
    const events = updates.flatMap(({ update }) =>
      update && 'Transaction' in update ? update.Transaction.value.events : [],
    );
    const locks = events.flatMap((event) =>
      'ExercisedEvent' in event && event.ExercisedEvent.choice === REQUEST_LIQUIDITY_DEPOSIT_CHOICE
        ? [event.ExercisedEvent]
        : [],
    );
    const requestIds = [requestId, nextRequestId];
    expect(locks).toMatchObject(
      requestIds.map((id) => ({
        contractId: prepared.command.grantContractId,
        exerciseResult: {
          trader: partyId,
          terms: { requestId: id },
          baseAllocation: expect.any(String) as string,
          quoteAllocation: expect.any(String) as string,
          lpAllocation: expect.any(String) as string,
        },
      })),
    );
    const receipts = events.flatMap((event) =>
      'CreatedEvent' in event && event.CreatedEvent.templateId.endsWith(':Pool:LiquidityReceipt')
        ? [event.CreatedEvent.createArgument]
        : [],
    );
    expect(receipts).toMatchObject(
      requestIds.map((id) => ({
        requestId: id,
        poolCid: poolId,
        trader: partyId,
        outcome: { tag: 'LiquidityDeposited' },
      })),
    );
    expect(await operator.client.pools.listPools()).toContainEqual(expect.objectContaining({ poolId, lpSymbol }));
    await expectProblem(() => depositRequests.listDepositRequests(), 403);
    await expect(operator.client.depositRequests.listDepositRequests({ search: requestId })).resolves.toMatchObject({
      items: [{ requestId, status: 'confirmed', baseAmount: '0.01', quoteAmount: '1000' }],
      nextCursor: null,
    });
  });
});
