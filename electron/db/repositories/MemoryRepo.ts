/**
 * Memory Repository
 *
 * 管理长期记忆与会话摘要的 CRUD 操作。
 */

import type Database from 'better-sqlite3';
import { getDatabase } from '../database';

export type MemoryType = 'profile' | 'preference' | 'fact' | 'commitment' | 'episode';

export interface MemoryItem {
  id: string;
  type: MemoryType;
  key: string | null;
  content: string;
  importance: number;
  scope: string | null;
  workspace_id: string | null;
  source_thread_id: string | null;
  pinned: number;
  expires_at: string | null;
  source_session_id: string | null;
  source_message_ids_json: string | null;
  last_accessed_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface CreateMemoryInput {
  id: string;
  type: MemoryType;
  key?: string | null;
  content: string;
  importance?: number;
  scope?: string | null;
  workspace_id?: string | null;
  source_thread_id?: string | null;
  pinned?: boolean | number;
  expires_at?: string | null;
  source_session_id?: string | null;
  source_message_ids_json?: string | null;
  last_accessed_at?: string | null;
  created_at?: string;
  updated_at?: string;
}

export interface UpdateMemoryInput {
  type?: MemoryType;
  key?: string | null;
  content?: string;
  importance?: number;
  scope?: string | null;
  workspace_id?: string | null;
  source_thread_id?: string | null;
  pinned?: boolean | number;
  expires_at?: string | null;
  source_session_id?: string | null;
  source_message_ids_json?: string | null;
  last_accessed_at?: string | null;
  updated_at?: string;
}

export interface MemoryListOptions {
  type?: MemoryType;
  workspace_id?: string;
  scope?: string;
  min_importance?: number;
  pinned?: boolean;
  active_at?: string;
  limit?: number;
  offset?: number;
}

export class MemoryRepo {
  private db: Database.Database;

  constructor(db?: Database.Database) {
    this.db = db || getDatabase();
  }

