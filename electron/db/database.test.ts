/**
 * 数据库初始化与迁移测试
 */

import { afterEach, describe, it, expect, beforeEach } from 'vitest'
import Database from 'better-sqlite3'
import * as sqliteVec from 'sqlite-vec'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { resetDatabaseForTest } from './database'
import { loadMigrations, runMigrations } from './migrations'

describe('Database initialization', () => {
  let db: Database.Database

  beforeEach(() => {
    db = resetDatabaseForTest()
  })

  it('should create schema_meta table', () => {
    const result = db.prepare(`
      SELECT name FROM sqlite_master WHERE type='table' AND name='schema_meta'
    `).get()

    expect(result).toBeDefined()
  })

  it('should have db_version = 2 after migration', () => {
    const version = db.prepare(`
      SELECT value FROM schema_meta WHERE key='db_version'
    `).pluck().get()

    expect(version).toBe('2')
  })

  it('should create all required tables from both migrations', () => {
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
      'memory_summaries',
      'provider_config',
      'kb_documents',
      'kb_chunks',
      'kb_fts',
      'kb_vec',
      'daily_meets',
      'reminders',
      'memory_vec_map',
      'memory_fts_map',
      'kb_vec_map',
      'kb_fts_map',
      'mcp_servers',
    ]

    const tables = db.prepare(`
      SELECT name FROM sqlite_master WHERE type='table' OR type='virtual'
      ORDER BY name
    `).pluck().all() as string[]

    for (const tableName of expectedTables) {
      expect(tables).toContain(tableName)
    }
  })

  it('should add P1 columns to existing tables', () => {
    const columns = (table: string) => new Set(
      (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((row) => row.name),
    )

    expect(columns('messages').has('updated_at')).toBe(true)
    expect(columns('messages').has('error_json')).toBe(true)
    expect(columns('memory_items').has('key')).toBe(true)
    expect(columns('memory_items').has('pinned')).toBe(true)
    expect(columns('kb_documents').has('source_name')).toBe(true)
    expect(columns('kb_chunks').has('heading_path_json')).toBe(true)
    expect(columns('memory_vec_map').has('dimension')).toBe(true)
  })

  it('should have journal mode set (WAL for disk, memory for :memory:)', () => {
    const journalMode = db.pragma('journal_mode', { simple: true })
    // 内存数据库不支持 WAL，会回退到 memory
    expect(['wal', 'memory']).toContain(journalMode)
  })

  it('should have foreign keys enabled', () => {
    const foreignKeys = db.pragma('foreign_keys', { simple: true })
    expect(foreignKeys).toBe(1)
  })

  it('should insert and read from workspaces', () => {
    const id = 'ws-test-1'
    const now = new Date().toISOString()

    db.prepare(`
      INSERT INTO workspaces (id, path, name, created_at)
      VALUES (?, ?, ?, ?)
    `).run(id, 'D:/test', 'Test Workspace', now)

    const workspace = db.prepare(`
      SELECT * FROM workspaces WHERE id = ?
    `).get(id) as any

    expect(workspace).toBeDefined()
    expect(workspace.id).toBe(id)
    expect(workspace.path).toBe('D:/test')
    expect(workspace.name).toBe('Test Workspace')
  })

  it('should cascade delete messages when thread is deleted', () => {
    const threadId = 'thread-1'
    const messageId = 'msg-1'
    const now = new Date().toISOString()

    db.prepare(`
      INSERT INTO threads (id, profile, created_at, updated_at)
      VALUES (?, 'assistant', ?, ?)
    `).run(threadId, now, now)

    db.prepare(`
      INSERT INTO messages (id, thread_id, role, created_at)
      VALUES (?, ?, 'user', ?)
    `).run(messageId, threadId, now)

    db.prepare(`DELETE FROM threads WHERE id = ?`).run(threadId)

    const message = db.prepare(`
      SELECT * FROM messages WHERE id = ?
    `).get(messageId)

    expect(message).toBeUndefined()
  })
})

describe('Migration runner edge cases', () => {
  const temporaryDirectories: string[] = []

  afterEach(async () => {
    await Promise.all(
      temporaryDirectories.splice(0).map((directory) =>
        rm(directory, { recursive: true, force: true }),
      ),
    )
  })

  it('rolls back a failed migration without advancing db_version', () => {
    const db = new Database(':memory:')
    expect(() => runMigrations(db, [
      { version: 1, name: 'base', sql: 'CREATE TABLE base_table (id TEXT PRIMARY KEY);' },
      {
        version: 2,
        name: 'broken',
        sql: 'CREATE TABLE partial_table (id TEXT); THIS IS NOT VALID SQL;',
      },
    ])).toThrow(/Migration 2_broken failed/)

    const version = db.prepare(
      `SELECT value FROM schema_meta WHERE key = 'db_version'`,
    ).pluck().get()
    const partial = db.prepare(
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'partial_table'`,
    ).get()

    expect(version).toBe('1')
    expect(partial).toBeUndefined()
    db.close()
  })

  it('falls back to embedded migrations when the directory has no SQL files', async () => {
    const emptyDirectory = await mkdtemp(path.join(os.tmpdir(), 'desktop-pet-empty-migrations-'))
    temporaryDirectories.push(emptyDirectory)

    const diskMigrations = loadMigrations({ migrationsDir: emptyDirectory })
    expect(diskMigrations.map((migration) => migration.version)).toEqual([1, 2])

    const db = new Database(':memory:')
    sqliteVec.load(db)
    runMigrations(db, { migrationsDir: emptyDirectory })
    const version = db.prepare(
      `SELECT value FROM schema_meta WHERE key = 'db_version'`,
    ).pluck().get()
    expect(version).toBe('2')
    db.close()
  })
})
