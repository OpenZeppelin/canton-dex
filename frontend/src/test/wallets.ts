import type { CantonWallet } from '../wallet/types';

/**
 * A connected wallet that refuses every action unless the test supplies it.
 *
 * A test that reaches for one it did not supply fails by name, which is what
 * tells a screen apart from one that quietly opened a wallet prompt.
 */
export function testWallet(parts: Partial<CantonWallet> = {}): CantonWallet {
  const refuse = (name: string) => () =>
    Promise.reject(new Error(`${name} is not part of this test`));
  return {
    status: () => Promise.resolve('connected'),
    connect: refuse('wallet.connect'),
    publicKey: refuse('wallet.publicKey'),
    signTopology: refuse('wallet.signTopology'),
    signTransaction: refuse('wallet.signTransaction'),
    ...parts,
  };
}
