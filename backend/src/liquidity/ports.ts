import { WalletRejected } from '../operations/wallet-ports.js';
/** Ledger evidence that a liquidity command did not commit. */
export class LiquidityRejected extends WalletRejected {}
