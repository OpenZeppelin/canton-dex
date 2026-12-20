/** The test-token faucet: a trader with a verified party claims the demo pools' tokens, with either wallet. */
import type { FaucetPreparation } from '@canton-dex/client';
import { verifyPreparedClaim } from '@canton-dex/shared/prepared-claim';
import { beforeAll, describe, expect, it } from 'vitest';
import { claimCip103Grant, linkCip103Trader } from './cip103-wallet.js';
import { expectProblem, loadSeededVenue, registerVerifiedTrader, type Session } from './stack.js';

let operator: Session;
let poolId: string;

beforeAll(async () => {
  ({
    operator,
    pool: { poolId },
  } = await loadSeededVenue());
});

/** The first instrument the faucet hands out, and a claim of its default amount. */
async function loadDefaultClaim({ client }: Session) {
  const [instrument] = await client.faucet.listInstruments();
  if (!instrument) throw new Error('The demo bootstrap seeded no faucet');
  return { instrument, amounts: [{ instrumentId: instrument.instrumentId, amount: instrument.defaultAmount }] };
}

describe.concurrent('the test-token faucet', () => {
  it('prepares a claim the Snap wallet can verify, mints it for the signed hash and reports the balance', async () => {
    const { trader, wallet, partyId } = await registerVerifiedTrader(operator, poolId);
    const { instrument, amounts } = await loadDefaultClaim(trader);
    expect(await trader.client.faucet.listBalances()).toEqual([]);

    const preparation = await trader.client.faucet.prepareSnapClaim({ amounts });
    // The wallet adapter runs the same checks before the Snap signs.
    const claim = await verifyPreparedClaim(preparation, partyId);
    expect(claim.amounts).toEqual(amounts);
    expect(Buffer.from(claim.hash).toString('base64')).toBe(preparation.hash);
    const forgeries: [FaucetPreparation, string, string][] = [
      [{ ...preparation, grantId: 'another-grant' }, partyId, 'The grant is not the one requested'],
      [
        { ...preparation, amounts: [{ instrumentId: instrument.instrumentId, amount: '0.5' }] },
        partyId,
        'The grant holds other amounts than the venue described',
      ],
      [
        { ...preparation, hash: Buffer.alloc(32, 1).toString('base64') },
        partyId,
        'The hash is not the hash of the prepared claim',
      ],
      [preparation, operator.subject, 'The claim does not act as this party alone'],
    ];
    const outcomes = await Promise.all(
      forgeries.map(([forged, party]) =>
        verifyPreparedClaim(forged, party).then(
          () => 'verified',
          (error: unknown) => (error instanceof Error ? error.message : error),
        ),
      ),
    );
    expect(outcomes).toEqual(forgeries.map(([, , message]) => message));

    const receipt = await trader.client.faucet.submitSnapClaim({
      grantId: preparation.grantId,
      signature: wallet.sign(preparation.hash),
    });
    expect(receipt).toEqual({ grantId: preparation.grantId, amounts });
    expect(await trader.client.faucet.findClaim(preparation.grantId)).toEqual(receipt);
    expect(await trader.client.faucet.listBalances()).toEqual([
      {
        admin: expect.any(String) as string,
        instrumentId: instrument.instrumentId,
        available: instrument.defaultAmount,
        locked: '0',
        largestUnlocked: instrument.defaultAmount,
      },
    ]);
  });

  it('refuses an amount the faucet does not grant, and a claim a newer one replaced', async () => {
    const { trader, wallet } = await registerVerifiedTrader(operator, poolId);
    const { instrument, amounts } = await loadDefaultClaim(trader);
    const { faucet } = trader.client;

    const tooMuch = [{ instrumentId: instrument.instrumentId, amount: `${instrument.maxAmount}1` }];
    await expectProblem(() => faucet.prepareSnapClaim({ amounts: tooMuch }), 400, 'AMOUNT_NOT_GRANTED');
    const replaced = await faucet.prepareSnapClaim({ amounts });
    const current = await faucet.prepareSnapClaim({ amounts });

    await expectProblem(
      () => faucet.submitSnapClaim({ grantId: replaced.grantId, signature: wallet.sign(replaced.hash) }),
      409,
      'CLAIM_EXPIRED',
    );
    await expect(
      faucet.submitSnapClaim({ grantId: current.grantId, signature: wallet.sign(current.hash) }),
    ).resolves.toEqual({ grantId: current.grantId, amounts });
  });

  it('mints a CIP-0103 wallet the grant it claims, and refuses it the Snap claim', async () => {
    const trader = await linkCip103Trader(operator, poolId);
    const { instrument, amounts } = await loadDefaultClaim(trader);
    await expectProblem(() => trader.client.faucet.prepareSnapClaim({ amounts }), 409, 'PARTY_REQUIRED');

    const grant = await claimCip103Grant(trader, { amounts });

    expect(grant.partyId).toBe(trader.partyId);
    expect(await trader.client.faucet.findClaim(grant.grantId)).toEqual({ grantId: grant.grantId, amounts });
    expect(await trader.client.faucet.listBalances()).toMatchObject([
      {
        instrumentId: instrument.instrumentId,
        available: instrument.defaultAmount,
        locked: '0',
        largestUnlocked: instrument.defaultAmount,
      },
    ]);
  });
});
