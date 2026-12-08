PRAGMA foreign_keys = ON;

-- [Migration: T1] 系统首启单例锁与 D1 db.batch() 原子卫语句哨兵
CREATE TABLE system_state (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  initialized_at TEXT NOT NULL CHECK (initialized_at LIKE '%Z')
) STRICT;

CREATE TABLE _batch_guard (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  ok INTEGER NOT NULL CONSTRAINT chk_batch_guard_ok CHECK (ok = 1)
) STRICT;
