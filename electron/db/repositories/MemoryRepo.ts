/**
 * Memory Repository
 *
 * 管理记忆项（profile/fact/episode）的 CRUD 操作
 */

import type Database from 'better-sqlite3';
import { getDatabase } from '../database';

export interface MemoryItem {
  id: string;
  type: 'profile' | 'fact' | 'episode';
  content: string;
  importance: number;
  scope: string | null;
  workspace_id: string | null;
  source_thread_id: string | null;
  created_at: string;
  updated_at: string;
}

export interface CreateMemoryInput {
  id: string;
  type: 'profile' | 'fact' | 'episode';
  content: string;
  importance?: number;
  scope?: string | null;
  workspace_id?: string | null;
  source_thread_id?: string | null;
}

export interface UpdateMemoryInput {
  content?: string;
  importance?: number;
  scope?: string | null;
}

export class MemoryRepo {
  private db: Database.Database;

  constructor(db?: Database.Database) {
    this.db = db || getDatabase();
  }

  /**
   * 创建新记忆
   */
  create(input: CreateMemoryInput): MemoryItem {
    const now = new Date().toISOString();

    this.db.prepare(`
      INSERT INTO memory_items (
        id, type, content, importance, scope, workspace_id,
        source_thread_id, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      input.id,
      input.type,
      input.content,
      input.importance ?? 5,
      input.scope ?? null,
      input.workspace_id ?? null,
      input.source_thread_id ?? null,
      now,
      now
    );

    return this.getById(input.id)!;
  }

  /**
   * 根据 ID 获取记忆
   */
  getById(id: string): MemoryItem | null {
    const row = this.db.prepare(`
      SELECT * FROM memory_items WHERE id = ?
    `).get(id);

    return row as MemoryItem | null;
  }

  /**
   * 列出记忆（支持过滤）
   */
  list(options?: {
    type?: 'profile' | 'fact' | 'episode';
    workspace_id?: string;
    scope?: string;
    min_importance?: number;
    limit?: number;
    offset?: number;
  }): MemoryItem[] {
    let sql = 'SELECT * FROM memory_items WHERE 1=1';
    const params: any[] = [];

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

    sql += ' ORDER BY importance DESC, updated_at DESC';

    if (options?.limit) {
      sql += ' LIMIT ?';
      params.push(options.limit);
    }

    if (options?.offset) {
      sql += ' OFFSET ?';
      params.push(options.offset);
    }

    return this.db.prepare(sql).all(...params) as MemoryItem[];
  }

  /**
   * 更新记忆
   */
  update(id: string, input: UpdateMemoryInput): MemoryItem | null {
    const updates: string[] = [];
    const params: any[] = [];

    if (input.content !== undefined) {
      updates.push('content = ?');
      params.push(input.content);
    }

    if (input.importance !== undefined) {
      updates.push('importance = ?');
      params.push(input.importance);
    }

    if (input.scope !== undefined) {
      updates.push('scope = ?');
      params.push(input.scope);
    }

    if (updates.length === 0) {
      return this.getById(id);
    }

    updates.push('updated_at = ?');
    params.push(new Date().toISOString());
    params.push(id);

    this.db.prepare(`
      UPDATE memory_items SET ${updates.join(', ')} WHERE id = ?
    `).run(...params);

    return this.getById(id);
  }

  /**
   * 删除记忆
   */
  delete(id: string): void {
    this.db.prepare('DELETE FROM memory_items WHERE id = ?').run(id);
  }

  /**
   * 根据内容查找记忆（精确匹配，用于去重）
   */
  findByContent(content: string, type?: 'profile' | 'fact' | 'episode'): MemoryItem | null {
    let sql = 'SELECT * FROM memory_items WHERE content = ?';
    const params: any[] = [content];

    if (type) {
      sql += ' AND type = ?';
      params.push(type);
    }

    sql += ' LIMIT 1';

    const row = this.db.prepare(sql).get(...params);
    return row as MemoryItem | null;
  }

  /**
   * 统计记忆数量
   */
  count(options?: {
    type?: 'profile' | 'fact' | 'episode';
    workspace_id?: string;
  }): number {
    let sql = 'SELECT COUNT(*) as count FROM memory_items WHERE 1=1';
    const params: any[] = [];

    if (options?.type) {
      sql += ' AND type = ?';
      params.push(options.type);
    }

    if (options?.workspace_id !== undefined) {
      sql += ' AND workspace_id = ?';
      params.push(options.workspace_id);
    }

    const result = this.db.prepare(sql).get(...params) as { count: number };
    return result.count;
  }

  /**
   * 获取全局 profile（用于 companion 模式）
   */
  getGlobalProfile(): MemoryItem[] {
    return this.db.prepare(`
      SELECT * FROM memory_items
      WHERE type = 'profile' AND (scope IS NULL OR scope = 'global')
      ORDER BY importance DESC
    `).all() as MemoryItem[];
  }

  /**
   * 获取工作区相关的记忆（用于 assistant 模式）
   */
  getWorkspaceMemories(workspaceId: string, options?: {
    min_importance?: number;
    limit?: number;
  }): MemoryItem[] {
    let sql = `
      SELECT * FROM memory_items
      WHERE workspace_id = ? OR scope = 'global'
    `;
    const params: any[] = [workspaceId];

    if (options?.min_importance !== undefined) {
      sql += ' AND importance >= ?';
      params.push(options.min_importance);
    }

    sql += ' ORDER BY importance DESC, updated_at DESC';

    if (options?.limit) {
      sql += ' LIMIT ?';
      params.push(options.limit);
    }

    return this.db.prepare(sql).all(...params) as MemoryItem[];
  }
}
