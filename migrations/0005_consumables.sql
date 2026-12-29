CREATE TABLE consumables (
  id TEXT PRIMARY KEY,
  space_id TEXT NOT NULL REFERENCES spaces(id),
  name TEXT NOT NULL,
  category TEXT,
  unit_label TEXT,
  unopened_stock INTEGER NOT NULL DEFAULT 0 CHECK (unopened_stock >= 0),
  low_stock_threshold INTEGER NOT NULL DEFAULT 1 CHECK (low_stock_threshold >= 0),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
  opened_on TEXT,
  notes TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (space_id, id)
) STRICT;

CREATE TABLE consumable_logs (
  id INTEGER PRIMARY KEY,
  space_id TEXT NOT NULL,
  consumable_id TEXT NOT NULL,
  order_item_id TEXT,
  event TEXT NOT NULL CHECK (event IN ('purchase','restock','open','finish','return','shortfall','calibrate','archive','restore')),
  occurred_on TEXT NOT NULL,
  opened_on TEXT,
  stock_delta INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  FOREIGN KEY (space_id, consumable_id) REFERENCES consumables(space_id, id),
  FOREIGN KEY (space_id, order_item_id) REFERENCES order_items(space_id, id),
  CHECK ((event IN ('purchase','return','shortfall')) = (order_item_id IS NOT NULL)),
  CHECK ((event = 'finish') = (opened_on IS NOT NULL)),
  CHECK (opened_on <= occurred_on)
) STRICT;

CREATE INDEX consumable_history ON consumable_logs(space_id, consumable_id, id);
CREATE UNIQUE INDEX consumable_purchase_once ON consumable_logs(space_id, order_item_id)
  WHERE event = 'purchase';
CREATE UNIQUE INDEX consumable_return_once ON consumable_logs(space_id, order_item_id)
  WHERE event IN ('return','shortfall');
