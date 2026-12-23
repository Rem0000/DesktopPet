/**
 * 数据库迁移系统
 *
 * - 迁移脚本按编号顺序执行（001_init.sql, 002_xxx.sql, ...）
 * - 执行过的迁移记录在 schema_meta 表中
 * - 迁移失败时抛出异常，不部分提交
 */

import type Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';

const DEFAULT_MIGRATIONS_DIR = __dirname;

export interface Migration {
  version: number;
  name: string;
  sql: string;
}

export interface RunMigrationsOptions {
  /** 显式注入迁移列表（测试或自定义构建） */
  migrations?: Migration[];
  /** 指定 SQL 迁移目录；无 .sql 文件时回退到内嵌迁移 */
  migrationsDir?: string;
  /** 强制使用内嵌迁移（打包环境） */
  useEmbedded?: boolean;
}

function readMigrationsFromDirectory(directory: string): Migration[] {
  try {
    const files = fs.readdirSync(directory)
      .filter((file) => file.endsWith('.sql'))
      .sort();

    const migrations: Migration[] = [];
    for (const file of files) {
      const match = /^(\d+)_(.+)\.sql$/.exec(file);
      if (!match) continue;

      const version = parseInt(match[1], 10);
      if (!Number.isFinite(version)) continue;
      const name = match[2];
      const sql = fs.readFileSync(path.join(directory, file), 'utf-8');
      migrations.push({ version, name, sql });
    }
    return migrations.sort((a, b) => a.version - b.version);
  } catch {
    return [];
  }
}

/**
 * 加载迁移脚本（显式列表 → 文件系统 → 内嵌迁移）。
 */
export function loadMigrations(options: RunMigrationsOptions = {}): Migration[] {
  if (options.migrations) {
    return [...options.migrations].sort((a, b) => a.version - b.version);
  }
  if (!options.useEmbedded) {
    const migrations = readMigrationsFromDirectory(
      options.migrationsDir ?? DEFAULT_MIGRATIONS_DIR,
    );
    if (migrations.length > 0) return migrations;
  }

  console.log('[Migrations] Using embedded migrations (packaged mode or no .sql files)');
  return [...EMBEDDED_MIGRATIONS].sort((a, b) => a.version - b.version);
}

function normalizeMigrationOptions(
  optionsOrMigrations: RunMigrationsOptions | Migration[] = {},
): RunMigrationsOptions {
  return Array.isArray(optionsOrMigrations)
    ? { migrations: optionsOrMigrations }
    : optionsOrMigrations;
}

/**
 * 运行所有待执行的迁移
 */
