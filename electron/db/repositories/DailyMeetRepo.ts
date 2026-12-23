/**
 * Daily Meet Repository
 */

import type Database from 'better-sqlite3';
import { getDatabase } from '../database';

export interface DailyMeet {
  package_id: string;
  last_meet_date: string;
}

export class DailyMeetRepo {
  private db: Database.Database;

  constructor(db?: Database.Database) {
    this.db = db || getDatabase();
  }

  get(packageId: string): DailyMeet | null {
    return (this.db.prepare('SELECT * FROM daily_meets WHERE package_id = ?').get(packageId) as
      | DailyMeet
      | undefined) ?? null;
  }

  list(): DailyMeet[] {
    return this.db.prepare('SELECT * FROM daily_meets ORDER BY package_id ASC').all() as DailyMeet[];
  }

  set(packageId: string, lastMeetDate: string): DailyMeet {
    this.db.prepare(`
      INSERT INTO daily_meets (package_id, last_meet_date) VALUES (?, ?)
      ON CONFLICT(package_id) DO UPDATE SET last_meet_date = excluded.last_meet_date
    `).run(packageId, lastMeetDate);
    return this.get(packageId)!;
  }

  delete(packageId: string): boolean {
    return this.db.prepare('DELETE FROM daily_meets WHERE package_id = ?').run(packageId).changes > 0;
  }
}
