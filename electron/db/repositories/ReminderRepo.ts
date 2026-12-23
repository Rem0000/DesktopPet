/**
 * Reminder Repository
 */

import type Database from 'better-sqlite3';
import { getDatabase } from '../database';

export type ReminderStatus = 'pending' | 'fired' | 'cancelled';

export interface ReminderRow {
  id: string;
  content: string;
  fire_at: string;
  status: ReminderStatus;
  created_at: string;
  source_session_id: string | null;
  fired_at: string | null;
}

export interface CreateReminderRowInput {
  id: string;
  content: string;
  fire_at: string;
  status?: ReminderStatus;
  created_at?: string;
  source_session_id?: string | null;
  fired_at?: string | null;
}

export class ReminderRepo {
  private db: Database.Database;

  constructor(db?: Database.Database) {
    this.db = db || getDatabase();
  }

  create(input: CreateReminderRowInput): ReminderRow {
    const now = new Date().toISOString();
    this.db.prepare(`
      INSERT INTO reminders (
        id, content, fire_at, status, created_at, source_session_id, fired_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(
      input.id,
      input.content,
      input.fire_at,
      input.status ?? 'pending',
      input.created_at ?? now,
      input.source_session_id ?? null,
      input.fired_at ?? null,
    );
    return this.getById(input.id)!;
  }

  getById(id: string): ReminderRow | null {
    return (this.db.prepare('SELECT * FROM reminders WHERE id = ?').get(id) as
      | ReminderRow
      | undefined) ?? null;
  }

  list(options?: { status?: ReminderStatus; limit?: number; offset?: number }): ReminderRow[] {
    let sql = 'SELECT * FROM reminders WHERE 1 = 1';
    const params: unknown[] = [];
    if (options?.status) {
      sql += ' AND status = ?';
      params.push(options.status);
    }
    sql += ' ORDER BY fire_at ASC, created_at ASC';
    if (options?.limit !== undefined) {
      sql += ' LIMIT ?';
      params.push(options.limit);
    }
    if (options?.offset !== undefined) {
      sql += ' OFFSET ?';
      params.push(options.offset);
    }
    return this.db.prepare(sql).all(...params) as ReminderRow[];
  }

  listPending(): ReminderRow[] {
    return this.list({ status: 'pending' });
  }

  listDue(nowIso: string): ReminderRow[] {
    return this.db.prepare(`
      SELECT * FROM reminders
      WHERE status = 'pending' AND fire_at <= ?
      ORDER BY fire_at ASC, created_at ASC
    `).all(nowIso) as ReminderRow[];
  }

  cancel(id: string): boolean {
    return this.db.prepare(`
      UPDATE reminders SET status = 'cancelled'
      WHERE id = ? AND status = 'pending'
    `).run(id).changes > 0;
  }

  markFired(ids: string[], firedAt = new Date().toISOString()): number {
    if (ids.length === 0) return 0;
    const statement = this.db.prepare(`
      UPDATE reminders SET status = 'fired', fired_at = ?
      WHERE id = ? AND status = 'pending'
    `);
    return this.db.transaction(() => ids.reduce(
      (count, id) => count + statement.run(firedAt, id).changes,
      0,
    ))();
  }

  delete(id: string): boolean {
    return this.db.prepare('DELETE FROM reminders WHERE id = ?').run(id).changes > 0;
  }

  count(status?: ReminderStatus): number {
    if (status) {
      return (this.db.prepare('SELECT COUNT(*) AS count FROM reminders WHERE status = ?')
        .get(status) as { count: number }).count;
    }
    return (this.db.prepare('SELECT COUNT(*) AS count FROM reminders').get() as { count: number }).count;
  }
}
