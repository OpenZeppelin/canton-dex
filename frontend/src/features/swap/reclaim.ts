import { useRef } from 'react';
import { useDexClient } from '../../app/runtime';
import { useAction, useLive } from '../../app/useAsync';
import { useWalletConnection } from '../../app/walletConnection';
import type { Swap, TokenBalance } from '../../lib/api/types';
import type { WalletSigner } from '../wallet/signing';
import { instrumentLabel } from './terms';

/**
 * Signs the withdrawal of what one request still holds.
 *
 * The venue prepares it only after the settlement deadline. Only a pool the
 * trader's access opens offers it, and an answer that arrives after that
 * access lapses, or after the screen has gone, is dropped before the wallet
 * or the venue sees it.
 */
export function useSwapReclaim(
  signer: WalletSigner,
  balances: readonly TokenBalance[],
  openPoolIds: readonly string[],
) {
  const client = useDexClient();
  const { ready: walletReady } = useWalletConnection();
  const live = useLive();
  const currentPoolIds = useRef(openPoolIds);
  currentPoolIds.current = openPoolIds;
  const canReclaim = (poolId: string) => live() && currentPoolIds.current.includes(poolId);

  return useAction(async (swap: Swap) => {
    if (!walletReady || !canReclaim(swap.poolId)) return;
    const prepared = await client.swaps.prepareCancellation(swap.swapId);
    if (!canReclaim(swap.poolId)) return;
    const symbol = instrumentLabel(balances, swap.inputInstrument);
    const signature = await signer.sign(prepared, {
      operation: 'Reclaim locked input',
      tokenSymbol: symbol,
      amount: `${swap.amountIn} ${symbol}`,
      sender: swap.trader,
    });
    if (!canReclaim(swap.poolId)) return;
    return client.swaps.submitCancellation(swap.swapId, {
      preparationId: prepared.preparationId,
      signature,
    });
  });
}
