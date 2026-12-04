export type Role = 'TRADER' | 'OPERATOR';

/** `partyId` is null until the trader has a verified party. */
export interface Profile {
  accountId: string;
  displayName: string;
  role: Role;
  partyId: string | null;
}