  create(input: CreateMemoryInput): MemoryItem {
    const now = new Date().toISOString();
    this.db.prepare(`
      INSERT INTO memory_items (
        id, type, key, content, importance, scope, workspace_id,
        source_thread_id, pinned, expires_at, source_session_id,
        source_message_ids_json, last_accessed_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      input.id,
      input.type,
      input.key ?? null,
      input.content,
      input.importance ?? 5,
      input.scope ?? null,
      input.workspace_id ?? null,
      input.source_thread_id ?? null,
      input.pinned ? 1 : 0,
      input.expires_at ?? null,
      input.source_session_id ?? null,
      input.source_message_ids_json ?? null,
      input.last_accessed_at ?? null,
      input.created_at ?? now,
      input.updated_at ?? input.created_at ?? now,
    );

    return this.getById(input.id)!;
  }

  getById(id: string): MemoryItem | null {
    const row = this.db.prepare('SELECT * FROM memory_items WHERE id = ?').get(id);
    return row as MemoryItem | null;
  }

  list(options?: MemoryListOptions): MemoryItem[] {
    let sql = 'SELECT * FROM memory_items WHERE 1 = 1';
    const params: unknown[] = [];

    if (options?.type) {
      sql += ' AND type = ?';
      params.push(options.type);
    }
    if (options?.workspace_id !== undefined) {
      sql += ' AND workspace_id = ?';
      params.push(options.workspace_id);
    }
    if (options?.scope) {
      sql += ' AND scope = ?';
      params.push(options.scope);
    }
    if (options?.min_importance !== undefined) {
      sql += ' AND importance >= ?';
      params.push(options.min_importance);
    }
    if (options?.pinned !== undefined) {
      sql += ' AND pinned = ?';
      params.push(options.pinned ? 1 : 0);
    }
    if (options?.active_at) {
      sql += ' AND (expires_at IS NULL OR expires_at > ?)';
      params.push(options.active_at);
    }

    sql += ' ORDER BY pinned DESC, importance DESC, updated_at DESC';
    if (options?.limit !== undefined) {
      sql += ' LIMIT ?';
      params.push(options.limit);
    }
    if (options?.offset !== undefined) {
      sql += ' OFFSET ?';
      params.push(options.offset);
    }

    return this.db.prepare(sql).all(...params) as MemoryItem[];
  }

  update(id: string, input: UpdateMemoryInput): MemoryItem | null {
    const fields: string[] = [];
    const params: unknown[] = [];
    const assign = (column: string, value: unknown) => {
      fields.push(`${column} = ?`);
      params.push(value);
    };

    if (input.type !== undefined) assign('type', input.type);
    if (input.key !== undefined) assign('key', input.key);
    if (input.content !== undefined) assign('content', input.content);
    if (input.importance !== undefined) assign('importance', input.importance);
    if (input.scope !== undefined) assign('scope', input.scope);
    if (input.workspace_id !== undefined) assign('workspace_id', input.workspace_id);
    if (input.source_thread_id !== undefined) assign('source_thread_id', input.source_thread_id);
    if (input.pinned !== undefined) assign('pinned', input.pinned ? 1 : 0);
    if (input.expires_at !== undefined) assign('expires_at', input.expires_at);
    if (input.source_session_id !== undefined) assign('source_session_id', input.source_session_id);
    if (input.source_message_ids_json !== undefined) {
      assign('source_message_ids_json', input.source_message_ids_json);
    }
    if (input.last_accessed_at !== undefined) assign('last_accessed_at', input.last_accessed_at);
    if (input.updated_at !== undefined) assign('updated_at', input.updated_at);

    if (fields.length === 0) return this.getById(id);

    params.push(id);
    this.db.prepare(`UPDATE memory_items SET ${fields.join(', ')} WHERE id = ?`).run(...params);
    return this.getById(id);
  }

  delete(id: string): void {
    this.db.prepare('DELETE FROM memory_items WHERE id = ?').run(id);
  }

  deleteMany(ids: string[]): number {
    if (ids.length === 0) return 0;
    const statement = this.db.prepare('DELETE FROM memory_items WHERE id = ?');
    return this.db.transaction(() => ids.reduce(
      (count, id) => count + Number(statement.run(id).changes > 0),
      0,
    ))();
  }

  findByContent(content: string, type?: MemoryType): MemoryItem | null {
    let sql = 'SELECT * FROM memory_items WHERE content = ?';
    const params: unknown[] = [content];
    if (type) {
      sql += ' AND type = ?';
      params.push(type);
    }
    sql += ' LIMIT 1';
    return this.db.prepare(sql).get(...params) as MemoryItem | null;
  }

  findByTypeAndKey(type: MemoryType, key: string): MemoryItem | null {
    return (this.db.prepare(`
      SELECT * FROM memory_items WHERE type = ? AND key = ? LIMIT 1
    `).get(type, key) as MemoryItem | undefined) ?? null;
  }

  touchAccessed(ids: string[], at = new Date().toISOString()): number {
    if (ids.length === 0) return 0;
    const statement = this.db.prepare(`
      UPDATE memory_items SET last_accessed_at = ? WHERE id = ?
    `);
    return this.db.transaction(() => ids.reduce(
      (count, id) => count + statement.run(at, id).changes,
      0,
    ))();
  }

  count(options?: { type?: MemoryType; workspace_id?: string }): number {
    let sql = 'SELECT COUNT(*) AS count FROM memory_items WHERE 1 = 1';
    const params: unknown[] = [];
    if (options?.type) {
      sql += ' AND type = ?';
      params.push(options.type);
    }
    if (options?.workspace_id !== undefined) {
      sql += ' AND workspace_id = ?';
      params.push(options.workspace_id);
    }
    return (this.db.prepare(sql).get(...params) as { count: number }).count;
  }

  getGlobalProfile(): MemoryItem[] {
    return this.db.prepare(`
      SELECT * FROM memory_items
      WHERE type = 'profile' AND (scope IS NULL OR scope = 'global')
      ORDER BY pinned DESC, importance DESC, updated_at DESC
    `).all() as MemoryItem[];
  }

  getWorkspaceMemories(workspaceId: string, options?: {
    min_importance?: number;
    limit?: number;
  }): MemoryItem[] {
    let sql = `
      SELECT * FROM memory_items
      WHERE workspace_id = ? OR scope = 'global'
    `;
    const params: unknown[] = [workspaceId];
    if (options?.min_importance !== undefined) {
      sql += ' AND importance >= ?';
      params.push(options.min_importance);
    }
    sql += ' ORDER BY pinned DESC, importance DESC, updated_at DESC';
    if (options?.limit !== undefined) {
      sql += ' LIMIT ?';
      params.push(options.limit);
    }
    return this.db.prepare(sql).all(...params) as MemoryItem[];
  }
}
