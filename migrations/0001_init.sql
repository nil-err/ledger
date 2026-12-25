PRAGMA foreign_keys = ON;

-- =============================================================================
-- Ledger Clean Baseline Schema (Node 24 + native node:sqlite, WAL mode)
-- =============================================================================

-- 1. System initialization singleton
CREATE TABLE system_state (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  initialized_at TEXT NOT NULL CHECK (initialized_at LIKE '%Z')
) STRICT;

-- 2. Identity, Spaces, Membership, Invitations & Local Auth
CREATE TABLE users (
  id TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  is_admin INTEGER NOT NULL DEFAULT 0 CHECK (is_admin IN (0, 1)),
  default_space_id TEXT,
  token_version INTEGER NOT NULL DEFAULT 1 CHECK (token_version >= 1),
  created_at TEXT NOT NULL CHECK (created_at LIKE '%Z'),
  updated_at TEXT NOT NULL CHECK (updated_at LIKE '%Z'),
  FOREIGN KEY (default_space_id, id) REFERENCES space_members(space_id, user_id) ON DELETE RESTRICT
) STRICT;

CREATE TABLE local_credentials (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE RESTRICT,
  username TEXT NOT NULL UNIQUE,
  salt TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 0,
  encrypted_seed TEXT,
  recovery_hash TEXT,
  pending_until INTEGER,
  pending_session TEXT,
  last_step INTEGER
) STRICT;

CREATE TABLE login_limits (
  bucket TEXT PRIMARY KEY,
  expires INTEGER NOT NULL,
  attempts INTEGER NOT NULL
) STRICT;

CREATE TABLE spaces (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('personal', 'household')),
  name TEXT NOT NULL,
  base_currency TEXT NOT NULL DEFAULT 'CNY' CHECK (length(base_currency) = 3),
  base_currency_locked INTEGER NOT NULL DEFAULT 0 CHECK (base_currency_locked IN (0, 1)),
  timezone TEXT NOT NULL DEFAULT 'Asia/Shanghai',
  storage_quota_bytes INTEGER NOT NULL DEFAULT 536870912 CHECK (storage_quota_bytes > 0 AND storage_quota_bytes <= 9007199254740991),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'deleting')),
  deleting_requested_at TEXT CHECK (deleting_requested_at IS NULL OR deleting_requested_at LIKE '%Z'),
  created_by_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  created_at TEXT NOT NULL CHECK (created_at LIKE '%Z'),
  updated_at TEXT NOT NULL CHECK (updated_at LIKE '%Z')
) STRICT;

CREATE TABLE space_members (
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE RESTRICT,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  role TEXT NOT NULL CHECK (role IN ('owner', 'member')),
  joined_at TEXT NOT NULL CHECK (joined_at LIKE '%Z'),
  PRIMARY KEY (space_id, user_id)
) STRICT;

CREATE TABLE invite_codes (
  id TEXT PRIMARY KEY,
  code_hash TEXT NOT NULL UNIQUE,
  space_id TEXT REFERENCES spaces(id) ON DELETE RESTRICT,
  role TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('owner', 'member')),
  max_uses INTEGER NOT NULL DEFAULT 1 CHECK (max_uses >= 1 AND max_uses <= 9007199254740991),
  used_count INTEGER NOT NULL DEFAULT 0 CHECK (used_count >= 0 AND used_count <= max_uses),
  expires_at TEXT NOT NULL CHECK (expires_at LIKE '%Z'),
  revoked_at TEXT CHECK (revoked_at IS NULL OR revoked_at LIKE '%Z'),
  created_by_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  created_at TEXT NOT NULL CHECK (created_at LIKE '%Z'),
  CHECK (space_id IS NOT NULL OR role = 'member')
) STRICT;

CREATE TABLE invite_code_redemptions (
  invite_code_id TEXT NOT NULL REFERENCES invite_codes(id) ON DELETE RESTRICT,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  redeemed_at TEXT NOT NULL CHECK (redeemed_at LIKE '%Z'),
  PRIMARY KEY (invite_code_id, user_id)
) STRICT;

CREATE TABLE web_sessions (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  csrf_token_hash TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  token_version INTEGER NOT NULL CHECK (token_version >= 1),
  expires_at TEXT NOT NULL CHECK (expires_at LIKE '%Z'),
  revoked_at TEXT CHECK (revoked_at IS NULL OR revoked_at LIKE '%Z'),
  created_at TEXT NOT NULL CHECK (created_at LIKE '%Z')
) STRICT;

CREATE INDEX idx_users_default_space ON users(default_space_id);
CREATE INDEX idx_spaces_created_by ON spaces(created_by_user_id);
CREATE UNIQUE INDEX uq_personal_space_per_user ON spaces(created_by_user_id) WHERE kind = 'personal';
CREATE INDEX idx_space_members_user ON space_members(user_id, space_id);
CREATE INDEX idx_space_members_role ON space_members(space_id, role);
CREATE INDEX idx_invite_codes_space ON invite_codes(space_id, created_at);
CREATE INDEX idx_invite_codes_created_by ON invite_codes(created_by_user_id);
CREATE INDEX idx_invite_redemptions_user ON invite_code_redemptions(user_id);
CREATE INDEX idx_web_sessions_user ON web_sessions(user_id);
CREATE INDEX idx_web_sessions_expires ON web_sessions(expires_at);

-- 3. Personal Access Tokens (PAT), OAuth 2.1 (MCP), and Reconciliation Day Grants
CREATE TABLE personal_access_tokens (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  name TEXT NOT NULL,
  token_prefix TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  scopes_json TEXT NOT NULL,
  bound_space_id TEXT REFERENCES spaces(id) ON DELETE RESTRICT,
  expires_at TEXT CHECK (expires_at IS NULL OR expires_at LIKE '%Z'),
  last_used_at TEXT CHECK (last_used_at IS NULL OR last_used_at LIKE '%Z'),
  revoked_at TEXT CHECK (revoked_at IS NULL OR revoked_at LIKE '%Z'),
  created_at TEXT NOT NULL CHECK (created_at LIKE '%Z')
) STRICT;

CREATE INDEX idx_pat_user ON personal_access_tokens(user_id, created_at);
CREATE INDEX idx_pat_bound_space ON personal_access_tokens(bound_space_id) WHERE bound_space_id IS NOT NULL;

CREATE TABLE oauth_clients (
  client_id TEXT PRIMARY KEY,
  client_name TEXT NOT NULL,
  registration_type TEXT NOT NULL DEFAULT 'dynamic' CHECK (registration_type IN ('dynamic', 'preregistered')),
  redirect_uris_json TEXT NOT NULL,
  grant_types_json TEXT NOT NULL,
  token_endpoint_auth_method TEXT NOT NULL DEFAULT 'none' CHECK (token_endpoint_auth_method = 'none'),
  created_by_ip_hash TEXT,
  created_at TEXT NOT NULL CHECK (created_at LIKE '%Z'),
  last_used_at TEXT CHECK (last_used_at IS NULL OR last_used_at LIKE '%Z')
) STRICT;

CREATE TABLE oauth_refresh_families (
  family_id TEXT PRIMARY KEY,
  client_id TEXT NOT NULL REFERENCES oauth_clients(client_id) ON DELETE RESTRICT,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  resource TEXT NOT NULL,
  scope TEXT NOT NULL,
  revoked_at TEXT CHECK (revoked_at IS NULL OR revoked_at LIKE '%Z'),
  revoke_reason TEXT,
  created_at TEXT NOT NULL CHECK (created_at LIKE '%Z')
) STRICT;

CREATE TABLE oauth_auth_codes (
  code_hash TEXT PRIMARY KEY,
  client_id TEXT NOT NULL REFERENCES oauth_clients(client_id) ON DELETE RESTRICT,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  token_version INTEGER NOT NULL,
  redirect_uri TEXT NOT NULL,
  resource TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  code_challenge_method TEXT NOT NULL CHECK (code_challenge_method = 'S256'),
  scope TEXT NOT NULL,
  expires_at TEXT NOT NULL CHECK (expires_at LIKE '%Z'),
  used_at TEXT CHECK (used_at IS NULL OR used_at LIKE '%Z'),
  issued_family_id TEXT REFERENCES oauth_refresh_families(family_id) ON DELETE RESTRICT,
  created_at TEXT NOT NULL CHECK (created_at LIKE '%Z')
) STRICT;

