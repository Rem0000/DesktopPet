/**
 * File Snapshot Repository
 *
 * 保存工具修改前文件快照，供后续回滚使用。
 */

import type Database from 'better-sqlite3';
import { getDatabase } from '../database';

export interface FileSnapshot {
  id: number;
  run_id: string;
  step: number;
  tool_call_id: string | null;
  workspace_id: string | null;
  rel_path: string;
  existed: number;
  content: Buffer | null;
  sha256: string | null;
  created_at: string;
}

export interface CreateSnapshotInput {
  run_id: string;
  step: number;
  tool_call_id?: string | null;
  workspace_id?: string | null;
  rel_path: string;
  existed?: boolean | number;
  content?: string | Buffer | Uint8Array | null;
  sha256?: string | null;
  created_at?: string;
}

export class SnapshotRepo {
  private db: Database.Database;

  constructor(db?: Database.Database) {
    this.db = db || getDatabase();
  }

  create(input: CreateSnapshotInput): FileSnapshot {
    const now = new Date().toISOString();
    const content = input.content == null
      ? null
      : typeof input.content === 'string'
        ? Buffer.from(input.content, 'utf8')
        : Buffer.from(input.content);
    const existed = input.existed === undefined ? Number(content !== null) : Number(Boolean(input.existed));
    const result = this.db.prepare(`
      INSERT INTO file_snapshots (
        run_id, step, tool_call_id, workspace_id, rel_path,
        existed, content, sha256, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      input.run_id,
      input.step,
      input.tool_call_id ?? null,
      input.workspace_id ?? null,
      input.rel_path,
      existed,
      content,
      input.sha256 ?? null,
      input.created_at ?? now,
    );
    return this.getById(Number(result.lastInsertRowid))!;
  }

  save(input: CreateSnapshotInput): FileSnapshot {
    return this.create(input);
  }

  getById(id: number): FileSnapshot | null {
    return (this.db.prepare('SELECT * FROM file_snapshots WHERE id = ?').get(id) as FileSnapshot | undefined) ?? null;
  }

  listByRun(runId: string, options?: { step?: number; limit?: number }): FileSnapshot[] {
    let sql = 'SELECT * FROM file_snapshots WHERE run_id = ?';
    const params: unknown[] = [runId];
    if (options?.step !== undefined) {
      sql += ' AND step = ?';
      params.push(options.step);
    }
    sql += ' ORDER BY step ASC, id ASC';
    if (options?.limit !== undefined) {
      sql += ' LIMIT ?';
      params.push(options.limit);
    }
    return this.db.prepare(sql).all(...params) as FileSnapshot[];
  }

  getByRunId(runId: string, options?: { step?: number; limit?: number }): FileSnapshot[] {
    return this.listByRun(runId, options);
  }

  listByRunId(runId: string, options?: { step?: number; limit?: number }): FileSnapshot[] {
    return this.listByRun(runId, options);
  }

  listByRunAndStep(runId: string, step: number): FileSnapshot[] {
    return this.listByRun(runId, { step });
  }

  getLatest(runId: string, step?: number): FileSnapshot | null {
    let sql = 'SELECT * FROM file_snapshots WHERE run_id = ?';
    const params: unknown[] = [runId];
    if (step !== undefined) {
      sql += ' AND step = ?';
      params.push(step);
    }
    sql += ' ORDER BY step DESC, id DESC LIMIT 1';
    return (this.db.prepare(sql).get(...params) as FileSnapshot | undefined) ?? null;
  }

  delete(id: number): void {
    this.db.prepare('DELETE FROM file_snapshots WHERE id = ?').run(id);
  }

  deleteByRun(runId: string): void {
    this.db.prepare('DELETE FROM file_snapshots WHERE run_id = ?').run(runId);
  }

  deleteByRunId(runId: string): void {
    this.deleteByRun(runId);
  }

  count(runId?: string): number {
    if (runId) {
      return (this.db.prepare('SELECT COUNT(*) AS count FROM file_snapshots WHERE run_id = ?').get(runId) as { count: number }).count;
    }
    return (this.db.prepare('SELECT COUNT(*) AS count FROM file_snapshots').get() as { count: number }).count;
  }
}
