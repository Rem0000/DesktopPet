/**
 * Memory Summary Repository
 */

import type Database from 'better-sqlite3';
import { getDatabase } from '../database';

export interface MemorySummaryRow {
  session_id: string;
  summary: string;
  covered_until_message_id: string;
  updated_at: string;
}

export class MemorySummaryRepo {
  private db: Database.Database;

  constructor(db?: Database.Database) {
    this.db = db || getDatabase();
  }

  get(sessionId: string): MemorySummaryRow | null {
    return (this.db.prepare('SELECT * FROM memory_summaries WHERE session_id = ?').get(sessionId) as
      | MemorySummaryRow
      | undefined) ?? null;
  }

  list(): MemorySummaryRow[] {
    return this.db.prepare(`
      SELECT * FROM memory_summaries ORDER BY updated_at DESC
    `).all() as MemorySummaryRow[];
  }

  upsert(input: MemorySummaryRow): MemorySummaryRow {
    this.db.prepare(`
      INSERT INTO memory_summaries (
        session_id, summary, covered_until_message_id, updated_at
      ) VALUES (?, ?, ?, ?)
      ON CONFLICT(session_id) DO UPDATE SET
        summary = excluded.summary,
        covered_until_message_id = excluded.covered_until_message_id,
        updated_at = excluded.updated_at
    `).run(input.session_id, input.summary, input.covered_until_message_id, input.updated_at);
    return this.get(input.session_id)!;
  }

  delete(sessionId: string): boolean {
    return this.db.prepare('DELETE FROM memory_summaries WHERE session_id = ?').run(sessionId).changes > 0;
  }

  deleteMany(sessionIds: string[]): number {
    if (sessionIds.length === 0) return 0;
    const statement = this.db.prepare('DELETE FROM memory_summaries WHERE session_id = ?');
    return this.db.transaction(() => sessionIds.reduce(
      (count, id) => count + statement.run(id).changes,
      0,
    ))();
  }

  count(): number {
    return (this.db.prepare('SELECT COUNT(*) AS count FROM memory_summaries').get() as { count: number }).count;
  }
}
