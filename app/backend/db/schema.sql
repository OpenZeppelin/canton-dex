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
    preparation_id UUID,
    topology JSONB,
    preparation_expires_at TIMESTAMPTZ,
    party_signature TEXT,
    registration_attempts INTEGER CHECK (registration_attempts > 0),
    registration_failure TEXT CHECK (registration_failure IN ('REJECTED', 'CONFLICT', 'UNRESOLVED')),
    party_confirmed BOOLEAN NOT NULL DEFAULT false,
    issuance_command_id UUID,
    issuance_begin_offset BIGINT CHECK (issuance_begin_offset >= 0),
    issuance_unresolved BOOLEAN NOT NULL DEFAULT false,
    ledger_steps JSONB CHECK (jsonb_typeof(ledger_steps) = 'array' AND jsonb_array_length(ledger_steps) > 0),

    CHECK (num_nulls(review_decision, reviewed_by, reviewed_at) IN (0, 3)),
    CHECK ((review_decision IS NOT DISTINCT FROM 'APPROVED') = (approved_pools <> '[]')),
    CHECK (review_decision IS DISTINCT FROM 'REJECTED' OR party_hint IS NULL),
    CHECK (party_signature IS NULL OR (
        jsonb_typeof(topology->'partyId') IS NOT DISTINCT FROM 'string' AND (topology->>'partyId') ~ '[^[:space:]]'
    )),
    CONSTRAINT onboarding_progress CHECK (
        num_nulls(preparation_id, topology, preparation_expires_at) IN (0, 3)
        AND (NOT party_confirmed OR party_signature IS NOT NULL)
        AND (registration_attempts IS NULL OR party_signature IS NOT NULL)
        AND (registration_failure IS NULL OR
            (NOT party_confirmed AND preparation_id IS NOT NULL AND (registration_failure = 'REJECTED') = (party_signature IS NULL)))
        AND num_nulls(issuance_command_id, issuance_begin_offset) IN (0, 2)
        AND (issuance_command_id IS NULL OR (party_confirmed AND review_decision IS NOT DISTINCT FROM 'APPROVED'))
        AND (ledger_steps IS NULL OR issuance_command_id IS NOT NULL)
        AND (NOT issuance_unresolved OR (party_confirmed AND ledger_steps IS NULL))
    )
);

CREATE UNIQUE INDEX IF NOT EXISTS onboarding_signed_party
    ON onboardings ((topology->>'partyId')) WHERE party_signature IS NOT NULL;
