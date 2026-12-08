PRAGMA foreign_keys = ON;

-- [Migration: T10] 附件元数据（支持两阶段持久化定稿）、可恢复租约 GC 队列、四目标 file_links 与统一持久化 upload_tickets
CREATE TABLE files (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE RESTRICT,
  uploaded_by_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  staging_r2_key TEXT NOT NULL UNIQUE,                   -- Presigned PUT 暂存键（spaces/{space_id}/staging/{file_id}）
  final_r2_key TEXT UNIQUE,                              -- CopyObject 之前即持久化的不可变定稿键（spaces/{space_id}/final/{file_id}）
  r2_key TEXT NOT NULL UNIQUE,                           -- 当前生效键（active 前等于 staging_r2_key，active 时等于 final_r2_key）
  filename TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  size_bytes INTEGER NOT NULL CHECK (size_bytes > 0 AND size_bytes <= 20971520),
  sha256 TEXT,
  status TEXT NOT NULL CHECK (status IN ('pending', 'finalizing', 'active', 'expired', 'deleting', 'deleted')),
  put_url_expires_at TEXT NOT NULL CHECK (put_url_expires_at LIKE '%Z'),
  confirm_started_at TEXT CHECK (confirm_started_at IS NULL OR confirm_started_at LIKE '%Z'),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  last_write_token TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL CHECK (created_at LIKE '%Z'),
  confirmed_at TEXT CHECK (confirmed_at IS NULL OR confirmed_at LIKE '%Z'),
  deleted_at TEXT CHECK (deleted_at IS NULL OR deleted_at LIKE '%Z'),
  CHECK (status != 'finalizing' OR (final_r2_key IS NOT NULL AND confirm_started_at IS NOT NULL)),
  CHECK (status != 'active' OR (final_r2_key IS NOT NULL AND r2_key = final_r2_key)),
  UNIQUE (space_id, id)
) STRICT;

-- 可恢复租约式 R2 GC 队列：支持过期租约重领、活跃 r2_key 去重与 dead_letter 运维恢复
CREATE TABLE file_gc_jobs (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE RESTRICT,
  file_id TEXT,
  r2_key TEXT NOT NULL,
  reason TEXT NOT NULL CHECK (reason IN ('pending_expired', 'file_deleted', 'space_dissolved', 'staging_sealed', 'confirm_failed_final', 'verify_delete')),
  not_before_at TEXT NOT NULL CHECK (not_before_at LIKE '%Z'),
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'processing', 'done', 'dead_letter')),
  claim_token TEXT,
  leased_until TEXT CHECK (leased_until IS NULL OR leased_until LIKE '%Z'),
  attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  max_attempts INTEGER NOT NULL DEFAULT 10 CHECK (max_attempts >= 1),
  last_error TEXT,
  created_at TEXT NOT NULL CHECK (created_at LIKE '%Z'),
  updated_at TEXT NOT NULL CHECK (updated_at LIKE '%Z')
) STRICT;

CREATE UNIQUE INDEX uq_file_gc_active_key
  ON file_gc_jobs(r2_key)
  WHERE status IN ('queued', 'processing');

-- T10 仅引用已迁移的 4 类目标；资产附件关联由 T12 增量表独立接入，杜绝 T10 缺少 assets 表报错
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
  FOREIGN KEY (space_id, file_id) REFERENCES files(space_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (space_id, payment_id) REFERENCES payments(space_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (space_id, order_id) REFERENCES orders(space_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (space_id, order_item_id) REFERENCES order_items(space_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (space_id, reimbursement_id) REFERENCES reimbursements(space_id, id) ON DELETE RESTRICT
) STRICT;

-- 统一覆盖 Web Ticket（channel='web_ticket'）与 PAT 直传意图持久化目标绑定（channel='pat_direct'）
CREATE TABLE upload_tickets (
  id TEXT PRIMARY KEY,
  channel TEXT NOT NULL CHECK (channel IN ('web_ticket', 'pat_direct')),
  token_hash TEXT NOT NULL UNIQUE,
  space_id TEXT NOT NULL REFERENCES spaces(id) ON DELETE RESTRICT,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  payment_id TEXT,
  order_id TEXT,
  order_item_id TEXT,
  reimbursement_id TEXT,
  claimed_file_id TEXT UNIQUE,
  claimed_at TEXT CHECK (claimed_at IS NULL OR claimed_at LIKE '%Z'),
  expires_at TEXT NOT NULL CHECK (expires_at LIKE '%Z'),
  used_at TEXT CHECK (used_at IS NULL OR used_at LIKE '%Z'),
  created_at TEXT NOT NULL CHECK (created_at LIKE '%Z'),
  CHECK (
    (payment_id IS NOT NULL) + (order_id IS NOT NULL) + (order_item_id IS NOT NULL) + (reimbursement_id IS NOT NULL) = 1
  ),
  FOREIGN KEY (space_id, claimed_file_id) REFERENCES files(space_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (space_id, payment_id) REFERENCES payments(space_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (space_id, order_id) REFERENCES orders(space_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (space_id, order_item_id) REFERENCES order_items(space_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (space_id, reimbursement_id) REFERENCES reimbursements(space_id, id) ON DELETE RESTRICT
) STRICT;

CREATE UNIQUE INDEX uq_file_links_payment ON file_links(space_id, file_id, payment_id) WHERE payment_id IS NOT NULL;
CREATE UNIQUE INDEX uq_file_links_order ON file_links(space_id, file_id, order_id) WHERE order_id IS NOT NULL;
CREATE UNIQUE INDEX uq_file_links_order_item ON file_links(space_id, file_id, order_item_id) WHERE order_item_id IS NOT NULL;
CREATE UNIQUE INDEX uq_file_links_reimb ON file_links(space_id, file_id, reimbursement_id) WHERE reimbursement_id IS NOT NULL;

CREATE INDEX idx_files_space_status_exp ON files(space_id, status, put_url_expires_at);
CREATE INDEX idx_files_finalizing ON files(status, confirm_started_at) WHERE status = 'finalizing';
CREATE INDEX idx_file_gc_due ON file_gc_jobs(status, not_before_at, leased_until);
CREATE INDEX idx_file_gc_space ON file_gc_jobs(space_id, status);
CREATE INDEX idx_file_links_file ON file_links(space_id, file_id);
CREATE INDEX idx_file_links_payment ON file_links(space_id, payment_id) WHERE payment_id IS NOT NULL;
CREATE INDEX idx_file_links_order ON file_links(space_id, order_id) WHERE order_id IS NOT NULL;
CREATE INDEX idx_file_links_order_item ON file_links(space_id, order_item_id) WHERE order_item_id IS NOT NULL;
CREATE INDEX idx_file_links_reimb ON file_links(space_id, reimbursement_id) WHERE reimbursement_id IS NOT NULL;
CREATE INDEX idx_upload_tickets_expiry ON upload_tickets(expires_at) WHERE used_at IS NULL;
CREATE INDEX idx_upload_tickets_payment ON upload_tickets(space_id, payment_id) WHERE payment_id IS NOT NULL;
CREATE INDEX idx_upload_tickets_order ON upload_tickets(space_id, order_id) WHERE order_id IS NOT NULL;
CREATE INDEX idx_upload_tickets_order_item ON upload_tickets(space_id, order_item_id) WHERE order_item_id IS NOT NULL;
CREATE INDEX idx_upload_tickets_reimb ON upload_tickets(space_id, reimbursement_id) WHERE reimbursement_id IS NOT NULL;
