CREATE TABLE IF NOT EXISTS accounts (
    id UUID PRIMARY KEY,
    issuer TEXT NOT NULL,
    subject TEXT NOT NULL,
    display_name TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('TRADER', 'OPERATOR')),
    party_id TEXT UNIQUE,
    UNIQUE (issuer, subject)
);

CREATE TABLE IF NOT EXISTS venue_bootstrap (
    pool_id TEXT PRIMARY KEY,
    settlement_deadline TIMESTAMPTZ NOT NULL,
    begin_offset BIGINT NOT NULL CHECK (begin_offset >= 0)
);

CREATE TABLE IF NOT EXISTS bootstrap_grants (
    user_id TEXT NOT NULL,
    party_id TEXT NOT NULL,
    PRIMARY KEY (user_id, party_id)
);

CREATE TABLE IF NOT EXISTS onboardings (
    id UUID PRIMARY KEY,
    account_id UUID NOT NULL UNIQUE REFERENCES accounts(id),
    application JSONB NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    kyc_result TEXT NOT NULL CHECK (kyc_result = 'PASS'),
    party_mode TEXT NOT NULL CHECK (party_mode = 'external'),
    review_decision TEXT CHECK (review_decision IN ('APPROVED', 'REJECTED')),
    reviewed_by UUID REFERENCES accounts(id),
    reviewed_at TIMESTAMPTZ,
    approved_pools JSONB NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(approved_pools) = 'array'),
    party_hint TEXT,
    CHECK (num_nulls(review_decision, reviewed_by, reviewed_at) IN (0, 3)),
    CHECK (review_decision <> 'APPROVED' OR jsonb_array_length(approved_pools) > 0),
    CHECK (review_decision <> 'REJECTED' OR (approved_pools = '[]' AND party_hint IS NULL))
);

ALTER TABLE onboardings
    ADD COLUMN IF NOT EXISTS preparation_id UUID,
    ADD COLUMN IF NOT EXISTS topology JSONB,
    ADD COLUMN IF NOT EXISTS preparation_expires_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS party_signature TEXT,
    ADD COLUMN IF NOT EXISTS registration_attempts INTEGER CHECK (registration_attempts > 0),
    ADD COLUMN IF NOT EXISTS registration_failure TEXT CHECK (registration_failure IN ('REJECTED', 'CONFLICT', 'UNRESOLVED')),
    ADD COLUMN IF NOT EXISTS party_confirmed BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN IF NOT EXISTS issuance_command_id UUID,
    ADD COLUMN IF NOT EXISTS issuance_begin_offset BIGINT CHECK (issuance_begin_offset >= 0),
    ADD COLUMN IF NOT EXISTS issuance_unresolved BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN IF NOT EXISTS ledger_steps JSONB CHECK (jsonb_typeof(ledger_steps) = 'array' AND jsonb_array_length(ledger_steps) > 0);

CREATE UNIQUE INDEX IF NOT EXISTS onboarding_signed_party
    ON onboardings ((topology->>'partyId')) WHERE party_signature IS NOT NULL;

DO $$
BEGIN
    IF NOT EXISTS (SELECT FROM pg_constraint WHERE conrelid = 'onboardings'::regclass AND conname = 'onboarding_progress') THEN
        ALTER TABLE onboardings ADD CONSTRAINT onboarding_progress CHECK (
            num_nulls(preparation_id, topology, preparation_expires_at) IN (0, 3)
            AND (party_signature IS NULL OR preparation_id IS NOT NULL)
            AND (NOT party_confirmed OR party_signature IS NOT NULL)
            AND (registration_attempts IS NULL OR party_signature IS NOT NULL)
            AND (registration_failure IS NULL OR
                (NOT party_confirmed AND preparation_id IS NOT NULL AND (registration_failure = 'REJECTED') = (party_signature IS NULL)))
            AND num_nulls(issuance_command_id, issuance_begin_offset) IN (0, 2)
            AND (issuance_command_id IS NULL OR (party_confirmed AND review_decision IS NOT DISTINCT FROM 'APPROVED'))
            AND (ledger_steps IS NULL OR issuance_command_id IS NOT NULL)
            AND (NOT issuance_unresolved OR (party_confirmed AND ledger_steps IS NULL))
        );
    END IF;
END $$;
