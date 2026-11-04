CREATE TABLE IF NOT EXISTS accounts (
    id UUID PRIMARY KEY,
    issuer TEXT NOT NULL,
    subject TEXT NOT NULL,
    display_name TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('TRADER', 'OPERATOR', 'DVV')),
    party_id TEXT UNIQUE,
    UNIQUE (issuer, subject)
);

CREATE TABLE IF NOT EXISTS fixture_parties (
    name TEXT PRIMARY KEY,
    party_id TEXT NOT NULL UNIQUE,
    ledger_user_id TEXT NOT NULL UNIQUE,
    ledger_client_id TEXT NOT NULL UNIQUE
);

CREATE TABLE IF NOT EXISTS pools (
    pool_id TEXT PRIMARY KEY,
    config_id TEXT NOT NULL UNIQUE,
    state_id TEXT NOT NULL UNIQUE,
    package_id TEXT NOT NULL,
    name TEXT NOT NULL,
    active BOOLEAN NOT NULL DEFAULT false,
    paused_at TIMESTAMPTZ,
    operator_change_from TEXT,
    settings JSONB,
    created_at TIMESTAMPTZ,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CHECK (operator_change_from IS NULL OR paused_at IS NOT NULL)
);

CREATE TABLE IF NOT EXISTS onboardings (
    id UUID PRIMARY KEY,
    account_id UUID NOT NULL UNIQUE REFERENCES accounts(id),
    application JSONB NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    review_decision TEXT CHECK (review_decision IN ('APPROVED', 'REJECTED')),
    reviewed_by UUID REFERENCES accounts(id),
    reviewed_at TIMESTAMPTZ,
    approved_pools JSONB NOT NULL DEFAULT '[]',
    preparation_id UUID UNIQUE,
    prepared_party_id TEXT,
    party_confirmed_at TIMESTAMPTZ,
    party_mode TEXT NOT NULL DEFAULT 'participant-test' CHECK (party_mode IN ('participant-test', 'external')),
    party_hint TEXT,
    public_key TEXT,
    public_key_fingerprint TEXT,
    multi_hash TEXT,
    synchronizer_id TEXT,
    topology_transactions JSONB,
    party_status TEXT CHECK (party_status IN ('PREPARED', 'SUBMITTING', 'CONFIRMED', 'UNRESOLVED', 'CONFLICT')),
    prepared_participant_id TEXT
);

CREATE UNIQUE INDEX IF NOT EXISTS external_prepared_party ON onboardings(prepared_party_id)
    WHERE party_mode = 'external';

CREATE TABLE IF NOT EXISTS onboarding_steps (
    onboarding_id UUID NOT NULL REFERENCES onboardings(id),
    step_key TEXT NOT NULL,
    command_id UUID NOT NULL UNIQUE,
    status TEXT NOT NULL CHECK (status IN ('PENDING', 'SUBMITTING', 'CONFIRMED', 'UNRESOLVED')),
    contract_id TEXT UNIQUE,
    begin_offset BIGINT,
    update_id TEXT,
    issuer TEXT,
    PRIMARY KEY (onboarding_id, step_key),
    CHECK ((status = 'CONFIRMED') = (contract_id IS NOT NULL))
);

CREATE TABLE IF NOT EXISTS pool_access_requests (
    id UUID PRIMARY KEY,
    account_id UUID NOT NULL REFERENCES accounts(id),
    pool_id TEXT NOT NULL REFERENCES pools(pool_id),
    trader TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('PENDING','APPROVING','APPROVED','REJECTED','FAILED')),
    error TEXT,
    operator TEXT,
    attestation_command_id UUID NOT NULL UNIQUE,
    access_command_id UUID NOT NULL UNIQUE,
    begin_offset BIGINT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CHECK (status NOT IN ('APPROVING','APPROVED') OR (operator IS NOT NULL AND begin_offset IS NOT NULL))
);

CREATE UNIQUE INDEX IF NOT EXISTS pending_pool_access_request ON pool_access_requests(account_id,pool_id)
    WHERE status IN ('PENDING','APPROVING');

