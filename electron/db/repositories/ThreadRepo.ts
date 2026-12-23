/**
 * Thread Repository
 *
 * 管理会话（= LangGraph thread）的 CRUD 操作
 */

import type Database from 'better-sqlite3';
import { getDatabase } from '../database';

export interface Thread {
  id: string;
  workspace_id: string | null;
  profile: 'assistant' | 'companion' | 'subagent';
  package_id: string | null;
  parent_thread_id: string | null;
  title: string | null;
  permission_mode: string | null;
  model: string | null;
  created_at: string;
  updated_at: string;
  archived: number;
}

export interface CreateThreadInput {
  id: string;
  workspace_id?: string | null;
  profile: 'assistant' | 'companion' | 'subagent';
  package_id?: string | null;
  parent_thread_id?: string | null;
  title?: string | null;
  permission_mode?: string | null;
  model?: string | null;
}

export interface UpdateThreadInput {
  title?: string | null;
  permission_mode?: string | null;
  model?: string | null;
  archived?: number;
}

export class ThreadRepo {
  private db: Database.Database;

  constructor(db?: Database.Database) {
    this.db = db || getDatabase();
  }

  /**
   * 创建新会话
   */
  create(input: CreateThreadInput): Thread {
    const now = new Date().toISOString();

    this.db.prepare(`
      INSERT INTO threads (
        id, workspace_id, profile, package_id, parent_thread_id,
        title, permission_mode, model, created_at, updated_at, archived
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)
    `).run(
      input.id,
      input.workspace_id ?? null,
      input.profile,
      input.package_id ?? null,
      input.parent_thread_id ?? null,
      input.title ?? null,
      input.permission_mode ?? null,
      input.model ?? null,
      now,
      now
    );

    return this.getById(input.id)!;
  }

  /**
   * 根据 ID 获取会话
   */
  getById(id: string): Thread | null {
    const row = this.db.prepare(`
      SELECT * FROM threads WHERE id = ?
    `).get(id);

    return row as Thread | null;
  }

  /**
   * 列出会话（支持过滤和排序）
   */
  list(options?: {
    workspace_id?: string;
    profile?: string;
    archived?: boolean;
    limit?: number;
    offset?: number;
  }): Thread[] {
    let sql = 'SELECT * FROM threads WHERE 1=1';
    const params: any[] = [];

    if (options?.workspace_id !== undefined) {
      sql += ' AND workspace_id = ?';
      params.push(options.workspace_id);
    }

    if (options?.profile) {
      sql += ' AND profile = ?';
      params.push(options.profile);
    }

    if (options?.archived !== undefined) {
      sql += ' AND archived = ?';
      params.push(options.archived ? 1 : 0);
    }

    sql += ' ORDER BY updated_at DESC';

    if (options?.limit) {
      sql += ' LIMIT ?';
      params.push(options.limit);
    }

    if (options?.offset) {
      sql += ' OFFSET ?';
      params.push(options.offset);
    }

    return this.db.prepare(sql).all(...params) as Thread[];
  }

  /**
   * 更新会话
   */
  update(id: string, input: UpdateThreadInput): Thread | null {
    const updates: string[] = [];
    const params: any[] = [];

    if (input.title !== undefined) {
      updates.push('title = ?');
      params.push(input.title);
    }

    if (input.permission_mode !== undefined) {
      updates.push('permission_mode = ?');
      params.push(input.permission_mode);
    }

    if (input.model !== undefined) {
      updates.push('model = ?');
      params.push(input.model);
    }

    if (input.archived !== undefined) {
      updates.push('archived = ?');
      params.push(input.archived);
    }

    if (updates.length === 0) {
      return this.getById(id);
    }

    updates.push('updated_at = ?');
    params.push(new Date().toISOString());
    params.push(id);

    this.db.prepare(`
      UPDATE threads SET ${updates.join(', ')} WHERE id = ?
    `).run(...params);

    return this.getById(id);
  }

  /** 仅更新会话最近活动时间 */
  touch(id: string, at = new Date().toISOString()): boolean {
    return this.db.prepare('UPDATE threads SET updated_at = ? WHERE id = ?').run(at, id).changes > 0;
  }

  /**
   * 删除会话（级联删除 messages）
   */
  delete(id: string): void {
    this.db.prepare('DELETE FROM threads WHERE id = ?').run(id);
  }

  /**
   * 归档会话
   */
  archive(id: string): Thread | null {
    return this.update(id, { archived: 1 });
  }

  /**
   * 取消归档
   */
  unarchive(id: string): Thread | null {
    return this.update(id, { archived: 0 });
  }

  /**
   * 获取子智能体会话列表
   */
  getSubagents(parentThreadId: string): Thread[] {
    return this.db.prepare(`
      SELECT * FROM threads
      WHERE parent_thread_id = ?
      ORDER BY created_at ASC
    `).all(parentThreadId) as Thread[];
  }

  /**
   * 统计会话数量
   */
  count(options?: {
    workspace_id?: string;
    profile?: string;
    archived?: boolean;
  }): number {
    let sql = 'SELECT COUNT(*) as count FROM threads WHERE 1=1';
    const params: any[] = [];

    if (options?.workspace_id !== undefined) {
      sql += ' AND workspace_id = ?';
      params.push(options.workspace_id);
    }

    if (options?.profile) {
      sql += ' AND profile = ?';
      params.push(options.profile);
    }

    if (options?.archived !== undefined) {
      sql += ' AND archived = ?';
      params.push(options.archived ? 1 : 0);
    }

    const result = this.db.prepare(sql).get(...params) as { count: number };
    return result.count;
  }
}
