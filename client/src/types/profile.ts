/**
 * The caller's stored account role. `DVV` is the venue authority; operators
 * manage the pools assigned to them.
 */
export type Role = 'TRADER' | 'OPERATOR' | 'DVV';

/**
 * The authenticated caller.
 *
 * The backend creates new accounts as traders and reads roles from its database.
 * A trader's `partyId` is null until onboarding confirms party registration.
 * Operator and DVV parties are linked outside trader onboarding.
 */
export interface Profile {
  accountId: string;
  displayName: string;
  role: Role;
  partyId: string | null;
}
