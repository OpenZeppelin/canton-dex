/**
 * What the backend's account directory says about the caller. `DVV` acts for
 * the venue authority, which offers the operation of every pool to an operator.
 */
export type Role = 'TRADER' | 'OPERATOR' | 'DVV';

/**
 * The authenticated caller.
 *
 * The role comes from the backend's database, never from a token claim, and a
 * valid identity the venue has not seen before is provisioned as a trader.
 * `partyId` is null until an onboarding registers one; the venue links the
 * operator and DVV parties itself.
 */
export interface Profile {
  accountId: string;
  displayName: string;
  role: Role;
  partyId: string | null;
}
