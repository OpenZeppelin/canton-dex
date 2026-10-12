import type { Ledger } from './ledger.js';
import { venueConfigurations } from './operator-succession.js';

/** Pool ownership is immutable at one ledger offset; every read checks the current offset. */
export class CantonPoolOperators {
  private snapshot: { readonly offset: bigint; readonly owners: Promise<ReadonlyMap<string, string>> } | undefined;

  constructor(
    private readonly ledger: Ledger,
    private readonly dvv: string,
  ) {}

  async read(): Promise<ReadonlyMap<string, string>> {
    const offset = await this.ledger.ledgerEnd();
    if (this.snapshot?.offset === offset) return this.snapshot.owners;
    const owners = venueConfigurations(this.ledger, this.dvv, offset).then(
      (configurations) => new Map(configurations.map(({ poolId, value }) => [poolId, value.venueOperator])),
    );
    const snapshot = { offset, owners };
    this.snapshot = snapshot;
    try {
      return await owners;
    } catch (error) {
      if (this.snapshot === snapshot) this.snapshot = undefined;
      throw error;
    }
  }
}