CREATE TABLE IF NOT EXISTS venue_configuration (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    synchronizer_id TEXT NOT NULL,
    participant_id TEXT
);

CREATE TABLE IF NOT EXISTS pool_proposals (
    id UUID PRIMARY KEY,
    name TEXT NOT NULL,
    settings JSONB NOT NULL,
    factory_id TEXT NOT NULL,
    proposed_by UUID NOT NULL REFERENCES accounts(id),
    status TEXT NOT NULL CHECK (status IN ('SUBMITTING', 'PENDING', 'CREATED', 'REJECTED', 'WITHDRAWN', 'UNRESOLVED', 'FAILED')),
    command_id UUID NOT NULL UNIQUE,
    begin_offset BIGINT NOT NULL,
    proposal_cid TEXT UNIQUE,
    pool_id TEXT REFERENCES pools(pool_id),
    update_id TEXT,
    error TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS pool_proposal_decisions (
    proposal_id UUID PRIMARY KEY REFERENCES pool_proposals(id),
    action TEXT NOT NULL CHECK (action IN ('accept', 'reject')),
    initial_ratio TEXT,
    lp_allocation_factory TEXT,
    lp_settlement_factory TEXT,
    CHECK ((action = 'accept' AND initial_ratio IS NOT NULL
            AND lp_allocation_factory IS NOT NULL AND lp_settlement_factory IS NOT NULL)
        OR (action = 'reject' AND initial_ratio IS NULL
            AND lp_allocation_factory IS NULL AND lp_settlement_factory IS NULL))
);

CREATE TABLE IF NOT EXISTS pool_pair_claims (
    pair_key TEXT PRIMARY KEY,
    proposal_id UUID UNIQUE REFERENCES pool_proposals(id),
    pool_id TEXT REFERENCES pools(pool_id),
    CHECK (proposal_id IS NOT NULL OR pool_id IS NOT NULL)
);

CREATE TABLE IF NOT EXISTS pool_queues (
    pool_id TEXT PRIMARY KEY REFERENCES pools(pool_id),
    active_settlement_id UUID,
    last_processed_family TEXT CHECK (last_processed_family IN ('swap','deposit','withdraw')),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS pool_request_queues (
    pool_id TEXT NOT NULL REFERENCES pools(pool_id),
    family TEXT NOT NULL CHECK (family IN ('swap','deposit','withdraw')),
    automatic_enabled BOOLEAN NOT NULL DEFAULT false,
    batch_size INTEGER NOT NULL DEFAULT 5 CHECK (batch_size>0),
    policy_version BIGINT NOT NULL DEFAULT 0,
    next_sequence BIGINT NOT NULL DEFAULT 0,
    blocked_version TEXT,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (pool_id,family)
);

CREATE TABLE IF NOT EXISTS request_quotes (
    id UUID PRIMARY KEY,
    account_id UUID NOT NULL REFERENCES accounts(id),
    family TEXT NOT NULL CHECK (family IN ('swap','deposit','withdraw')),
    payload JSONB NOT NULL,
    UNIQUE (id,account_id,family)
);

CREATE TABLE IF NOT EXISTS requests (
    id UUID PRIMARY KEY,
    account_id UUID NOT NULL REFERENCES accounts(id),
    quote_id UUID NOT NULL UNIQUE,
    family TEXT NOT NULL CHECK (family IN ('swap','deposit','withdraw')),
    terms JSONB NOT NULL,
    status TEXT NOT NULL,
    arrival_sequence BIGINT,
    settlement_id UUID,
    amount_out TEXT,
    result JSONB,
    allocation_cids JSONB NOT NULL DEFAULT '[]',
    cancellation JSONB,
    deferred_at TIMESTAMPTZ,
    update_id TEXT,
    error_code TEXT,
    error TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    submitted_at TIMESTAMPTZ,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    FOREIGN KEY (quote_id,account_id,family) REFERENCES request_quotes(id,account_id,family),
    CHECK (status IN ('PREPARED','SUBMITTING','UNRESOLVED','READY','BLOCKED','SETTLING','SETTLED','EXPIRED','FAILED','CANCELLING','CANCELLED')
      OR family='swap' AND status IN ('WITHDRAWING','WITHDRAWAL_UNRESOLVED','WITHDRAWN')
      OR family IN ('deposit','withdraw') AND status IN ('RECOVERING','RECOVERY_UNRESOLVED','RECOVERED')),
    CHECK (family='swap' AND result IS NULL OR family<>'swap' AND amount_out IS NULL)
);

CREATE UNIQUE INDEX IF NOT EXISTS request_queue_sequence ON requests ((terms->>'poolId'),family,arrival_sequence)
    WHERE arrival_sequence IS NOT NULL;
CREATE INDEX IF NOT EXISTS request_owner_activity ON requests(account_id,created_at DESC,id DESC);
CREATE INDEX IF NOT EXISTS request_owner_family_activity ON requests(account_id,family,created_at DESC,id DESC);

CREATE TABLE IF NOT EXISTS request_preparations (
    id UUID PRIMARY KEY,
    request_id UUID NOT NULL REFERENCES requests(id),
    command_id UUID NOT NULL UNIQUE,
    action TEXT NOT NULL CHECK (action IN ('SUBMIT','RECOVER')),
    signing JSONB NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('PREPARED','SUBMITTING','UNRESOLVED','CONFIRMED','FAILED')),
    signature TEXT,
    begin_offset BIGINT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS request_initial_preparation ON request_preparations(request_id) WHERE action='SUBMIT';

CREATE TABLE IF NOT EXISTS settlement_batches (
    id UUID PRIMARY KEY,
    pool_id TEXT NOT NULL REFERENCES pools(pool_id),
    trigger TEXT NOT NULL CHECK (trigger IN ('MANUAL','AUTOMATIC')),
    status TEXT NOT NULL CHECK (status IN ('PREPARING','SUBMITTING','UNRESOLVED','CONFIRMED','REJECTED','CANCELLED')),
    requests JSONB NOT NULL,
    fills JSONB NOT NULL DEFAULT '[]',
    reserves_before JSONB,
    reserves_after JSONB,
    policy_version BIGINT NOT NULL,
    command_id UUID NOT NULL UNIQUE,
    retry_of UUID REFERENCES settlement_batches(id),
    selection JSONB,
    begin_offset BIGINT NOT NULL,
    state_version TEXT NOT NULL,
    update_id TEXT,
    error_code TEXT,
    error TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS one_active_pool_settlement ON settlement_batches(pool_id) WHERE status IN ('PREPARING','SUBMITTING','UNRESOLVED');

CREATE TABLE IF NOT EXISTS market_pool_events (
    settlement_id UUID PRIMARY KEY REFERENCES settlement_batches(id),
    pool_id TEXT NOT NULL REFERENCES pools(pool_id),
    update_id TEXT NOT NULL,
    confirmed_at TIMESTAMPTZ NOT NULL,
    payload JSONB NOT NULL
);

CREATE INDEX IF NOT EXISTS market_pool_event_time ON market_pool_events(pool_id,confirmed_at,settlement_id);

CREATE TABLE IF NOT EXISTS market_pool_summaries (
    pool_id TEXT PRIMARY KEY REFERENCES pools(pool_id),
    payload JSONB NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS market_usd_prices (
    admin TEXT NOT NULL,
    instrument_id TEXT NOT NULL,
    source TEXT NOT NULL,
    observed_at TIMESTAMPTZ NOT NULL,
    expires_at TIMESTAMPTZ NOT NULL,
    usd NUMERIC NOT NULL CHECK (usd > 0),
    PRIMARY KEY (admin,instrument_id,source,observed_at),
    CHECK (expires_at >= observed_at)
);

CREATE TABLE IF NOT EXISTS operator_commands (
    id UUID PRIMARY KEY,
    kind TEXT NOT NULL,
    payload TEXT,
    error TEXT,
    CHECK ((payload IS NOT NULL AND error IS NULL) OR (payload IS NULL AND error IS NOT NULL))
);

CREATE TABLE IF NOT EXISTS test_token_configuration (
    id INTEGER PRIMARY KEY CHECK(id=1),
    issuer_party_id TEXT NOT NULL,
    rules_id TEXT NOT NULL,
    rules_created_event_blob TEXT NOT NULL,
    package_id TEXT NOT NULL,
    faucet_factory_id TEXT NOT NULL,
    synchronizer_id TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS test_token_instruments (
    symbol TEXT PRIMARY KEY,
    instrument_id TEXT UNIQUE NOT NULL,
    decimals INTEGER NOT NULL CHECK(decimals BETWEEN 0 AND 10),
    initial_claim_amount NUMERIC NOT NULL CHECK(initial_claim_amount>0)
);

CREATE TABLE IF NOT EXISTS test_token_pools (
    pair TEXT PRIMARY KEY,
    pool_id TEXT UNIQUE NOT NULL REFERENCES pools(pool_id),
    delegation_id TEXT
);

CREATE TABLE IF NOT EXISTS dev_faucet_claims (
    account_id UUID NOT NULL REFERENCES accounts(id),
    party_id TEXT NOT NULL,
    grant_id UUID PRIMARY KEY,
    amounts JSONB NOT NULL,
    signature TEXT,
    grant_command_id UUID UNIQUE NOT NULL,
    grant_cid TEXT,
    grant_begin_offset BIGINT,
    grant_status TEXT NOT NULL DEFAULT 'PENDING' CHECK(grant_status IN ('PENDING','SUBMITTING','UNRESOLVED','CONFIRMED')),
    preparation_id UUID UNIQUE,
    prepared_transaction TEXT,
    prepared_hash TEXT,
    hashing_scheme_version INTEGER,
    expires_at TIMESTAMPTZ,
    claim_begin_offset BIGINT,
    status TEXT NOT NULL DEFAULT 'AVAILABLE' CHECK(status IN ('AVAILABLE','PREPARED','SUBMITTING','UNRESOLVED','COMPLETED')),
    update_id TEXT,
    error_code TEXT,
    error TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS dev_faucet_claims_unfinished_account ON dev_faucet_claims(account_id) WHERE status<>'COMPLETED';
CREATE UNIQUE INDEX IF NOT EXISTS dev_faucet_claims_unfinished_party ON dev_faucet_claims(party_id) WHERE status<>'COMPLETED';
CREATE INDEX IF NOT EXISTS dev_faucet_claims_account_history ON dev_faucet_claims(account_id,created_at DESC,grant_id DESC);

CREATE TABLE IF NOT EXISTS dev_faucet_excluded_preparations (
    preparation_id UUID PRIMARY KEY,
    grant_id UUID NOT NULL REFERENCES dev_faucet_claims(grant_id),
    signature TEXT
);
CREATE INDEX IF NOT EXISTS dev_faucet_excluded_preparations_grant ON dev_faucet_excluded_preparations(grant_id);

CREATE TABLE IF NOT EXISTS token_registries (
    admin TEXT PRIMARY KEY,
    allocation_factory_id TEXT NOT NULL,
    settlement_factory_id TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS token_registry_contracts (
    admin TEXT NOT NULL REFERENCES token_registries(admin),
    contract_id TEXT NOT NULL,
    template_id TEXT NOT NULL,
    created_event_blob TEXT NOT NULL,
    synchronizer_id TEXT NOT NULL,
    PRIMARY KEY (admin,contract_id)
);

CREATE TABLE IF NOT EXISTS token_instruments (
    admin TEXT NOT NULL REFERENCES token_registries(admin),
    instrument_id TEXT NOT NULL,
    symbol TEXT NOT NULL,
    decimals INTEGER NOT NULL CHECK (decimals BETWEEN 0 AND 10),
    PRIMARY KEY (admin,instrument_id)
);
