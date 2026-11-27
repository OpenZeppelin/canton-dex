import type { Onboarding, OnboardingStatus, Review } from '@canton-dex/shared';
import type { Selectable } from 'kysely';
import type { OnboardingsTable } from '../platform/database.js';
import { HttpError } from '../platform/errors.js';

export type OnboardingRow = Selectable<OnboardingsTable>;

/** Formats PostgreSQL UTC `timestamptz` text, such as `2026-09-23 10:11:12.1234+00`, as an ISO instant. */
function isoInstant(timestamptz: string): string {
  const [, date, time, fraction = ''] =
    /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})(?:\.(\d{1,6}))?\+00$/.exec(timestamptz) ?? [];
  if (!date || !time) throw new Error(`Unexpected PostgreSQL timestamp ${timestamptz}`);
  const digits = fraction.replace(/0+$/, '');
  return `${date}T${time}${digits && `.${digits.padEnd(Math.ceil(digits.length / 3) * 3, '0')}`}Z`;
}

export function isExpired(isoTimestamp: string): boolean {
  return Date.parse(isoTimestamp) <= Date.now();
}

function onboardingStatus(row: OnboardingRow): OnboardingStatus {
  const { review_decision: decision, party_status: partyStatus } = row;
  if (decision === null) return partyStatus === 'CONFIRMED' ? 'AWAITING_REVIEW' : 'AWAITING_REVIEW_AND_PARTY';
  if (decision === 'REJECTED') return 'REJECTED';
  if (row.ledger_steps) return 'COMPLETED';
  if (partyStatus === null || partyStatus === 'PREPARED') return 'AWAITING_PARTY';
  if (partyStatus !== 'CONFIRMED') return `PARTY_${partyStatus}`;
  if (row.issuance_unresolved) return 'LEDGER_UNRESOLVED';
  return row.issuance_command_id ? 'LEDGER_SUBMITTING' : 'LEDGER_PENDING';
}

/** An ASCII party hint suggested from the legal name, within the approved hint syntax. */
function suggestPartyHint(legalName: string): string {
  const name = legalName
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return `dex_${name || 'trader'}`.slice(0, 64);
}

/** Builds the API record. `schema.sql` guarantees that each group of columns read here is set together. */
export function toOnboarding(row: OnboardingRow): Onboarding {
  return {
    id: row.id,
    accountId: row.account_id,
    application: row.application,
    status: onboardingStatus(row),
    createdAt: isoInstant(row.created_at),
    review:
      row.review_decision && row.reviewed_by && row.reviewed_at
        ? {
            decision: row.review_decision,
            approvedPoolIds: row.approved_pools,
            partyHint: row.party_hint,
            reviewedBy: row.reviewed_by,
            reviewedAt: isoInstant(row.reviewed_at),
          }
        : null,
    party:
      row.topology && row.preparation_id && row.preparation_expires_at && row.party_status
        ? {
            ...row.topology,
            preparationId: row.preparation_id,
            expiresAt: isoInstant(row.preparation_expires_at),
            status: row.party_status,
          }
        : null,
    ledgerSteps: row.ledger_steps ?? [],
    suggestedPartyHint:
      (row.party_status === 'CONFIRMED' && row.party_hint) || suggestPartyHint(row.application.legalName),
  };
}

export function requireApproval(onboarding: Onboarding): Review {
  if (onboarding.review?.decision !== 'APPROVED')
    throw new HttpError(409, 'The venue must approve this application first');
  return onboarding.review;
}
