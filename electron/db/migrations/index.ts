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

const MIGRATIONS_DIR = __dirname;

interface Migration {
  version: number;
  name: string;
  sql: string;
}

/**
 * 加载所有迁移脚本（从文件系统或嵌入的字符串）
 */
function loadMigrations(): Migration[] {
  const migrations: Migration[] = [];

  // 开发环境：从文件系统读取
  try {
    const files = fs.readdirSync(MIGRATIONS_DIR)
      .filter(f => f.endsWith('.sql'))
      .sort();

    for (const file of files) {
      const match = /^(\d+)_(.+)\.sql$/.exec(file);
      if (!match) continue;

      const version = parseInt(match[1], 10);
      const name = match[2];
      const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, file), 'utf-8');

      migrations.push({ version, name, sql });
    }
  } catch (error) {
    // 打包环境：使用内嵌的迁移（见下方 EMBEDDED_MIGRATIONS）
    console.log('[Migrations] Using embedded migrations (packaged mode)');
    return EMBEDDED_MIGRATIONS;
  }

  return migrations;
}

/**
 * 运行所有待执行的迁移
 */
export function runMigrations(db: Database.Database): void {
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
  const migrations = loadMigrations().filter(m => m.version > currentVer);

  if (migrations.length === 0) {
    console.log(`[Migrations] Database is up to date (version ${currentVer})`);
    return;
  }

  console.log(`[Migrations] Running ${migrations.length} migration(s) from version ${currentVer}`);

  for (const migration of migrations) {
    console.log(`[Migrations] Applying ${migration.version}_${migration.name}...`);

    try {
      db.exec(migration.sql);

      // 更新版本号
      db.prepare(`
        INSERT OR REPLACE INTO schema_meta (key, value)
        VALUES ('db_version', ?)
      `).run(migration.version.toString());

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
];