export function runMigrations(
  db: Database.Database,
  optionsOrMigrations: RunMigrationsOptions | Migration[] = {},
): void {
  const options = normalizeMigrationOptions(optionsOrMigrations);
  // 确保 schema_meta 表存在
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
  `);

  // 读取当前版本
  const currentVersion = db.prepare(
    `SELECT value FROM schema_meta WHERE key = 'db_version'`
  ).pluck().get() as string | undefined;

  const currentVer = currentVersion ? parseInt(currentVersion, 10) : 0;

  // 加载并执行待执行的迁移
  const migrations = loadMigrations(options).filter(m => m.version > currentVer);

  if (migrations.length === 0) {
    console.log(`[Migrations] Database is up to date (version ${currentVer})`);
    return;
  }

  console.log(`[Migrations] Running ${migrations.length} migration(s) from version ${currentVer}`);

  for (const migration of migrations) {
    console.log(`[Migrations] Applying ${migration.version}_${migration.name}...`);

    try {
      // 每个版本在单独事务中完成「执行 SQL + 记录版本」，失败时整版本回滚。
      const applyMigration = db.transaction(() => {
        db.exec(migration.sql);
        db.prepare(`
          INSERT OR REPLACE INTO schema_meta (key, value)
          VALUES ('db_version', ?)
        `).run(migration.version.toString());
      });
      applyMigration();

      console.log(`[Migrations] ✓ ${migration.version}_${migration.name} applied`);
    } catch (error) {
      console.error(`[Migrations] ✗ Failed to apply ${migration.version}_${migration.name}:`, error);
      throw new Error(`Migration ${migration.version}_${migration.name} failed: ${error}`);
    }
  }

  console.log(`[Migrations] Database migrated to version ${migrations[migrations.length - 1].version}`);
}

/**
 * 内嵌迁移（用于打包环境，因为 asar 中无法 readdir）
 * 开发时保持此数组与文件系统同步
 */
const EMBEDDED_MIGRATIONS: Migration[] = [
  {
    version: 1,
    name: 'init',
    sql: `
-- 001_init.sql: 初始化 Schema

PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

-- 工作区
CREATE TABLE workspaces (
  id TEXT PRIMARY KEY,
  path TEXT NOT NULL UNIQUE,
  name TEXT,
  settings_json TEXT,
  created_at TEXT NOT NULL,
  last_opened_at TEXT
);

-- 会话（= LangGraph thread）
CREATE TABLE threads (
  id TEXT PRIMARY KEY,
  workspace_id TEXT REFERENCES workspaces(id),
  profile TEXT NOT NULL,              -- assistant | companion | subagent
  package_id TEXT,                    -- 兼容桌宠人设会话
  parent_thread_id TEXT,              -- 子智能体
  title TEXT,
  permission_mode TEXT,
  model TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  archived INTEGER DEFAULT 0
);
CREATE INDEX idx_threads_workspace ON threads(workspace_id);
CREATE INDEX idx_threads_parent ON threads(parent_thread_id);

-- 面向 UI 的消息投影
CREATE TABLE messages (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  run_id TEXT,
  role TEXT NOT NULL,                 -- user | assistant | tool | system
  content TEXT,
  tool_calls_json TEXT,
  tool_call_id TEXT,
  status TEXT,
  importance INTEGER,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_messages_thread ON messages(thread_id, created_at);

-- 运行
CREATE TABLE runs (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES threads(id),
  mode TEXT,                          -- foreground | background | scheduled
  status TEXT NOT NULL,               -- running | waiting_approval | completed | failed | cancelled | interrupted
  stop_reason TEXT,
  steps INTEGER DEFAULT 0,
  input_tokens INTEGER DEFAULT 0,
  output_tokens INTEGER DEFAULT 0,
  cost_usd REAL DEFAULT 0,
  started_at TEXT NOT NULL,
  ended_at TEXT,
  error_json TEXT
);
CREATE INDEX idx_runs_thread ON runs(thread_id, started_at);
CREATE INDEX idx_runs_status ON runs(status);

-- 工具调用
CREATE TABLE tool_calls (
  id TEXT PRIMARY KEY,
  run_id TEXT REFERENCES runs(id),
  step INTEGER NOT NULL,
  name TEXT NOT NULL,
  input_json TEXT NOT NULL,
  ok INTEGER NOT NULL,                -- 0 = failed, 1 = success
  error_code TEXT,
  output_preview TEXT,
  output_ref TEXT,                    -- 引用 tool_outputs 表
  latency_ms INTEGER,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_tool_calls_run ON tool_calls(run_id, step);

-- 工具输出（大内容外置）
CREATE TABLE tool_outputs (
  ref TEXT PRIMARY KEY,
  content BLOB NOT NULL,
  size INTEGER NOT NULL
);

-- 审批
CREATE TABLE approvals (
  id TEXT PRIMARY KEY,
  run_id TEXT REFERENCES runs(id),
  tool_call_id TEXT,
  preview_json TEXT NOT NULL,
  decision TEXT,                      -- approved | rejected | timeout
  scope TEXT,                         -- once | session | always
  reason TEXT,
  requested_at TEXT NOT NULL,
  decided_at TEXT
);
CREATE INDEX idx_approvals_run ON approvals(run_id);

-- Todo
CREATE TABLE todos (
  id TEXT PRIMARY KEY,
  thread_id TEXT REFERENCES threads(id),
  content TEXT NOT NULL,
  status TEXT NOT NULL,               -- pending | in_progress | completed | cancelled
  ord INTEGER NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX idx_todos_thread ON todos(thread_id, ord);

-- 文件检查点（用于回滚）
CREATE TABLE file_snapshots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL,
  step INTEGER NOT NULL,
  tool_call_id TEXT,
  workspace_id TEXT,
  rel_path TEXT NOT NULL,
  existed INTEGER NOT NULL,           -- 0 = 文件不存在, 1 = 文件存在
  content BLOB,
  sha256 TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_file_snapshots_run ON file_snapshots(run_id, step);

-- 记忆（迁移自 memory-data.json）
CREATE TABLE memory_items (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL,                 -- profile | fact | episode
  content TEXT NOT NULL,
  importance INTEGER DEFAULT 5,
  scope TEXT,                         -- global | workspace:{id}
  workspace_id TEXT,
  source_thread_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX idx_memory_type ON memory_items(type);
CREATE INDEX idx_memory_workspace ON memory_items(workspace_id);

-- 记忆全文检索（使用 unicode61 tokenizer，支持 CJK）
CREATE VIRTUAL TABLE memory_fts USING fts5(
  content_tokens,
  content='',
  tokenize='unicode61'
);

-- 记忆向量检索（512 维，对应 bge-small-zh-v1.5）
CREATE VIRTUAL TABLE memory_vec USING vec0(
  embedding FLOAT[512]
);

-- 知识库文档
CREATE TABLE kb_documents (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  path TEXT,
  created_at TEXT NOT NULL
);

-- 知识库分块
CREATE TABLE kb_chunks (
  rowid INTEGER PRIMARY KEY,
  id TEXT UNIQUE NOT NULL,
  document_id TEXT NOT NULL REFERENCES kb_documents(id) ON DELETE CASCADE,
  parent_id TEXT,
  heading TEXT,
  content TEXT NOT NULL,
  ord INTEGER NOT NULL
);
CREATE INDEX idx_kb_chunks_doc ON kb_chunks(document_id, ord);

-- 知识库全文检索
CREATE VIRTUAL TABLE kb_fts USING fts5(
  content_tokens,
  content='',
  tokenize='unicode61'
);

-- 知识库向量检索
CREATE VIRTUAL TABLE kb_vec USING vec0(
  embedding FLOAT[512]
);

-- MCP 服务器配置
CREATE TABLE mcp_servers (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  transport TEXT NOT NULL,            -- stdio | http
  command TEXT,
  args_json TEXT,
  env_json TEXT,
  url TEXT,
  enabled INTEGER DEFAULT 1
);
    `
  }
,
  {
    version: 2,
    name: 'p1_runtime_persistence',
    sql: `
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
`
  }
];
