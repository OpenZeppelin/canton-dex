CREATE TABLE IF NOT EXISTS accounts (
    id UUID PRIMARY KEY,
    issuer TEXT NOT NULL,
    subject TEXT NOT NULL,
    display_name TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('TRADER', 'OPERATOR', 'DVV')),
    party_id TEXT UNIQUE,
    party_is_remote BOOLEAN NOT NULL DEFAULT FALSE CHECK (NOT party_is_remote OR party_id IS NOT NULL),
    UNIQUE (issuer, subject)
);

CREATE TABLE IF NOT EXISTS onboardings (
    id UUID PRIMARY KEY,
    account_id UUID NOT NULL UNIQUE REFERENCES accounts(id),
    application JSONB NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    review_decision TEXT CHECK (review_decision IN ('APPROVED', 'REJECTED')),
    reviewed_by UUID REFERENCES accounts(id),
    reviewed_at TIMESTAMPTZ,
    approved_pools JSONB NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(approved_pools) = 'array'),
    party_hint TEXT,
    preparation_id UUID,
    topology JSONB,
    preparation_expires_at TIMESTAMPTZ,
    party_signature TEXT,
    party_challenge JSONB,
    registration_attempts INTEGER CHECK (registration_attempts > 0),
    party_status TEXT CHECK (party_status IN ('PREPARED', 'SUBMITTING', 'UNRESOLVED', 'REJECTED', 'CONFLICT', 'CONFIRMED')),
    issuance_command_id UUID,
    issuance_begin_offset BIGINT CHECK (issuance_begin_offset >= 0),
    issuance_unresolved BOOLEAN NOT NULL DEFAULT false,
    ledger_steps JSONB CHECK (jsonb_typeof(ledger_steps) = 'array' AND jsonb_array_length(ledger_steps) > 0),
    -- The codes are PARTY_REGISTRATION_BLOCKS in app/shared/src/api.ts.
    registration_block TEXT CHECK (registration_block IS NULL OR (party_status IS NOT DISTINCT FROM 'REJECTED'
        AND registration_block IN ('PARTY_ALLOCATION_LIMIT', 'PARTY_ALLOCATION_DENIED', 'PARTY_SESSION_EXPIRED'))),

    CHECK (num_nulls(review_decision, reviewed_by, reviewed_at) IN (0, 3)),
    CHECK ((review_decision IS NOT DISTINCT FROM 'APPROVED') = (approved_pools <> '[]')),
    CHECK (review_decision IS DISTINCT FROM 'REJECTED' OR party_hint IS NULL),
    CHECK (party_signature IS NULL OR (
        jsonb_typeof(topology->'partyId') IS NOT DISTINCT FROM 'string' AND (topology->>'partyId') ~ '[^[:space:]]'
    )),
    CONSTRAINT onboarding_progress CHECK (
        num_nulls(preparation_id, preparation_expires_at, party_status) IN (0, 3)
        AND num_nonnulls(topology, party_challenge) = num_nonnulls(preparation_id)
        AND CASE WHEN party_challenge IS NULL THEN
            (party_signature IS NOT NULL) = COALESCE(party_status IN ('SUBMITTING', 'UNRESOLVED', 'CONFLICT', 'CONFIRMED'), false)
        ELSE
            party_signature IS NULL
            AND party_status IN ('PREPARED', 'CONFIRMED')
            AND jsonb_typeof(party_challenge->'partyId') IS NOT DISTINCT FROM 'string'
            AND (party_challenge->>'partyId') ~ '[^[:space:]]'
        END
        AND (registration_attempts IS NULL OR party_signature IS NOT NULL)
        AND num_nulls(issuance_command_id, issuance_begin_offset) IN (0, 2)
        AND (issuance_command_id IS NULL
            OR (party_status IS NOT DISTINCT FROM 'CONFIRMED' AND review_decision IS NOT DISTINCT FROM 'APPROVED'))
        AND (ledger_steps IS NULL OR issuance_command_id IS NOT NULL)
        AND (NOT issuance_unresolved OR (party_status IS NOT DISTINCT FROM 'CONFIRMED' AND ledger_steps IS NULL))
    )
);

CREATE UNIQUE INDEX IF NOT EXISTS onboarding_proven_or_signed_party
    ON onboardings ((coalesce(topology->>'partyId', party_challenge->>'partyId')))
    WHERE party_signature IS NOT NULL OR party_status = 'CONFIRMED';

CREATE TABLE IF NOT EXISTS settlements (
    command_id UUID PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('deposit', 'withdrawal', 'swap')),
    pool_id TEXT NOT NULL,
    operator_party TEXT NOT NULL,
    begin_offset BIGINT NOT NULL CHECK (begin_offset >= 0),
    result JSONB,
    created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);

