import { WalletRejected } from '../operations/wallet-ports.js';
/** Ledger evidence that a swap command did not commit. */
export class SwapRejected extends WalletRejected {}
