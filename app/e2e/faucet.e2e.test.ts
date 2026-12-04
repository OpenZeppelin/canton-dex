import { ClaimMismatch, verifyPreparedClaim } from '@canton-dex/shared/prepared-claim';
import { beforeAll, describe, expect, it } from 'vitest';
import { approveTrader, createWallet, registerParty, signInAsOperator, type Session } from './stack.js';

let operator: Session;
let poolId: string;

beforeAll(async () => {
  operator = await signInAsOperator();
  const [pool] = await operator.client.pools.listPools();
  if (!pool) throw new Error('The operator has no delegated pool: the demo bootstrap did not seed the venue');
  poolId = pool.poolId;
});

describe('the test-token faucet', () => {
  it('prepares a claim the wallet can verify, mints it for the signed hash and reports the balance', async () => {
    const { trader, id } = await approveTrader(operator, poolId);
    const wallet = await createWallet('ED25519');
    const { verifiedPartyId: partyId } = await registerParty(trader, id, wallet);
    if (!partyId) throw new Error('The registration confirmed no party');
    const [instrument] = await trader.client.faucet.listInstruments();
    if (!instrument) throw new Error('The demo bootstrap seeded no faucet');
    const amounts = [{ instrumentId: instrument.instrumentId, amount: instrument.defaultAmount }];
    expect(await trader.client.faucet.listBalances()).toEqual([]);

    const preparation = await trader.client.faucet.prepareClaim({ amounts });
    // The wallet adapter runs the same checks before the Snap signs.
    const claim = await verifyPreparedClaim(preparation, partyId);
    expect(claim.amounts).toEqual(amounts);
    expect(Buffer.from(claim.hash).toString('base64')).toBe(preparation.hash);
    for (const forged of [
      { ...preparation, grantId: 'another-grant' },
      { ...preparation, amounts: [{ instrumentId: instrument.instrumentId, amount: '0.5' }] },
      { ...preparation, hash: Buffer.alloc(32, 1).toString('base64') },
    ])
      await expect(verifyPreparedClaim(forged, partyId)).rejects.toBeInstanceOf(ClaimMismatch);
    await expect(verifyPreparedClaim(preparation, operator.subject)).rejects.toBeInstanceOf(ClaimMismatch);

    const receipt = await trader.client.faucet.submitClaim({
      grantId: preparation.grantId,
      signature: wallet.sign(preparation.hash),
    });
    expect(receipt).toEqual({ grantId: preparation.grantId, amounts });
    expect(await trader.client.faucet.loadClaim(preparation.grantId)).toEqual(receipt);
    expect(await trader.client.faucet.listBalances()).toEqual([
      {
        admin: expect.any(String) as string,
        instrumentId: instrument.instrumentId,
        available: instrument.defaultAmount,
        locked: '0',
      },
    ]);
  });
});