CREATE TABLE oauth_refresh_tokens (
  id TEXT PRIMARY KEY,
  family_id TEXT NOT NULL REFERENCES oauth_refresh_families(family_id) ON DELETE RESTRICT,
  parent_token_id TEXT UNIQUE REFERENCES oauth_refresh_tokens(id) ON DELETE RESTRICT,
  token_hash TEXT NOT NULL UNIQUE,
  client_id TEXT NOT NULL REFERENCES oauth_clients(client_id) ON DELETE RESTRICT,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  resource TEXT NOT NULL,
  scope TEXT NOT NULL,
  expires_at TEXT NOT NULL CHECK (expires_at LIKE '%Z'),
  consumed_at TEXT CHECK (consumed_at IS NULL OR consumed_at LIKE '%Z'),
  revoked_at TEXT CHECK (revoked_at IS NULL OR revoked_at LIKE '%Z'),
  created_at TEXT NOT NULL CHECK (created_at LIKE '%Z')
) STRICT;

CREATE INDEX idx_oauth_clients_reclaim ON oauth_clients(registration_type, last_used_at, created_at);
CREATE INDEX idx_oauth_auth_codes_client ON oauth_auth_codes(client_id);
CREATE INDEX idx_oauth_auth_codes_user ON oauth_auth_codes(user_id);
CREATE INDEX idx_oauth_auth_codes_family ON oauth_auth_codes(issued_family_id) WHERE issued_family_id IS NOT NULL;
CREATE INDEX idx_oauth_refresh_families_client ON oauth_refresh_families(client_id);
CREATE INDEX idx_oauth_refresh_families_user ON oauth_refresh_families(user_id);
CREATE INDEX idx_oauth_refresh_tokens_family ON oauth_refresh_tokens(family_id);
CREATE INDEX idx_oauth_refresh_tokens_client ON oauth_refresh_tokens(client_id);
CREATE INDEX idx_oauth_refresh_tokens_user ON oauth_refresh_tokens(user_id);

CREATE TABLE reconciliation_day_grants (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE CHECK (length(token_hash) = 43),
  space_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL CHECK (expires_at > created_at),
  revoked_at TEXT,
  FOREIGN KEY (space_id, user_id) REFERENCES space_members(space_id, user_id) ON DELETE CASCADE
) STRICT;

CREATE INDEX idx_day_grants_member ON reconciliation_day_grants(space_id, user_id);

-- 4. Dictionaries (Accounts, Categories, Beneficiaries)
CREATE TABLE accounts (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE RESTRICT,
  name TEXT NOT NULL,
  account_kind TEXT NOT NULL CHECK (account_kind IN ('payment_channel', 'funding_account')),
  funding_subtype TEXT,
  currency TEXT NOT NULL DEFAULT 'CNY' CHECK (length(currency) = 3),
  billing_day INTEGER CHECK (billing_day IS NULL OR (billing_day BETWEEN 1 AND 31)),
  due_day INTEGER CHECK (due_day IS NULL OR (due_day BETWEEN 1 AND 31)),
  balance_snapshot_cents INTEGER CHECK (
    balance_snapshot_cents IS NULL OR
    (balance_snapshot_cents BETWEEN -9007199254740991 AND 9007199254740991)
  ),
  balance_snapshot_at TEXT CHECK (balance_snapshot_at IS NULL OR balance_snapshot_at LIKE '%Z'),
  is_archived INTEGER NOT NULL DEFAULT 0 CHECK (is_archived IN (0, 1)),
  created_at TEXT NOT NULL CHECK (created_at LIKE '%Z'),
  updated_at TEXT NOT NULL CHECK (updated_at LIKE '%Z'),
  CHECK (
    (account_kind = 'payment_channel'
      AND funding_subtype IS NULL
      AND billing_day IS NULL
      AND due_day IS NULL
      AND balance_snapshot_cents IS NULL
      AND balance_snapshot_at IS NULL) OR
    (account_kind = 'funding_account'
      AND funding_subtype IS NOT NULL
      AND funding_subtype IN ('debit_card', 'credit_card', 'cash', 'stored_value', 'investment', 'other')
      AND (funding_subtype = 'credit_card' OR (billing_day IS NULL AND due_day IS NULL)))
  ),
  CHECK ((balance_snapshot_cents IS NULL) = (balance_snapshot_at IS NULL)),
  UNIQUE (space_id, id, account_kind),
  UNIQUE (space_id, account_kind, name)
) STRICT;

CREATE INDEX idx_accounts_space_kind ON accounts(space_id, account_kind, is_archived, name);

CREATE TABLE categories (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE RESTRICT,
  direction TEXT NOT NULL DEFAULT 'expense' CHECK (direction IN ('expense', 'income')),
  level INTEGER NOT NULL CHECK (level IN (1, 2)),
  parent_id TEXT,
  parent_level INTEGER NOT NULL DEFAULT 1 CHECK (parent_level = 1),
  name TEXT NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  is_archived INTEGER NOT NULL DEFAULT 0 CHECK (is_archived IN (0, 1)),
  created_at TEXT NOT NULL CHECK (created_at LIKE '%Z'),
  updated_at TEXT NOT NULL CHECK (updated_at LIKE '%Z'),
  CHECK (
    (level = 1 AND parent_id IS NULL) OR
    (level = 2 AND parent_id IS NOT NULL AND parent_id != id)
  ),
  UNIQUE (space_id, id),
  UNIQUE (space_id, id, level),
  UNIQUE (space_id, id, direction),
  UNIQUE (space_id, id, level, direction),
  FOREIGN KEY (space_id, parent_id, parent_level, direction)
    REFERENCES categories(space_id, id, level, direction) ON DELETE RESTRICT
) STRICT;

CREATE UNIQUE INDEX uq_categories_space_dir_parent_name
  ON categories(space_id, direction, COALESCE(parent_id, ''), name);
CREATE INDEX idx_categories_parent ON categories(space_id, parent_id);
CREATE INDEX idx_categories_space_dir ON categories(space_id, direction, is_archived, sort_order);

CREATE TABLE beneficiaries (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE RESTRICT,
  name TEXT NOT NULL CHECK (length(trim(name)) > 0),
  linked_user_id TEXT REFERENCES users(id) ON DELETE RESTRICT,
  default_category_id TEXT,
  default_category_direction TEXT NOT NULL DEFAULT 'expense' CHECK (default_category_direction = 'expense'),
  is_archived INTEGER NOT NULL DEFAULT 0 CHECK (is_archived IN (0, 1)),
  created_at TEXT NOT NULL CHECK (created_at LIKE '%Z'),
  updated_at TEXT NOT NULL CHECK (updated_at LIKE '%Z'),
  UNIQUE (space_id, id),
  UNIQUE (space_id, name),
  FOREIGN KEY (space_id, default_category_id, default_category_direction)
    REFERENCES categories(space_id, id, direction) ON DELETE RESTRICT
) STRICT;

CREATE UNIQUE INDEX uq_beneficiaries_space_user
  ON beneficiaries(space_id, linked_user_id)
  WHERE linked_user_id IS NOT NULL;
CREATE INDEX idx_beneficiaries_space ON beneficiaries(space_id, is_archived, name);

-- 5. Import Batches, Manifests, Mapping Profiles & Command Idempotency
CREATE TABLE import_batches (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE RESTRICT,
  created_by_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  source_platform TEXT NOT NULL CHECK (length(trim(source_platform)) > 0 AND length(source_platform) <= 64),
  source_layer TEXT NOT NULL DEFAULT 'payer_channel' CHECK (
    source_layer IN ('ecommerce', 'consumer_channel', 'payer_channel', 'bank_statement')
  ),
  filename TEXT NOT NULL,
  source_file_sha256 TEXT CHECK (
    source_file_sha256 IS NULL OR
    (length(source_file_sha256) = 64 AND source_file_sha256 NOT GLOB '*[^0-9a-f]*')
  ),
  summary_json TEXT NOT NULL DEFAULT '{}' CHECK (json_valid(summary_json)),
  status TEXT NOT NULL CHECK (status IN ('draft', 'committing', 'committed', 'rolling_back', 'rolled_back')),
  row_count INTEGER NOT NULL DEFAULT 0 CHECK (row_count >= 0 AND row_count <= 50000),
  chunk_count INTEGER NOT NULL DEFAULT 0 CHECK (chunk_count >= 0),
  needs_review_count INTEGER NOT NULL DEFAULT 0 CHECK (needs_review_count >= 0),
  ignored_count INTEGER NOT NULL DEFAULT 0 CHECK (ignored_count >= 0),
  conflict_count INTEGER NOT NULL DEFAULT 0 CHECK (conflict_count >= 0),
  enriched_count INTEGER NOT NULL DEFAULT 0 CHECK (enriched_count >= 0),
  processed_count INTEGER NOT NULL DEFAULT 0 CHECK (processed_count >= 0 AND processed_count <= row_count),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at TEXT NOT NULL CHECK (created_at LIKE '%Z'),
  committed_at TEXT CHECK (committed_at IS NULL OR committed_at LIKE '%Z'),
  rolled_back_at TEXT CHECK (rolled_back_at IS NULL OR rolled_back_at LIKE '%Z'),
  UNIQUE (space_id, id)
) STRICT;

