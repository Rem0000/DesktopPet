/**
 * Message Repository
 *
 * 管理消息的 CRUD 操作（面向 UI 的消息投影）
 */

import type Database from 'better-sqlite3';
import { getDatabase } from '../database';

export interface Message {
  id: string;
  thread_id: string;
  run_id: string | null;
  role: 'user' | 'assistant' | 'tool' | 'system';
  content: string | null;
  tool_calls_json: string | null;
  tool_call_id: string | null;
  status: string | null;
  importance: number | null;
  created_at: string;
  updated_at: string | null;
  error_json: string | null;
}

export interface CreateMessageInput {
  id: string;
  thread_id: string;
  run_id?: string | null;
  role: 'user' | 'assistant' | 'tool' | 'system';
  content?: string | null;
  tool_calls_json?: string | null;
  tool_call_id?: string | null;
  status?: string | null;
  importance?: number | null;
  updated_at?: string | null;
  error_json?: string | null;
}

export interface UpdateMessageInput {
  content?: string | null;
  status?: string | null;
  importance?: number | null;
  updated_at?: string | null;
  error_json?: string | null;
}

export class MessageRepo {
  private db: Database.Database;

  constructor(db?: Database.Database) {
    this.db = db || getDatabase();
  }

  /**
   * 创建新消息
   */
  create(input: CreateMessageInput): Message {
    const now = new Date().toISOString();

    this.db.prepare(`
      INSERT INTO messages (
        id, thread_id, run_id, role, content, tool_calls_json,
        tool_call_id, status, importance, created_at, updated_at, error_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      input.id,
      input.thread_id,
      input.run_id ?? null,
      input.role,
      input.content ?? null,
      input.tool_calls_json ?? null,
      input.tool_call_id ?? null,
      input.status ?? null,
      input.importance ?? null,
      now,
      input.updated_at ?? now,
      input.error_json ?? null
    );

    return this.getById(input.id)!;
  }

  /**
   * 批量创建消息（事务）
   */
  createMany(inputs: CreateMessageInput[]): Message[] {
    const insert = this.db.transaction((messages: CreateMessageInput[]) => {
      for (const msg of messages) {
        this.create(msg);
      }
    });

    insert(inputs);

    return inputs.map(input => this.getById(input.id)!);
  }

  /**
   * 根据 ID 获取消息
   */
  getById(id: string): Message | null {
    const row = this.db.prepare(`
      SELECT * FROM messages WHERE id = ?
    `).get(id);

    return row as Message | null;
  }

  /**
   * 获取会话的消息列表
   */
  getByThreadId(threadId: string, options?: {
    limit?: number;
    offset?: number;
    ascending?: boolean;
  }): Message[] {
    const order = options?.ascending ? 'ASC' : 'DESC';
    let sql = `SELECT * FROM messages WHERE thread_id = ? ORDER BY created_at ${order}`;
    const params: any[] = [threadId];

    if (options?.limit) {
      sql += ' LIMIT ?';
      params.push(options.limit);
    }

    if (options?.offset) {
      sql += ' OFFSET ?';
      params.push(options.offset);
    }

    return this.db.prepare(sql).all(...params) as Message[];
  }

  /**
   * 获取 run 的消息列表
   */
  getByRunId(runId: string): Message[] {
    return this.db.prepare(`
      SELECT * FROM messages WHERE run_id = ? ORDER BY created_at ASC
    `).all(runId) as Message[];
  }

  /**
   * 更新消息
   */
  update(id: string, input: UpdateMessageInput): Message | null {
    const updates: string[] = [];
    const params: any[] = [];

    if (input.content !== undefined) {
      updates.push('content = ?');
      params.push(input.content);
    }

    if (input.status !== undefined) {
      updates.push('status = ?');
      params.push(input.status);
    }

    if (input.importance !== undefined) {
      updates.push('importance = ?');
      params.push(input.importance);
    }

    if (input.updated_at !== undefined) {
      updates.push('updated_at = ?');
      params.push(input.updated_at);
    }

    if (input.error_json !== undefined) {
      updates.push('error_json = ?');
      params.push(input.error_json);
    }

    if (updates.length === 0) {
      return this.getById(id);
    }

    params.push(id);

    this.db.prepare(`
      UPDATE messages SET ${updates.join(', ')} WHERE id = ?
    `).run(...params);

    return this.getById(id);
  }

  /**
   * 删除消息
   */
  delete(id: string): void {
    this.db.prepare('DELETE FROM messages WHERE id = ?').run(id);
  }

  /**
   * 删除会话的所有消息
   */
  deleteByThreadId(threadId: string): void {
    this.db.prepare('DELETE FROM messages WHERE thread_id = ?').run(threadId);
  }

  /**
   * 统计会话消息数量
   */
  countByThreadId(threadId: string): number {
    const result = this.db.prepare(`
      SELECT COUNT(*) as count FROM messages WHERE thread_id = ?
    `).get(threadId) as { count: number };

    return result.count;
  }

  /**
   * 获取最近 N 条消息（跨会话）
   */
  getRecent(limit: number = 50): Message[] {
    return this.db.prepare(`
      SELECT * FROM messages
      ORDER BY created_at DESC
      LIMIT ?
    `).all(limit) as Message[];
  }

  /**
   * 搜索消息（简单文本匹配）
   */
  search(query: string, options?: {
    thread_id?: string;
    limit?: number;
  }): Message[] {
    let sql = 'SELECT * FROM messages WHERE content LIKE ?';
    const params: any[] = [`%${query}%`];

    if (options?.thread_id) {
      sql += ' AND thread_id = ?';
      params.push(options.thread_id);
    }

    sql += ' ORDER BY created_at DESC';

    if (options?.limit) {
      sql += ' LIMIT ?';
      params.push(options.limit);
    }

    return this.db.prepare(sql).all(...params) as Message[];
  }
}
