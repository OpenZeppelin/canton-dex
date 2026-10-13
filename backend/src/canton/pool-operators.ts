import type { Ledger } from './ledger.js';
import { venueConfigurations } from './operator-succession.js';

/** Pool ownership is immutable at one ledger offset; every read checks the current offset. */
export class CantonPoolOperators {
  private snapshot: { readonly offset: bigint; readonly owners: Promise<ReadonlyMap<string, string>> } | undefined;
  private readSequence = 0;
  private publishedReadSequence = 0;

  constructor(
    private readonly ledger: Ledger,
    private readonly dvv: string,
  ) {}

  async read(): Promise<ReadonlyMap<string, string>> {
    const sequence = ++this.readSequence;
    const offset = await this.ledger.ledgerEnd();
    if (sequence >= this.publishedReadSequence) this.publishedReadSequence = sequence;
    if (this.snapshot?.offset === offset) {
      const cached = this.snapshot;
      const readable = await this.ledger.canReadAs([this.dvv]);
      if (this.snapshot !== cached) return this.readAt(offset);
      if (readable) return cached.owners;
      if (sequence < this.publishedReadSequence) return this.readAt(offset);
      this.snapshot = undefined;
    }
    if (sequence < this.publishedReadSequence) return this.readAt(offset);
    const owners = this.readAt(offset);
    const snapshot = { offset, owners };
    this.snapshot = snapshot;
    try {
      return await owners;
    } catch (error) {
      if (this.snapshot === snapshot) this.snapshot = undefined;
      throw error;
    }
  }

  private async readAt(offset: bigint): Promise<ReadonlyMap<string, string>> {
    const configurations = await venueConfigurations(this.ledger, this.dvv, offset, { includeCreatedEventBlob: false });
    return new Map(configurations.map(({ poolId, value }) => [poolId, value.venueOperator]));
  }
}