CREATE INDEX idx_import_batches_space ON import_batches(space_id, status, created_at);
CREATE INDEX idx_import_batches_sha256 ON import_batches(source_file_sha256) WHERE source_file_sha256 IS NOT NULL;

CREATE TABLE import_draft_grants (
  pat_id TEXT PRIMARY KEY REFERENCES personal_access_tokens(id) ON DELETE RESTRICT,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE RESTRICT,
  request_hash TEXT NOT NULL CHECK (length(request_hash) = 43),
  batch_id TEXT UNIQUE,
  chunk_hashes_json TEXT,
  CHECK ((batch_id IS NULL AND chunk_hashes_json IS NULL) OR
         (batch_id IS NOT NULL AND chunk_hashes_json IS NOT NULL AND
          json_type(chunk_hashes_json) = 'array' AND json_array_length(chunk_hashes_json) > 0)),
  FOREIGN KEY (space_id, batch_id) REFERENCES import_batches(space_id, id) ON DELETE RESTRICT
) STRICT;

CREATE INDEX idx_import_draft_grants_space ON import_draft_grants(space_id);

CREATE TABLE import_file_manifests (
  space_id TEXT NOT NULL,
  batch_id TEXT NOT NULL,
  chunk_hashes_json TEXT NOT NULL CHECK (
    json_type(chunk_hashes_json) = 'array' AND json_array_length(chunk_hashes_json) > 0
  ),
  PRIMARY KEY (space_id, batch_id),
  FOREIGN KEY (space_id, batch_id) REFERENCES import_batches(space_id, id) ON DELETE RESTRICT
) STRICT;

CREATE TABLE import_mapping_profiles (
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE RESTRICT,
  source_platform TEXT NOT NULL CHECK (length(trim(source_platform)) > 0 AND length(source_platform) <= 64),
  source_account_id TEXT NOT NULL CHECK (length(trim(source_account_id)) > 0 AND length(source_account_id) <= 128),
  mapping_json TEXT NOT NULL CHECK (json_valid(mapping_json)),
  updated_by_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  created_at TEXT NOT NULL CHECK (created_at LIKE '%Z'),
  updated_at TEXT NOT NULL CHECK (updated_at LIKE '%Z'),
  PRIMARY KEY (space_id, source_platform, source_account_id)
) STRICT;

CREATE TABLE idempotency_records (
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE RESTRICT,
  scope TEXT NOT NULL CHECK (scope IN (
    'record_purchase',
    'record_refund',
    'record_transfer',
    'record_income',
    'link_unmatched_refund',
    'record_reimbursement_payout',
    'log_consumable_event',
    'import_batch_draft',
    'import_batch_chunk'
  )),
  idempotency_key TEXT NOT NULL,
  actor_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  credential_namespace TEXT NOT NULL CHECK (credential_namespace IN ('web', 'mcp_oauth', 'pat')),
  request_hash TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'completed' CHECK (status = 'completed'),
  resource_id TEXT NOT NULL,
  response_json TEXT NOT NULL,
  import_batch_id TEXT,
  created_at TEXT NOT NULL CHECK (created_at LIKE '%Z'),
  expires_at TEXT NOT NULL CHECK (expires_at LIKE '%Z'),
  PRIMARY KEY (space_id, scope, idempotency_key),
  FOREIGN KEY (space_id, import_batch_id) REFERENCES import_batches(space_id, id) ON DELETE RESTRICT
) STRICT;

CREATE INDEX idx_idempotency_batch ON idempotency_records(space_id, import_batch_id) WHERE import_batch_id IS NOT NULL;
CREATE INDEX idx_idempotency_expiry ON idempotency_records(expires_at);

-- 6. Core Ledger Records (Transfers, Payments, Payment Legs, Orders, Order Items, Refunds, Incomes)
CREATE TABLE transfers (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE RESTRICT,
  from_account_id TEXT NOT NULL,
  to_account_id TEXT NOT NULL,
  funding_account_kind TEXT NOT NULL DEFAULT 'funding_account' CHECK (funding_account_kind = 'funding_account'),
  transfer_type TEXT NOT NULL CHECK (
    transfer_type IN ('bank_transfer', 'credit_repayment', 'top_up', 'withdrawal', 'investment_purchase', 'investment_redeem', 'other')
  ),
  currency TEXT NOT NULL CHECK (length(currency) = 3),
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0 AND amount_cents <= 9007199254740991),
  base_amount_cents INTEGER NOT NULL CHECK (base_amount_cents > 0 AND base_amount_cents <= 9007199254740991),
  fx_rate_num INTEGER CHECK (fx_rate_num IS NULL OR (fx_rate_num BETWEEN 1 AND 9007199254740991)),
  fx_rate_den INTEGER CHECK (fx_rate_den IS NULL OR (fx_rate_den BETWEEN 1 AND 9007199254740991)),
  fx_source TEXT CHECK (fx_source IS NULL OR fx_source IN ('same_currency', 'actual_settlement', 'manual_ratio')),
  transferred_on TEXT NOT NULL CHECK (transferred_on GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  idempotency_key TEXT NOT NULL,
  import_batch_id TEXT,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  manually_edited_at TEXT CHECK (manually_edited_at IS NULL OR manually_edited_at LIKE '%Z'),
  note TEXT,
  created_by_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  created_at TEXT NOT NULL CHECK (created_at LIKE '%Z'),
  updated_at TEXT NOT NULL CHECK (updated_at LIKE '%Z'),
  CHECK (from_account_id != to_account_id),
  CHECK ((fx_rate_num IS NULL) = (fx_rate_den IS NULL)),
  UNIQUE (space_id, id),
  UNIQUE (space_id, idempotency_key),
  FOREIGN KEY (space_id, from_account_id, funding_account_kind) REFERENCES accounts(space_id, id, account_kind) ON DELETE RESTRICT,
  FOREIGN KEY (space_id, to_account_id, funding_account_kind) REFERENCES accounts(space_id, id, account_kind) ON DELETE RESTRICT,
  FOREIGN KEY (space_id, import_batch_id) REFERENCES import_batches(space_id, id) ON DELETE RESTRICT
) STRICT;

CREATE INDEX idx_transfers_space_on ON transfers(space_id, transferred_on);
CREATE INDEX idx_transfers_from_acct ON transfers(space_id, from_account_id);
CREATE INDEX idx_transfers_to_acct ON transfers(space_id, to_account_id);
CREATE INDEX idx_transfers_batch ON transfers(space_id, import_batch_id) WHERE import_batch_id IS NOT NULL;

