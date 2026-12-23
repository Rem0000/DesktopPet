/**
 * Todo Repository
 *
 * 管理线程待办事项及其顺序。
 */

import type Database from 'better-sqlite3';
import { getDatabase } from '../database';

export type TodoStatus = 'pending' | 'in_progress' | 'completed' | 'cancelled';

export interface Todo {
  id: string;
  thread_id: string | null;
  content: string;
  status: TodoStatus;
  ord: number;
  updated_at: string;
}

export interface CreateTodoInput {
  id: string;
  thread_id?: string | null;
  content: string;
  status?: TodoStatus;
  ord?: number;
  updated_at?: string;
}

export interface UpdateTodoInput {
  content?: string;
  status?: TodoStatus;
  ord?: number;
  updated_at?: string;
}

export class TodoRepo {
  private db: Database.Database;

  constructor(db?: Database.Database) {
    this.db = db || getDatabase();
  }

  create(input: CreateTodoInput): Todo {
    const now = new Date().toISOString();
    const ord = input.ord ?? this.nextOrd(input.thread_id ?? null);
    this.db.prepare(`
      INSERT INTO todos (id, thread_id, content, status, ord, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(
      input.id,
      input.thread_id ?? null,
      input.content,
      input.status ?? 'pending',
      ord,
      input.updated_at ?? now,
    );
    return this.getById(input.id)!;
  }

  getById(id: string): Todo | null {
    return (this.db.prepare('SELECT * FROM todos WHERE id = ?').get(id) as Todo | undefined) ?? null;
  }

  list(options?: {
    thread_id?: string | null;
    status?: TodoStatus;
    limit?: number;
    offset?: number;
  }): Todo[] {
    let sql = 'SELECT * FROM todos WHERE 1 = 1';
    const params: unknown[] = [];
    if (options?.thread_id !== undefined) {
      if (options.thread_id === null) sql += ' AND thread_id IS NULL';
      else {
        sql += ' AND thread_id = ?';
        params.push(options.thread_id);
      }
    }
    if (options?.status) {
      sql += ' AND status = ?';
      params.push(options.status);
    }
    sql += ' ORDER BY ord ASC, updated_at ASC';
    if (options?.limit !== undefined) {
      sql += ' LIMIT ?';
      params.push(options.limit);
    }
    if (options?.offset !== undefined) {
      sql += ' OFFSET ?';
      params.push(options.offset);
    }
    return this.db.prepare(sql).all(...params) as Todo[];
  }

  getByThreadId(threadId: string): Todo[] {
    return this.list({ thread_id: threadId });
  }

  listByThreadId(threadId: string): Todo[] {
    return this.getByThreadId(threadId);
  }

  update(id: string, input: UpdateTodoInput): Todo | null {
    const fields: string[] = [];
    const params: unknown[] = [];
    if (input.content !== undefined) {
      fields.push('content = ?');
      params.push(input.content);
    }
    if (input.status !== undefined) {
      fields.push('status = ?');
      params.push(input.status);
    }
    if (input.ord !== undefined) {
      fields.push('ord = ?');
      params.push(input.ord);
    }
    fields.push('updated_at = ?');
    params.push(input.updated_at ?? new Date().toISOString());
    params.push(id);
    this.db.prepare(`UPDATE todos SET ${fields.join(', ')} WHERE id = ?`).run(...params);
    return this.getById(id);
  }

  setStatus(id: string, status: TodoStatus): Todo | null {
    return this.update(id, { status });
  }

  reorder(threadId: string | null, orderedIds: string[]): void {
    const update = this.db.prepare('UPDATE todos SET ord = ?, updated_at = ? WHERE id = ? AND thread_id IS ?');
    const now = new Date().toISOString();
    this.db.transaction(() => {
      orderedIds.forEach((id, index) => update.run(index, now, id, threadId));
    })();
  }

  delete(id: string): void {
    this.db.prepare('DELETE FROM todos WHERE id = ?').run(id);
  }

  deleteByThreadId(threadId: string): void {
    this.db.prepare('DELETE FROM todos WHERE thread_id = ?').run(threadId);
  }

  count(options?: { thread_id?: string | null; status?: TodoStatus }): number {
    let sql = 'SELECT COUNT(*) AS count FROM todos WHERE 1 = 1';
    const params: unknown[] = [];
    if (options?.thread_id !== undefined) {
      if (options.thread_id === null) sql += ' AND thread_id IS NULL';
      else {
        sql += ' AND thread_id = ?';
        params.push(options.thread_id);
      }
    }
    if (options?.status) {
      sql += ' AND status = ?';
      params.push(options.status);
    }
    return (this.db.prepare(sql).get(...params) as { count: number }).count;
  }

  private nextOrd(threadId: string | null): number {
    const row = this.db.prepare(`
      SELECT COALESCE(MAX(ord), -1) + 1 AS next_ord
      FROM todos WHERE thread_id IS ?
    `).get(threadId) as { next_ord: number };
    return row.next_ord;
  }
}
