-- 002_p1_runtime_persistence.sql: P1 运行时持久化补齐
-- 注意：001_init.sql 已发布，不再修改；后续变更以增量迁移表达。

ALTER TABLE messages ADD COLUMN updated_at TEXT;
ALTER TABLE messages ADD COLUMN error_json TEXT;
UPDATE messages SET updated_at = created_at WHERE updated_at IS NULL;

ALTER TABLE memory_items ADD COLUMN key TEXT;
ALTER TABLE memory_items ADD COLUMN pinned INTEGER DEFAULT 0;
ALTER TABLE memory_items ADD COLUMN expires_at TEXT;
ALTER TABLE memory_items ADD COLUMN source_session_id TEXT;
ALTER TABLE memory_items ADD COLUMN source_message_ids_json TEXT;
ALTER TABLE memory_items ADD COLUMN last_accessed_at TEXT;

CREATE TABLE memory_summaries (
  session_id TEXT PRIMARY KEY,
  summary TEXT NOT NULL,
  covered_until_message_id TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE provider_config (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  base_url TEXT NOT NULL,
  model TEXT NOT NULL,
  planner_model TEXT,
  encrypted_api_key TEXT,
  updated_at TEXT NOT NULL
);

ALTER TABLE kb_documents ADD COLUMN source_name TEXT;
ALTER TABLE kb_documents ADD COLUMN relative_path TEXT;
ALTER TABLE kb_documents ADD COLUMN updated_at TEXT;
UPDATE kb_documents SET source_name = title WHERE source_name IS NULL;
UPDATE kb_documents SET updated_at = created_at WHERE updated_at IS NULL;

ALTER TABLE kb_chunks ADD COLUMN title TEXT;
ALTER TABLE kb_chunks ADD COLUMN heading_path_json TEXT;
ALTER TABLE kb_chunks ADD COLUMN start_offset INTEGER;
ALTER TABLE kb_chunks ADD COLUMN end_offset INTEGER;
ALTER TABLE kb_chunks ADD COLUMN parent_start_offset INTEGER;
ALTER TABLE kb_chunks ADD COLUMN parent_end_offset INTEGER;
ALTER TABLE kb_chunks ADD COLUMN kind TEXT;

CREATE TABLE daily_meets (
  package_id TEXT PRIMARY KEY,
  last_meet_date TEXT NOT NULL
);

CREATE TABLE reminders (
  id TEXT PRIMARY KEY,
  content TEXT NOT NULL,
  fire_at TEXT NOT NULL,
  status TEXT NOT NULL,
  created_at TEXT NOT NULL,
  source_session_id TEXT,
  fired_at TEXT
);
CREATE INDEX idx_reminders_fire ON reminders(status, fire_at);

-- 字符串 ID 与 sqlite-vec / FTS5 内部 rowid 的映射
CREATE TABLE memory_vec_map (
  id TEXT PRIMARY KEY,
  vec_rowid INTEGER NOT NULL UNIQUE,
  dimension INTEGER NOT NULL DEFAULT 512
);

CREATE TABLE memory_fts_map (
  id TEXT PRIMARY KEY,
  fts_rowid INTEGER NOT NULL UNIQUE,
  content_tokens TEXT NOT NULL
);

CREATE TABLE kb_vec_map (
  id TEXT PRIMARY KEY,
  vec_rowid INTEGER NOT NULL UNIQUE,
  dimension INTEGER NOT NULL DEFAULT 512
);

CREATE TABLE kb_fts_map (
  id TEXT PRIMARY KEY,
  fts_rowid INTEGER NOT NULL UNIQUE,
  content_tokens TEXT NOT NULL
);

CREATE INDEX idx_kb_chunks_document_kind ON kb_chunks(document_id, kind);