CREATE TABLE payments (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE RESTRICT,
  channel_account_id TEXT,
  channel_account_kind TEXT NOT NULL DEFAULT 'payment_channel' CHECK (channel_account_kind = 'payment_channel'),
  funding_account_id TEXT,
  funding_account_kind TEXT NOT NULL DEFAULT 'funding_account' CHECK (funding_account_kind = 'funding_account'),
  payer_user_id TEXT REFERENCES users(id) ON DELETE RESTRICT,
  settlement_role TEXT NOT NULL DEFAULT 'self' CHECK (settlement_role IN ('self', 'family_card', 'proxy_pay')),
  beneficiary_id TEXT,
  detail_status TEXT NOT NULL DEFAULT 'detailed' CHECK (detail_status IN ('detailed', 'summary_only')),
  promo_unsplit INTEGER NOT NULL DEFAULT 0 CHECK (promo_unsplit IN (0, 1)),
  external_payment_no TEXT,
  idempotency_key TEXT NOT NULL,
  currency TEXT NOT NULL CHECK (length(currency) = 3),
  amount_cents INTEGER NOT NULL CHECK (amount_cents >= 0 AND amount_cents <= 9007199254740991),
  base_amount_cents INTEGER NOT NULL CHECK (base_amount_cents >= 0 AND base_amount_cents <= 9007199254740991),
  fx_rate_num INTEGER CHECK (fx_rate_num IS NULL OR (fx_rate_num BETWEEN 1 AND 9007199254740991)),
  fx_rate_den INTEGER CHECK (fx_rate_den IS NULL OR (fx_rate_den BETWEEN 1 AND 9007199254740991)),
  fx_source TEXT NOT NULL CHECK (fx_source IN ('same_currency', 'actual_settlement', 'manual_ratio')),
  platform_discount_cents INTEGER NOT NULL DEFAULT 0 CHECK (platform_discount_cents >= 0 AND platform_discount_cents <= 9007199254740991),
  platform_fee_cents INTEGER NOT NULL DEFAULT 0 CHECK (platform_fee_cents >= 0 AND platform_fee_cents <= 9007199254740991),
  paid_at TEXT NOT NULL CHECK (paid_at LIKE '%Z'),
  paid_on TEXT NOT NULL CHECK (paid_on GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  reconcile_status TEXT NOT NULL DEFAULT 'reconciled' CHECK (reconcile_status IN ('reconciled', 'needs_review', 'draft_import')),
  reconcile_note TEXT,
  import_batch_id TEXT,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  manually_edited_at TEXT CHECK (manually_edited_at IS NULL OR manually_edited_at LIKE '%Z'),
  created_by_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  created_at TEXT NOT NULL CHECK (created_at LIKE '%Z'),
  updated_at TEXT NOT NULL CHECK (updated_at LIKE '%Z'),
  CHECK ((fx_rate_num IS NULL) = (fx_rate_den IS NULL)),
  UNIQUE (space_id, id),
  UNIQUE (space_id, idempotency_key),
  FOREIGN KEY (space_id, channel_account_id, channel_account_kind) REFERENCES accounts(space_id, id, account_kind) ON DELETE RESTRICT,
  FOREIGN KEY (space_id, funding_account_id, funding_account_kind) REFERENCES accounts(space_id, id, account_kind) ON DELETE RESTRICT,
  FOREIGN KEY (space_id, beneficiary_id) REFERENCES beneficiaries(space_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (space_id, import_batch_id) REFERENCES import_batches(space_id, id) ON DELETE RESTRICT
) STRICT;

CREATE UNIQUE INDEX uq_payments_external_no
  ON payments(space_id, COALESCE(channel_account_id, ''), external_payment_no)
  WHERE external_payment_no IS NOT NULL;
CREATE INDEX idx_payments_space_on ON payments(space_id, paid_on);
CREATE INDEX idx_payments_reconcile ON payments(space_id, reconcile_status);
CREATE INDEX idx_payments_channel ON payments(space_id, channel_account_id) WHERE channel_account_id IS NOT NULL;
CREATE INDEX idx_payments_funding ON payments(space_id, funding_account_id) WHERE funding_account_id IS NOT NULL;
CREATE INDEX idx_payments_batch ON payments(space_id, import_batch_id) WHERE import_batch_id IS NOT NULL;
CREATE INDEX idx_payments_payer ON payments(payer_user_id) WHERE payer_user_id IS NOT NULL;
CREATE INDEX idx_payments_creator ON payments(created_by_user_id);
CREATE INDEX idx_payments_beneficiary ON payments(space_id, beneficiary_id) WHERE beneficiary_id IS NOT NULL;
CREATE INDEX idx_payments_role_detail ON payments(space_id, settlement_role, detail_status, paid_on);

CREATE TABLE payment_legs (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE RESTRICT,
  payment_id TEXT NOT NULL,
  leg_type TEXT NOT NULL CHECK (
    leg_type IN ('funding_account', 'channel_promo', 'bank_promo', 'prepaid_benefit', 'third_party_covered')
  ),
  funding_account_id TEXT,
  funding_account_kind TEXT NOT NULL DEFAULT 'funding_account' CHECK (funding_account_kind = 'funding_account'),
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0 AND amount_cents <= 9007199254740991),
  base_amount_cents INTEGER CHECK (
    base_amount_cents IS NULL OR (base_amount_cents >= 0 AND base_amount_cents <= 9007199254740991)
  ),
  label TEXT,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL CHECK (created_at LIKE '%Z'),
  updated_at TEXT NOT NULL CHECK (updated_at LIKE '%Z'),
  CHECK (
    (leg_type = 'funding_account' AND funding_account_id IS NOT NULL AND base_amount_cents IS NOT NULL) OR
    (leg_type != 'funding_account' AND funding_account_id IS NULL)
  ),
  UNIQUE (space_id, id),
  FOREIGN KEY (space_id, payment_id) REFERENCES payments(space_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (space_id, funding_account_id, funding_account_kind) REFERENCES accounts(space_id, id, account_kind) ON DELETE RESTRICT
) STRICT;

CREATE UNIQUE INDEX uq_payment_legs_funding_acct
  ON payment_legs(space_id, payment_id, funding_account_id)
  WHERE leg_type = 'funding_account' AND funding_account_id IS NOT NULL;
CREATE INDEX idx_payment_legs_payment ON payment_legs(space_id, payment_id, sort_order);
CREATE INDEX idx_payment_legs_funding ON payment_legs(space_id, funding_account_id) WHERE funding_account_id IS NOT NULL;

CREATE TABLE orders (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE RESTRICT,
  payment_id TEXT NOT NULL,
  merchant_name TEXT NOT NULL,
  external_order_no TEXT,
  currency TEXT NOT NULL CHECK (length(currency) = 3),
  order_to_payment_rate_num INTEGER CHECK (order_to_payment_rate_num IS NULL OR (order_to_payment_rate_num BETWEEN 1 AND 9007199254740991)),
  order_to_payment_rate_den INTEGER CHECK (order_to_payment_rate_den IS NULL OR (order_to_payment_rate_den BETWEEN 1 AND 9007199254740991)),
  subtotal_cents INTEGER NOT NULL CHECK (subtotal_cents >= 0 AND subtotal_cents <= 9007199254740991),
  order_discount_cents INTEGER NOT NULL DEFAULT 0 CHECK (order_discount_cents >= 0 AND order_discount_cents <= 9007199254740991),
  shipping_cents INTEGER NOT NULL DEFAULT 0 CHECK (shipping_cents >= 0 AND shipping_cents <= 9007199254740991),
  allocated_payment_cents INTEGER NOT NULL CHECK (allocated_payment_cents >= 0 AND allocated_payment_cents <= 9007199254740991),
  allocated_base_cents INTEGER NOT NULL CHECK (allocated_base_cents >= 0 AND allocated_base_cents <= 9007199254740991),
  ordered_on TEXT NOT NULL CHECK (ordered_on GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  reconcile_status TEXT NOT NULL DEFAULT 'reconciled' CHECK (reconcile_status IN ('reconciled', 'needs_review', 'draft_import')),
  import_batch_id TEXT,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  manually_edited_at TEXT CHECK (manually_edited_at IS NULL OR manually_edited_at LIKE '%Z'),
  note TEXT,
  created_at TEXT NOT NULL CHECK (created_at LIKE '%Z'),
  updated_at TEXT NOT NULL CHECK (updated_at LIKE '%Z'),
  CHECK ((order_to_payment_rate_num IS NULL) = (order_to_payment_rate_den IS NULL)),
  UNIQUE (space_id, id),
  FOREIGN KEY (space_id, payment_id) REFERENCES payments(space_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (space_id, import_batch_id) REFERENCES import_batches(space_id, id) ON DELETE RESTRICT
) STRICT;

CREATE UNIQUE INDEX uq_orders_external_no
  ON orders(space_id, payment_id, external_order_no)
  WHERE external_order_no IS NOT NULL;
CREATE INDEX idx_orders_payment ON orders(space_id, payment_id);
CREATE INDEX idx_orders_batch ON orders(space_id, import_batch_id) WHERE import_batch_id IS NOT NULL;

CREATE TABLE order_items (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE RESTRICT,
  order_id TEXT NOT NULL,
  title TEXT NOT NULL,
  category_id TEXT NOT NULL,
  category_direction TEXT NOT NULL DEFAULT 'expense' CHECK (category_direction = 'expense'),
  beneficiary_id TEXT,
  accounting_type TEXT NOT NULL CHECK (
    accounting_type IN ('daily_expense', 'asset_purchase', 'consumable_purchase', 'reimbursable_advance')
  ),
  quantity INTEGER NOT NULL DEFAULT 1 CHECK (quantity >= 1 AND quantity <= 1000000),
  gross_order_cents INTEGER NOT NULL CHECK (gross_order_cents >= 0 AND gross_order_cents <= 9007199254740991),
  allocated_discount_cents INTEGER NOT NULL DEFAULT 0 CHECK (allocated_discount_cents >= 0 AND allocated_discount_cents <= 9007199254740991),
  allocated_shipping_cents INTEGER NOT NULL DEFAULT 0 CHECK (allocated_shipping_cents >= 0 AND allocated_shipping_cents <= 9007199254740991),
  allocated_order_cents INTEGER NOT NULL CHECK (allocated_order_cents >= 0 AND allocated_order_cents <= 9007199254740991),
  allocated_payment_cents INTEGER NOT NULL CHECK (allocated_payment_cents >= 0 AND allocated_payment_cents <= 9007199254740991),
  allocated_base_cents INTEGER NOT NULL CHECK (allocated_base_cents >= 0 AND allocated_base_cents <= 9007199254740991),
  refund_basis_anchor_order_cents INTEGER NOT NULL DEFAULT 0 CHECK (
    refund_basis_anchor_order_cents >= 0 AND refund_basis_anchor_order_cents <= allocated_order_cents
  ),
  refund_basis_anchor_base_cents INTEGER NOT NULL DEFAULT 0 CHECK (
    refund_basis_anchor_base_cents >= 0 AND refund_basis_anchor_base_cents <= allocated_base_cents
  ),
  allocation_frozen INTEGER NOT NULL DEFAULT 0 CHECK (allocation_frozen IN (0, 1)),
  is_estimated INTEGER NOT NULL DEFAULT 0 CHECK (is_estimated IN (0, 1)),
  reconcile_status TEXT NOT NULL DEFAULT 'reconciled' CHECK (reconcile_status IN ('reconciled', 'needs_review', 'draft_import')),
  import_batch_id TEXT,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  manually_edited_at TEXT CHECK (manually_edited_at IS NULL OR manually_edited_at LIKE '%Z'),
  note TEXT,
  created_at TEXT NOT NULL CHECK (created_at LIKE '%Z'),
  updated_at TEXT NOT NULL CHECK (updated_at LIKE '%Z'),
  UNIQUE (space_id, id),
  FOREIGN KEY (space_id, order_id) REFERENCES orders(space_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (space_id, category_id, category_direction) REFERENCES categories(space_id, id, direction) ON DELETE RESTRICT,
  FOREIGN KEY (space_id, beneficiary_id) REFERENCES beneficiaries(space_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (space_id, import_batch_id) REFERENCES import_batches(space_id, id) ON DELETE RESTRICT
) STRICT;

CREATE INDEX idx_order_items_order ON order_items(space_id, order_id);
CREATE INDEX idx_order_items_category ON order_items(space_id, category_id);
CREATE INDEX idx_order_items_reporting ON order_items(space_id, reconcile_status, accounting_type, category_id);
CREATE INDEX idx_order_items_batch ON order_items(space_id, import_batch_id) WHERE import_batch_id IS NOT NULL;
CREATE INDEX idx_order_items_beneficiary ON order_items(space_id, beneficiary_id) WHERE beneficiary_id IS NOT NULL;

CREATE TABLE allocation_adjustments (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE RESTRICT,
  order_item_id TEXT NOT NULL,
  old_allocated_order_cents INTEGER NOT NULL CHECK (old_allocated_order_cents >= 0 AND old_allocated_order_cents <= 9007199254740991),
  new_allocated_order_cents INTEGER NOT NULL CHECK (new_allocated_order_cents >= 0 AND new_allocated_order_cents <= 9007199254740991),
  old_allocated_payment_cents INTEGER NOT NULL CHECK (old_allocated_payment_cents >= 0 AND old_allocated_payment_cents <= 9007199254740991),
  new_allocated_payment_cents INTEGER NOT NULL CHECK (new_allocated_payment_cents >= 0 AND new_allocated_payment_cents <= 9007199254740991),
  old_allocated_base_cents INTEGER NOT NULL CHECK (old_allocated_base_cents >= 0 AND old_allocated_base_cents <= 9007199254740991),
  new_allocated_base_cents INTEGER NOT NULL CHECK (new_allocated_base_cents >= 0 AND new_allocated_base_cents <= 9007199254740991),
  refund_basis_anchor_order_cents INTEGER NOT NULL DEFAULT 0 CHECK (
    refund_basis_anchor_order_cents >= 0 AND refund_basis_anchor_order_cents <= new_allocated_order_cents
  ),
  refund_basis_anchor_base_cents INTEGER NOT NULL DEFAULT 0 CHECK (
    refund_basis_anchor_base_cents >= 0 AND refund_basis_anchor_base_cents <= new_allocated_base_cents
  ),
  reason TEXT NOT NULL CHECK (length(trim(reason)) > 0),
  adjusted_by_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  created_at TEXT NOT NULL CHECK (created_at LIKE '%Z'),
  UNIQUE (space_id, id),
  FOREIGN KEY (space_id, order_item_id) REFERENCES order_items(space_id, id) ON DELETE RESTRICT
) STRICT;

CREATE INDEX idx_alloc_adj_item ON allocation_adjustments(space_id, order_item_id);
CREATE INDEX idx_alloc_adj_user ON allocation_adjustments(adjusted_by_user_id);

CREATE TABLE refunds (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE RESTRICT,
  match_status TEXT NOT NULL DEFAULT 'matched' CHECK (match_status IN ('matched', 'candidate', 'unmatched')),
  order_item_id TEXT,
  candidate_order_item_id TEXT,
  channel_account_id TEXT,
  channel_account_kind TEXT NOT NULL DEFAULT 'payment_channel' CHECK (channel_account_kind = 'payment_channel'),
  destination_account_id TEXT,
  destination_account_kind TEXT NOT NULL DEFAULT 'funding_account' CHECK (destination_account_kind = 'funding_account'),
  counterparty_name TEXT,
  original_external_order_no TEXT,
  currency TEXT NOT NULL CHECK (length(currency) = 3),
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0 AND amount_cents <= 9007199254740991),
  principal_base_cents INTEGER NOT NULL CHECK (principal_base_cents >= 0 AND principal_base_cents <= 9007199254740991),
  base_amount_cents INTEGER NOT NULL CHECK (base_amount_cents >= 0 AND base_amount_cents <= 9007199254740991),
  fx_gain_loss_base_cents INTEGER NOT NULL DEFAULT 0 CHECK (
    fx_gain_loss_base_cents = base_amount_cents - principal_base_cents AND
    fx_gain_loss_base_cents BETWEEN -9007199254740991 AND 9007199254740991
  ),
  fx_rate_num INTEGER CHECK (fx_rate_num IS NULL OR (fx_rate_num BETWEEN 1 AND 9007199254740991)),
  fx_rate_den INTEGER CHECK (fx_rate_den IS NULL OR (fx_rate_den BETWEEN 1 AND 9007199254740991)),
  fx_source TEXT NOT NULL CHECK (fx_source IN ('same_currency', 'actual_settlement', 'manual_ratio')),
  refunded_on TEXT NOT NULL CHECK (refunded_on GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  external_refund_no TEXT,
  reconcile_status TEXT NOT NULL DEFAULT 'reconciled' CHECK (reconcile_status IN ('reconciled', 'needs_review', 'draft_import')),
  reconcile_note TEXT,
  idempotency_key TEXT NOT NULL,
  import_batch_id TEXT,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  manually_edited_at TEXT CHECK (manually_edited_at IS NULL OR manually_edited_at LIKE '%Z'),
  note TEXT,
  created_by_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  created_at TEXT NOT NULL CHECK (created_at LIKE '%Z'),
  updated_at TEXT NOT NULL CHECK (updated_at LIKE '%Z'),
  CHECK ((fx_rate_num IS NULL) = (fx_rate_den IS NULL)),
  CHECK (
    (match_status = 'matched' AND order_item_id IS NOT NULL AND candidate_order_item_id IS NULL) OR
    (match_status = 'candidate' AND order_item_id IS NULL AND candidate_order_item_id IS NOT NULL AND reconcile_status != 'reconciled') OR
    (match_status = 'unmatched' AND order_item_id IS NULL AND candidate_order_item_id IS NULL)
  ),
  UNIQUE (space_id, id),
  UNIQUE (space_id, idempotency_key),
  FOREIGN KEY (space_id, order_item_id) REFERENCES order_items(space_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (space_id, candidate_order_item_id) REFERENCES order_items(space_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (space_id, channel_account_id, channel_account_kind) REFERENCES accounts(space_id, id, account_kind) ON DELETE RESTRICT,
  FOREIGN KEY (space_id, destination_account_id, destination_account_kind) REFERENCES accounts(space_id, id, account_kind) ON DELETE RESTRICT,
  FOREIGN KEY (space_id, import_batch_id) REFERENCES import_batches(space_id, id) ON DELETE RESTRICT
) STRICT;

CREATE UNIQUE INDEX uq_refunds_matched_external_no
  ON refunds(space_id, order_item_id, external_refund_no)
  WHERE order_item_id IS NOT NULL AND external_refund_no IS NOT NULL;
CREATE UNIQUE INDEX uq_refunds_unmatched_external_no
  ON refunds(space_id, COALESCE(channel_account_id, ''), external_refund_no)
  WHERE order_item_id IS NULL AND external_refund_no IS NOT NULL;
CREATE INDEX idx_refunds_item ON refunds(space_id, order_item_id) WHERE order_item_id IS NOT NULL;
CREATE INDEX idx_refunds_candidate ON refunds(space_id, candidate_order_item_id) WHERE candidate_order_item_id IS NOT NULL;
CREATE INDEX idx_refunds_match_review ON refunds(space_id, match_status, reconcile_status, refunded_on);
CREATE INDEX idx_refunds_orig_order_no ON refunds(space_id, original_external_order_no) WHERE original_external_order_no IS NOT NULL;
CREATE INDEX idx_refunds_space_on ON refunds(space_id, refunded_on);
CREATE INDEX idx_refunds_batch ON refunds(space_id, import_batch_id) WHERE import_batch_id IS NOT NULL;
CREATE INDEX idx_refunds_creator ON refunds(created_by_user_id);

CREATE TABLE incomes (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE RESTRICT,
  income_type TEXT NOT NULL CHECK (
    income_type IN ('real_income', 'asset_sale_proceeds', 'shared_recovery', 'investment_income')
  ),
  category_id TEXT NOT NULL,
  category_direction TEXT NOT NULL DEFAULT 'income' CHECK (category_direction = 'income'),
  channel_account_id TEXT,
  channel_account_kind TEXT NOT NULL DEFAULT 'payment_channel' CHECK (channel_account_kind = 'payment_channel'),
  destination_account_id TEXT,
  destination_account_kind TEXT NOT NULL DEFAULT 'funding_account' CHECK (destination_account_kind = 'funding_account'),
  recipient_user_id TEXT REFERENCES users(id) ON DELETE RESTRICT,
  beneficiary_id TEXT,
  counterparty_name TEXT NOT NULL CHECK (length(trim(counterparty_name)) > 0),
  title TEXT NOT NULL CHECK (length(trim(title)) > 0),
  linked_order_item_id TEXT,
  currency TEXT NOT NULL CHECK (length(currency) = 3),
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0 AND amount_cents <= 9007199254740991),
  base_amount_cents INTEGER NOT NULL CHECK (base_amount_cents >= 0 AND base_amount_cents <= 9007199254740991),
  fx_rate_num INTEGER CHECK (fx_rate_num IS NULL OR (fx_rate_num BETWEEN 1 AND 9007199254740991)),
  fx_rate_den INTEGER CHECK (fx_rate_den IS NULL OR (fx_rate_den BETWEEN 1 AND 9007199254740991)),
  fx_source TEXT NOT NULL CHECK (fx_source IN ('same_currency', 'actual_settlement', 'manual_ratio')),
  received_at TEXT NOT NULL CHECK (received_at LIKE '%Z'),
  received_on TEXT NOT NULL CHECK (received_on GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  external_income_no TEXT,
  reconcile_status TEXT NOT NULL DEFAULT 'reconciled' CHECK (reconcile_status IN ('reconciled', 'needs_review', 'draft_import')),
  reconcile_note TEXT,
  idempotency_key TEXT NOT NULL,
  import_batch_id TEXT,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  manually_edited_at TEXT CHECK (manually_edited_at IS NULL OR manually_edited_at LIKE '%Z'),
  note TEXT,
  created_by_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  created_at TEXT NOT NULL CHECK (created_at LIKE '%Z'),
  updated_at TEXT NOT NULL CHECK (updated_at LIKE '%Z'),
  CHECK ((fx_rate_num IS NULL) = (fx_rate_den IS NULL)),
  CHECK (linked_order_item_id IS NULL OR income_type = 'shared_recovery'),
  CHECK (reconcile_status != 'reconciled' OR destination_account_id IS NOT NULL),
  UNIQUE (space_id, id),
  UNIQUE (space_id, id, income_type),
  UNIQUE (space_id, idempotency_key),
  FOREIGN KEY (space_id, category_id, category_direction) REFERENCES categories(space_id, id, direction) ON DELETE RESTRICT,
  FOREIGN KEY (space_id, channel_account_id, channel_account_kind) REFERENCES accounts(space_id, id, account_kind) ON DELETE RESTRICT,
  FOREIGN KEY (space_id, destination_account_id, destination_account_kind) REFERENCES accounts(space_id, id, account_kind) ON DELETE RESTRICT,
  FOREIGN KEY (space_id, beneficiary_id) REFERENCES beneficiaries(space_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (space_id, linked_order_item_id) REFERENCES order_items(space_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (space_id, import_batch_id) REFERENCES import_batches(space_id, id) ON DELETE RESTRICT
) STRICT;

CREATE UNIQUE INDEX uq_incomes_external_no
  ON incomes(space_id, COALESCE(channel_account_id, ''), external_income_no)
  WHERE external_income_no IS NOT NULL;
CREATE INDEX idx_incomes_space_on ON incomes(space_id, received_on);
CREATE INDEX idx_incomes_reporting ON incomes(space_id, reconcile_status, income_type, category_id, received_on);
CREATE INDEX idx_incomes_dest_acct ON incomes(space_id, destination_account_id) WHERE destination_account_id IS NOT NULL;
CREATE INDEX idx_incomes_linked_item ON incomes(space_id, linked_order_item_id) WHERE linked_order_item_id IS NOT NULL;
CREATE INDEX idx_incomes_batch ON incomes(space_id, import_batch_id) WHERE import_batch_id IS NOT NULL;
CREATE INDEX idx_incomes_beneficiary ON incomes(space_id, beneficiary_id) WHERE beneficiary_id IS NOT NULL;
CREATE INDEX idx_incomes_recipient ON incomes(recipient_user_id) WHERE recipient_user_id IS NOT NULL;

-- 7. Lightweight Personal Reimbursements (1 active claim per Order Item, zero LIFO/cycles)
CREATE TABLE reimbursements (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE RESTRICT,
  claimant_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  title TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'submitted', 'paid', 'cancelled')),
  claim_excess_flagged INTEGER NOT NULL DEFAULT 0 CHECK (claim_excess_flagged IN (0, 1)),
  submitted_at TEXT CHECK (submitted_at IS NULL OR submitted_at LIKE '%Z'),
  paid_at TEXT CHECK (paid_at IS NULL OR paid_at LIKE '%Z'),
  cancelled_at TEXT CHECK (cancelled_at IS NULL OR cancelled_at LIKE '%Z'),
  over_reimbursed_base_cents INTEGER NOT NULL DEFAULT 0 CHECK (over_reimbursed_base_cents >= 0 AND over_reimbursed_base_cents <= 9007199254740991),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  note TEXT,
  created_at TEXT NOT NULL CHECK (created_at LIKE '%Z'),
  updated_at TEXT NOT NULL CHECK (updated_at LIKE '%Z'),
  UNIQUE (space_id, id)
) STRICT;

CREATE TABLE reimbursement_items (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE RESTRICT,
  reimbursement_id TEXT NOT NULL,
  order_item_id TEXT NOT NULL,
  claimed_base_cents INTEGER NOT NULL CHECK (claimed_base_cents > 0 AND claimed_base_cents <= 9007199254740991),
  reimbursed_base_cents INTEGER NOT NULL DEFAULT 0 CHECK (reimbursed_base_cents >= 0 AND reimbursed_base_cents <= claimed_base_cents),
  returned_base_cents INTEGER NOT NULL DEFAULT 0 CHECK (returned_base_cents >= 0 AND returned_base_cents <= reimbursed_base_cents),
  over_reimbursed_base_cents INTEGER NOT NULL DEFAULT 0 CHECK (over_reimbursed_base_cents >= 0 AND over_reimbursed_base_cents <= reimbursed_base_cents),
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  created_at TEXT NOT NULL CHECK (created_at LIKE '%Z'),
  updated_at TEXT NOT NULL CHECK (updated_at LIKE '%Z'),
  UNIQUE (space_id, id),
  UNIQUE (space_id, reimbursement_id, order_item_id),
  FOREIGN KEY (space_id, reimbursement_id) REFERENCES reimbursements(space_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (space_id, order_item_id) REFERENCES order_items(space_id, id) ON DELETE RESTRICT
) STRICT;

CREATE UNIQUE INDEX uq_reimb_items_active_order_item
  ON reimbursement_items(space_id, order_item_id)
  WHERE is_active = 1;

CREATE TABLE reimbursement_payouts (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE RESTRICT,
  reimbursement_id TEXT NOT NULL,
  order_item_id TEXT NOT NULL,
  payout_base_cents INTEGER NOT NULL CHECK (payout_base_cents > 0 AND payout_base_cents <= 9007199254740991),
  reimbursed_account_id TEXT,
  reimbursed_account_kind TEXT NOT NULL DEFAULT 'funding_account' CHECK (reimbursed_account_kind = 'funding_account'),
  paid_on TEXT NOT NULL CHECK (paid_on GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  note TEXT,
  created_by_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  created_at TEXT NOT NULL CHECK (created_at LIKE '%Z'),
  UNIQUE (space_id, id),
  FOREIGN KEY (space_id, reimbursement_id, order_item_id) REFERENCES reimbursement_items(space_id, reimbursement_id, order_item_id) ON DELETE RESTRICT,
  FOREIGN KEY (space_id, reimbursed_account_id, reimbursed_account_kind) REFERENCES accounts(space_id, id, account_kind) ON DELETE RESTRICT
) STRICT;

CREATE TABLE reimbursement_cash_returns (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE RESTRICT,
  reimbursement_id TEXT NOT NULL,
  order_item_id TEXT NOT NULL,
  amount_base_cents INTEGER NOT NULL CHECK (amount_base_cents > 0 AND amount_base_cents <= 9007199254740991),
  return_account_id TEXT,
  return_account_kind TEXT NOT NULL DEFAULT 'funding_account' CHECK (return_account_kind = 'funding_account'),
  returned_on TEXT NOT NULL CHECK (returned_on GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  note TEXT,
  created_by_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  created_at TEXT NOT NULL CHECK (created_at LIKE '%Z'),
  UNIQUE (space_id, id),
  FOREIGN KEY (space_id, reimbursement_id, order_item_id) REFERENCES reimbursement_items(space_id, reimbursement_id, order_item_id) ON DELETE RESTRICT,
  FOREIGN KEY (space_id, return_account_id, return_account_kind) REFERENCES accounts(space_id, id, account_kind) ON DELETE RESTRICT
) STRICT;

CREATE INDEX idx_reimbursements_space_status ON reimbursements(space_id, status, claim_excess_flagged);
CREATE INDEX idx_reimb_items_order_item ON reimbursement_items(space_id, order_item_id);
CREATE INDEX idx_reimb_payouts_reimb ON reimbursement_payouts(space_id, reimbursement_id, order_item_id);
CREATE INDEX idx_reimb_payouts_paid_on ON reimbursement_payouts(space_id, paid_on);
CREATE INDEX idx_reimb_returns_reimb ON reimbursement_cash_returns(space_id, reimbursement_id, order_item_id);
CREATE INDEX idx_reimb_returns_returned_on ON reimbursement_cash_returns(space_id, returned_on);

-- 8. Direct Filesystem Attachments (content-addressed /data/objects/<sha256>)
CREATE TABLE files (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE RESTRICT,
  uploaded_by_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  sha256 TEXT NOT NULL CHECK (length(sha256) = 64 AND sha256 NOT GLOB '*[^0-9a-f]*'),
  filename TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  size_bytes INTEGER NOT NULL CHECK (size_bytes > 0 AND size_bytes <= 20971520),
  created_at TEXT NOT NULL CHECK (created_at LIKE '%Z'),
  UNIQUE (space_id, id)
) STRICT;

CREATE TABLE file_links (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE RESTRICT,
  file_id TEXT NOT NULL,
  payment_id TEXT,
  order_id TEXT,
  order_item_id TEXT,
  reimbursement_id TEXT,
  created_at TEXT NOT NULL CHECK (created_at LIKE '%Z'),
  CHECK (
    (payment_id IS NOT NULL) + (order_id IS NOT NULL) + (order_item_id IS NOT NULL) + (reimbursement_id IS NOT NULL) = 1
  ),
  FOREIGN KEY (space_id, file_id) REFERENCES files(space_id, id) ON DELETE CASCADE,
  FOREIGN KEY (space_id, payment_id) REFERENCES payments(space_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (space_id, order_id) REFERENCES orders(space_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (space_id, order_item_id) REFERENCES order_items(space_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (space_id, reimbursement_id) REFERENCES reimbursements(space_id, id) ON DELETE RESTRICT
) STRICT;

CREATE TABLE upload_tickets (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE RESTRICT,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  payment_id TEXT,
  order_id TEXT,
  order_item_id TEXT,
  reimbursement_id TEXT,
  expires_at TEXT NOT NULL CHECK (expires_at LIKE '%Z'),
  used_at TEXT CHECK (used_at IS NULL OR used_at LIKE '%Z'),
  created_at TEXT NOT NULL CHECK (created_at LIKE '%Z'),
  CHECK (
    (payment_id IS NOT NULL) + (order_id IS NOT NULL) + (order_item_id IS NOT NULL) + (reimbursement_id IS NOT NULL) = 1
  ),
  FOREIGN KEY (space_id, payment_id) REFERENCES payments(space_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (space_id, order_id) REFERENCES orders(space_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (space_id, order_item_id) REFERENCES order_items(space_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (space_id, reimbursement_id) REFERENCES reimbursements(space_id, id) ON DELETE RESTRICT
) STRICT;

CREATE UNIQUE INDEX uq_file_links_payment ON file_links(space_id, file_id, payment_id) WHERE payment_id IS NOT NULL;
CREATE UNIQUE INDEX uq_file_links_order ON file_links(space_id, file_id, order_id) WHERE order_id IS NOT NULL;
CREATE UNIQUE INDEX uq_file_links_order_item ON file_links(space_id, file_id, order_item_id) WHERE order_item_id IS NOT NULL;
CREATE UNIQUE INDEX uq_file_links_reimb ON file_links(space_id, file_id, reimbursement_id) WHERE reimbursement_id IS NOT NULL;

CREATE INDEX idx_files_space ON files(space_id, created_at);
CREATE INDEX idx_files_sha256 ON files(sha256);
CREATE INDEX idx_file_links_file ON file_links(space_id, file_id);
CREATE INDEX idx_file_links_payment ON file_links(space_id, payment_id) WHERE payment_id IS NOT NULL;
CREATE INDEX idx_file_links_order ON file_links(space_id, order_id) WHERE order_id IS NOT NULL;
CREATE INDEX idx_file_links_order_item ON file_links(space_id, order_item_id) WHERE order_item_id IS NOT NULL;
CREATE INDEX idx_file_links_reimb ON file_links(space_id, reimbursement_id) WHERE reimbursement_id IS NOT NULL;
CREATE INDEX idx_upload_tickets_expiry ON upload_tickets(expires_at) WHERE used_at IS NULL;

-- 9. Multi-Source Reconciliation, Monthly Reports & Review History
CREATE TABLE source_records (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE RESTRICT,
  import_batch_id TEXT,
  source_platform TEXT NOT NULL CHECK (length(trim(source_platform)) > 0 AND length(source_platform) <= 64),
  source_layer TEXT NOT NULL CHECK (
    source_layer IN ('ecommerce', 'consumer_channel', 'payer_channel', 'bank_statement')
  ),
  source_row_key TEXT NOT NULL CHECK (length(trim(source_row_key)) > 0),
  source_event_key TEXT,
  source_digest TEXT,
  source_updated_at TEXT,
  revision_json TEXT CHECK (revision_json IS NULL OR json_valid(revision_json)),
  external_trade_no TEXT,
  merchant_order_no TEXT,
  bank_ref_no TEXT,
  occurred_at TEXT CHECK (occurred_at IS NULL OR occurred_at LIKE '%Z'),
  occurred_on TEXT NOT NULL CHECK (occurred_on GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  direction TEXT NOT NULL CHECK (direction IN ('expense', 'income', 'refund', 'transfer', 'neutral')),
  currency TEXT NOT NULL CHECK (length(currency) = 3),
  amount_cents INTEGER NOT NULL CHECK (amount_cents >= 0 AND amount_cents <= 9007199254740991),
  counterparty_name TEXT,
  raw_status TEXT,
  raw_payload_json TEXT NOT NULL,
  disposition TEXT NOT NULL DEFAULT 'pending' CHECK (
    disposition IN ('pending', 'linked', 'enriched', 'ignored', 'conflict')
  ),
  disposition_reason TEXT,
  planned_action_json TEXT,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  created_at TEXT NOT NULL CHECK (created_at LIKE '%Z'),
  updated_at TEXT NOT NULL CHECK (updated_at LIKE '%Z'),
  UNIQUE (space_id, id),
  UNIQUE (space_id, source_platform, source_row_key),
  FOREIGN KEY (space_id, import_batch_id) REFERENCES import_batches(space_id, id) ON DELETE RESTRICT
) STRICT;

CREATE INDEX idx_source_records_batch ON source_records(space_id, import_batch_id, disposition) WHERE import_batch_id IS NOT NULL;
CREATE INDEX idx_source_records_disposition ON source_records(space_id, disposition, occurred_on);
CREATE INDEX idx_source_records_trade_no ON source_records(space_id, external_trade_no) WHERE external_trade_no IS NOT NULL;
CREATE INDEX idx_source_records_merchant_no ON source_records(space_id, merchant_order_no) WHERE merchant_order_no IS NOT NULL;
CREATE INDEX idx_source_records_bank_ref ON source_records(space_id, bank_ref_no) WHERE bank_ref_no IS NOT NULL;
CREATE INDEX idx_source_records_match_window ON source_records(space_id, occurred_on, amount_cents, direction);
CREATE UNIQUE INDEX idx_source_event_version
  ON source_records(space_id, source_platform, source_event_key, source_digest);
CREATE UNIQUE INDEX idx_source_event_root
  ON source_records(space_id, source_platform, source_event_key)
  WHERE revision_json IS NULL AND source_digest IS NOT NULL;
CREATE INDEX idx_source_event_accounts
  ON source_records(space_id, source_platform, json_remove(source_event_key, '$[1]'));

CREATE TABLE source_record_links (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE RESTRICT,
  source_record_id TEXT NOT NULL,
  link_role TEXT NOT NULL CHECK (
    link_role IN ('primary', 'enrichment', 'settlement_calibration', 'conflict_target')
  ),
  payment_id TEXT,
  order_id TEXT,
  order_item_id TEXT,
  refund_id TEXT,
  transfer_id TEXT,
  income_id TEXT,
  created_at TEXT NOT NULL CHECK (created_at LIKE '%Z'),
  CHECK (
    (payment_id IS NOT NULL) +
    (order_id IS NOT NULL) +
    (order_item_id IS NOT NULL) +
    (refund_id IS NOT NULL) +
    (transfer_id IS NOT NULL) +
    (income_id IS NOT NULL) = 1
  ),
  UNIQUE (space_id, id),
  FOREIGN KEY (space_id, source_record_id) REFERENCES source_records(space_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (space_id, payment_id) REFERENCES payments(space_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (space_id, order_id) REFERENCES orders(space_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (space_id, order_item_id) REFERENCES order_items(space_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (space_id, refund_id) REFERENCES refunds(space_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (space_id, transfer_id) REFERENCES transfers(space_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (space_id, income_id) REFERENCES incomes(space_id, id) ON DELETE RESTRICT
) STRICT;

CREATE UNIQUE INDEX uq_src_links_payment ON source_record_links(space_id, source_record_id, payment_id) WHERE payment_id IS NOT NULL;
CREATE UNIQUE INDEX uq_src_links_order ON source_record_links(space_id, source_record_id, order_id) WHERE order_id IS NOT NULL;
CREATE UNIQUE INDEX uq_src_links_order_item ON source_record_links(space_id, source_record_id, order_item_id) WHERE order_item_id IS NOT NULL;
CREATE UNIQUE INDEX uq_src_links_refund ON source_record_links(space_id, source_record_id, refund_id) WHERE refund_id IS NOT NULL;
CREATE UNIQUE INDEX uq_src_links_transfer ON source_record_links(space_id, source_record_id, transfer_id) WHERE transfer_id IS NOT NULL;
CREATE UNIQUE INDEX uq_src_links_income ON source_record_links(space_id, source_record_id, income_id) WHERE income_id IS NOT NULL;
CREATE INDEX idx_src_links_source ON source_record_links(space_id, source_record_id);
CREATE INDEX idx_src_links_payment ON source_record_links(space_id, payment_id) WHERE payment_id IS NOT NULL;
CREATE INDEX idx_src_links_order ON source_record_links(space_id, order_id) WHERE order_id IS NOT NULL;
CREATE INDEX idx_src_links_order_item ON source_record_links(space_id, order_item_id) WHERE order_item_id IS NOT NULL;
CREATE INDEX idx_src_links_refund ON source_record_links(space_id, refund_id) WHERE refund_id IS NOT NULL;
CREATE INDEX idx_src_links_transfer ON source_record_links(space_id, transfer_id) WHERE transfer_id IS NOT NULL;
CREATE INDEX idx_src_links_income ON source_record_links(space_id, income_id) WHERE income_id IS NOT NULL;

CREATE TABLE monthly_reports (
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE RESTRICT,
  month TEXT NOT NULL CHECK (month GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]'),
  version INTEGER NOT NULL CHECK (version > 0),
  confirmed_by TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  confirmed_at TEXT NOT NULL,
  preview_hash TEXT NOT NULL CHECK (length(preview_hash) = 43),
  snapshot_json TEXT NOT NULL CHECK (json_valid(snapshot_json)),
  PRIMARY KEY (space_id, month, version),
  UNIQUE (space_id, month, preview_hash)
) STRICT;

CREATE TABLE monthly_evidence_drafts (
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE RESTRICT,
  month TEXT NOT NULL CHECK (month GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]'),
  sources_json TEXT NOT NULL CHECK (json_valid(sources_json)),
  statements_json TEXT NOT NULL CHECK (json_valid(statements_json)),
  updated_by_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  created_at TEXT NOT NULL CHECK (created_at LIKE '%Z'),
  updated_at TEXT NOT NULL CHECK (updated_at LIKE '%Z'),
  PRIMARY KEY (space_id, month)
) STRICT;

CREATE TABLE review_decisions (
  id INTEGER PRIMARY KEY,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  action TEXT NOT NULL CHECK (action IN ('fund','correct','remember','forget','link','unlink','reject','orphan','reopen')),
  target_id TEXT NOT NULL,
  details TEXT NOT NULL CHECK (json_valid(details)),
  created_at TEXT NOT NULL
) STRICT;

CREATE INDEX idx_review_decisions_actor ON review_decisions(space_id, user_id, id DESC);

CREATE TABLE review_account_rules (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  channel_id TEXT NOT NULL,
  channel_kind TEXT NOT NULL DEFAULT 'payment_channel' CHECK (channel_kind = 'payment_channel'),
  currency TEXT NOT NULL,
  account_id TEXT NOT NULL,
  account_kind TEXT NOT NULL DEFAULT 'funding_account' CHECK (account_kind = 'funding_account'),
  UNIQUE (space_id, user_id, channel_id, currency),
  FOREIGN KEY (space_id, channel_id, channel_kind) REFERENCES accounts(space_id, id, account_kind) ON DELETE CASCADE,
  FOREIGN KEY (space_id, account_id, account_kind) REFERENCES accounts(space_id, id, account_kind) ON DELETE CASCADE
) STRICT;