CREATE UNIQUE INDEX IF NOT EXISTS settlements_open_pool
    ON settlements (pool_id) WHERE result IS NULL;

CREATE INDEX IF NOT EXISTS settlements_pool_latest
    ON settlements (pool_id, created_at DESC, command_id DESC);

CREATE INDEX IF NOT EXISTS settlements_swap_input
    ON settlements USING gin ((result->'requestResults')) WHERE kind = 'swap';

CREATE TABLE IF NOT EXISTS deposit_requests (
    id UUID PRIMARY KEY,
    trader_account_id UUID NOT NULL REFERENCES accounts(id),
    pool_id TEXT NOT NULL,
    base_amount NUMERIC(38,10) NOT NULL CHECK (base_amount > 0),
    quote_amount NUMERIC(38,10) NOT NULL CHECK (quote_amount > 0),
    preparation JSONB NOT NULL,
    confirmation JSONB,
    confirm_after TIMESTAMPTZ DEFAULT now(),
    settlement_id UUID REFERENCES settlements(command_id),
    settlement_result JSONB CHECK (settlement_result IS NULL OR settlement_id IS NOT NULL),
    return_funds_after TIMESTAMPTZ CHECK (return_funds_after IS NULL OR settlement_result IS NOT NULL),
    fund_return_failures SMALLINT NOT NULL DEFAULT 0 CHECK (fund_return_failures >= 0),
    deferred_until TIMESTAMPTZ,
    deferral_reason TEXT CHECK ((deferral_reason IS NULL) = (deferred_until IS NULL)),
    settlement_deferrals SMALLINT NOT NULL DEFAULT 0 CHECK (settlement_deferrals >= 0),
    -- The failed checks for where Canton recorded the request since the last one that ran, which back off its next check.
    record_check_failures INTEGER NOT NULL DEFAULT 0 CHECK (record_check_failures >= 0),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS deposit_requests_pool_order
    ON deposit_requests (pool_id, created_at DESC, id ASC);

CREATE INDEX IF NOT EXISTS deposit_requests_pending_confirmation
    ON deposit_requests (confirm_after, id) WHERE confirmation IS NULL AND confirm_after IS NOT NULL;

CREATE INDEX IF NOT EXISTS deposit_requests_settlement_queue
    ON deposit_requests (pool_id, created_at, id) WHERE confirmation IS NOT NULL AND settlement_id IS NULL;

CREATE INDEX IF NOT EXISTS deposit_requests_fund_return
    ON deposit_requests (return_funds_after, id) WHERE return_funds_after IS NOT NULL;

-- The tolerance bound is MAX_LIQUIDITY_BPS in app/shared/src/api/liquidity.ts.
CREATE TABLE IF NOT EXISTS withdrawal_requests (
    id UUID PRIMARY KEY,
    trader_account_id UUID NOT NULL REFERENCES accounts(id),
    pool_id TEXT NOT NULL,
    lp_amount NUMERIC(38,10) NOT NULL CHECK (lp_amount > 0),
    tolerance_bps INTEGER NOT NULL CHECK (tolerance_bps BETWEEN 0 AND 5000),
    preparation JSONB NOT NULL,
    confirmation JSONB,
    confirm_after TIMESTAMPTZ DEFAULT now(),
    settlement_id UUID REFERENCES settlements(command_id),
    settlement_result JSONB CHECK (settlement_result IS NULL OR settlement_id IS NOT NULL),
    return_funds_after TIMESTAMPTZ CHECK (return_funds_after IS NULL OR settlement_result IS NOT NULL),
    fund_return_failures SMALLINT NOT NULL DEFAULT 0 CHECK (fund_return_failures >= 0),
    deferred_until TIMESTAMPTZ,
    deferral_reason TEXT CHECK ((deferral_reason IS NULL) = (deferred_until IS NULL)),
    settlement_deferrals SMALLINT NOT NULL DEFAULT 0 CHECK (settlement_deferrals >= 0),
    record_check_failures INTEGER NOT NULL DEFAULT 0 CHECK (record_check_failures >= 0),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS withdrawal_requests_pool_order
    ON withdrawal_requests (pool_id, created_at DESC, id ASC);

CREATE INDEX IF NOT EXISTS withdrawal_requests_pending_confirmation
    ON withdrawal_requests (confirm_after, id) WHERE confirmation IS NULL AND confirm_after IS NOT NULL;

CREATE INDEX IF NOT EXISTS withdrawal_requests_settlement_queue
    ON withdrawal_requests (pool_id, created_at, id) WHERE confirmation IS NOT NULL AND settlement_id IS NULL;

CREATE INDEX IF NOT EXISTS withdrawal_requests_fund_return
    ON withdrawal_requests (return_funds_after, id) WHERE return_funds_after IS NOT NULL;

-- A pool the operator paused: the backend records its requests but neither settles them nor returns their funds.
CREATE TABLE IF NOT EXISTS paused_pools (
    pool_id TEXT PRIMARY KEY
);

-- Authorization reserves the pair. The proposal gets a status only when Canton confirms its CID.
CREATE TABLE IF NOT EXISTS pool_proposals (
    request_id UUID PRIMARY KEY,
    operator_account_id UUID NOT NULL REFERENCES accounts(id),
    terms JSONB NOT NULL,
    pair TEXT NOT NULL,
    ledger_user_id TEXT NOT NULL,
    seed_command JSONB NOT NULL,
    publish_by TIMESTAMPTZ DEFAULT (clock_timestamp() + interval '5 minutes'),
    base_allocation_cid TEXT,
    quote_allocation_cid TEXT,
    proposal_command JSONB,
    command_rejected BOOLEAN NOT NULL DEFAULT FALSE,
    proposal_cid TEXT UNIQUE,
    acceptance_command JSONB,
    creation JSONB,
    base_recovery_update_id TEXT,
    quote_recovery_update_id TEXT,
    -- A seed allocation stays open from its funding until the operator recovers it.
    open_seed BOOLEAN NOT NULL GENERATED ALWAYS AS (
        (base_allocation_cid IS NOT NULL AND base_recovery_update_id IS NULL)
        OR (quote_allocation_cid IS NOT NULL AND quote_recovery_update_id IS NULL)) STORED,
    status TEXT CHECK (status IN ('PENDING', 'CREATED', 'REJECTED', 'WITHDRAWN', 'EXPIRED')),
    CHECK ((status IS NULL) = (proposal_cid IS NULL))
);

CREATE UNIQUE INDEX IF NOT EXISTS pool_proposals_open_pair
    ON pool_proposals ((terms->>'dvv'), pair)
    WHERE status IN ('PENDING', 'EXPIRED')
       OR (status IS NULL AND publish_by IS NOT NULL AND (NOT command_rejected OR open_seed));

-- The transaction the venue prepared for a Snap to sign, once per request ID.
CREATE TABLE IF NOT EXISTS swap_snap_preparations (
    trader_party TEXT NOT NULL,
    grant_cid TEXT NOT NULL,
    request_id UUID NOT NULL,
    preparation JSONB NOT NULL,
    PRIMARY KEY (trader_party, grant_cid, request_id)
);

CREATE TABLE IF NOT EXISTS swap_requests (
    input_allocation TEXT PRIMARY KEY,
    output_allocation TEXT UNIQUE NOT NULL CHECK (output_allocation <> input_allocation),
    trader_party TEXT NOT NULL,
    pool_id TEXT NOT NULL,
    grant_id TEXT NOT NULL,
    terms JSONB NOT NULL,
    swap_id TEXT NOT NULL,
    update_id TEXT NOT NULL,
    ledger_offset BIGINT NOT NULL CHECK (ledger_offset > 0),
    node_id INTEGER NOT NULL CHECK (node_id >= 0),
    created_at TIMESTAMPTZ NOT NULL,
    input_withdrawal_update_id TEXT,
    output_withdrawal_update_id TEXT,
    input_recovery_preparation JSONB,
    output_recovery_preparation JSONB,
    settlement_id UUID REFERENCES settlements(command_id),
    deferred_until TIMESTAMPTZ,
    deferral_reason TEXT CHECK ((deferral_reason IS NULL) = (deferred_until IS NULL)),
    settlement_deferrals SMALLINT NOT NULL DEFAULT 0 CHECK (settlement_deferrals >= 0),
    cancel_reason TEXT CHECK (cancel_reason IN ('Access', 'Terms', 'Deadline', 'Limit')),
    UNIQUE (update_id, node_id)
);

CREATE INDEX IF NOT EXISTS swap_requests_trader_order ON swap_requests (trader_party, ledger_offset DESC, node_id);
CREATE INDEX IF NOT EXISTS swap_requests_pool_order ON swap_requests (pool_id, ledger_offset DESC, node_id);

CREATE TABLE IF NOT EXISTS swap_history_cursors (
    dvv TEXT PRIMARY KEY,
    ledger_offset BIGINT NOT NULL CHECK (ledger_offset >= 0)
);
