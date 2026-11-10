/**
 * 数据库初始化测试
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { resetDatabaseForTest } from './database';
import type Database from 'better-sqlite3';

describe('Database initialization', () => {
  let db: Database.Database;

  beforeEach(() => {
    db = resetDatabaseForTest();
  });

  it('should create schema_meta table', () => {
    const result = db.prepare(`
      SELECT name FROM sqlite_master WHERE type='table' AND name='schema_meta'
    `).get();

    expect(result).toBeDefined();
  });

  it('should have db_version = 1 after migration', () => {
    const version = db.prepare(`
      SELECT value FROM schema_meta WHERE key='db_version'
    `).pluck().get();

    expect(version).toBe('1');
  });

  it('should create all required tables', () => {
    const expectedTables = [
      'workspaces',
      'threads',
      'messages',
      'runs',
      'tool_calls',
      'tool_outputs',
      'approvals',
      'todos',
      'file_snapshots',
      'memory_items',
      'memory_fts',
      'memory_vec',
      'kb_documents',
      'kb_chunks',
      'kb_fts',
      'kb_vec',
      'mcp_servers'
    ];

    const tables = db.prepare(`
      SELECT name FROM sqlite_master WHERE type='table' OR type='virtual'
      ORDER BY name
    `).pluck().all() as string[];

    for (const tableName of expectedTables) {
      expect(tables).toContain(tableName);
    }
  });

  it('should have journal mode set (WAL for disk, memory for :memory:)', () => {
    const journalMode = db.pragma('journal_mode', { simple: true });
    // 内存数据库不支持 WAL，会回退到 memory
    expect(['wal', 'memory']).toContain(journalMode);
  });

  it('should have foreign keys enabled', () => {
    const foreignKeys = db.pragma('foreign_keys', { simple: true });
    expect(foreignKeys).toBe(1);
  });

  it('should insert and read from workspaces', () => {
    const id = 'ws-test-1';
    const now = new Date().toISOString();

    db.prepare(`
      INSERT INTO workspaces (id, path, name, created_at)
      VALUES (?, ?, ?, ?)
    `).run(id, 'D:/test', 'Test Workspace', now);

    const workspace = db.prepare(`
      SELECT * FROM workspaces WHERE id = ?
    `).get(id) as any;

    expect(workspace).toBeDefined();
    expect(workspace.id).toBe(id);
    expect(workspace.path).toBe('D:/test');
    expect(workspace.name).toBe('Test Workspace');
  });

  it('should cascade delete messages when thread is deleted', () => {
    const threadId = 'thread-1';
    const messageId = 'msg-1';
    const now = new Date().toISOString();

    // 创建 thread
    db.prepare(`
      INSERT INTO threads (id, profile, created_at, updated_at)
      VALUES (?, 'assistant', ?, ?)
    `).run(threadId, now, now);

    // 创建 message
    db.prepare(`
      INSERT INTO messages (id, thread_id, role, created_at)
      VALUES (?, ?, 'user', ?)
    `).run(messageId, threadId, now);

    // 删除 thread
    db.prepare(`DELETE FROM threads WHERE id = ?`).run(threadId);

    // message 应该被级联删除
    const message = db.prepare(`
      SELECT * FROM messages WHERE id = ?
    `).get(messageId);

    expect(message).toBeUndefined();
  });
});
