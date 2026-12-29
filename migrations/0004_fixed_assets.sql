CREATE TABLE fixed_assets (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL REFERENCES spaces(id),
  order_item_id TEXT,
  name TEXT NOT NULL,
  category TEXT,
  notes TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','idle','sold','scrapped','returned')),
  original_cost_cents INTEGER CHECK (original_cost_cents >= 0),
  refunded_cents INTEGER NOT NULL DEFAULT 0 CHECK (refunded_cents >= 0),
  purchased_on TEXT NOT NULL,
  warranty_until TEXT,
  disposed_on TEXT CHECK (disposed_on >= purchased_on),
  disposal_proceeds_cents INTEGER NOT NULL DEFAULT 0 CHECK (disposal_proceeds_cents >= 0),
  disposal_income_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (space_id, id),
  UNIQUE (space_id, order_item_id),
  UNIQUE (space_id, disposal_income_id),
  FOREIGN KEY (space_id, order_item_id) REFERENCES order_items(space_id, id),
  FOREIGN KEY (space_id, disposal_income_id) REFERENCES incomes(space_id, id),
  CHECK ((disposed_on IS NULL) = (status IN ('active','idle'))),
  CHECK (status = 'sold' OR (disposal_proceeds_cents = 0 AND disposal_income_id IS NULL))
) STRICT;

CREATE TABLE fixed_asset_file_links (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL,
  file_id TEXT NOT NULL,
  fixed_asset_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (space_id, file_id),
  FOREIGN KEY (space_id, file_id) REFERENCES files(space_id, id) ON DELETE CASCADE,
  FOREIGN KEY (space_id, fixed_asset_id) REFERENCES fixed_assets(space_id, id)
) STRICT;
CREATE INDEX fixed_asset_files_by_asset ON fixed_asset_file_links(space_id, fixed_asset_id);

CREATE TABLE fixed_asset_upload_tickets (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  space_id TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id),
  fixed_asset_id TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at TEXT,
  created_at TEXT NOT NULL,
  FOREIGN KEY (space_id, fixed_asset_id) REFERENCES fixed_assets(space_id, id)
) STRICT;
CREATE INDEX fixed_asset_ticket_expiry ON fixed_asset_upload_tickets(expires_at) WHERE used_at IS NULL;
