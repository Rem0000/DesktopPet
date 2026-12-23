/**
 * Approval Repository
 *
 * 管理需要用户确认的工具调用审批记录。
 */

import type Database from 'better-sqlite3';
import { getDatabase } from '../database';

export type ApprovalDecision = 'approved' | 'rejected' | 'timeout';
export type ApprovalScope = 'once' | 'session' | 'always';

export interface Approval {
  id: string;
  run_id: string | null;
  tool_call_id: string | null;
  preview_json: string;
  decision: ApprovalDecision | null;
  scope: ApprovalScope | null;
  reason: string | null;
  requested_at: string;
  decided_at: string | null;
}

export interface CreateApprovalInput {
  id: string;
  run_id?: string | null;
  tool_call_id?: string | null;
  preview_json: string;
  decision?: ApprovalDecision | null;
  scope?: ApprovalScope | null;
  reason?: string | null;
  requested_at?: string;
  decided_at?: string | null;
}

export interface UpdateApprovalInput {
  decision?: ApprovalDecision | null;
  scope?: ApprovalScope | null;
  reason?: string | null;
  decided_at?: string | null;
}

export class ApprovalRepo {
  private db: Database.Database;

  constructor(db?: Database.Database) {
    this.db = db || getDatabase();
  }

  create(input: CreateApprovalInput): Approval {
    const now = new Date().toISOString();
    this.db.prepare(`
      INSERT INTO approvals (
        id, run_id, tool_call_id, preview_json, decision, scope,
        reason, requested_at, decided_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      input.id,
      input.run_id ?? null,
      input.tool_call_id ?? null,
      input.preview_json,
      input.decision ?? null,
      input.scope ?? null,
      input.reason ?? null,
      input.requested_at ?? now,
      input.decided_at ?? null,
    );
    return this.getById(input.id)!;
  }

  getById(id: string): Approval | null {
    return (this.db.prepare('SELECT * FROM approvals WHERE id = ?').get(id) as Approval | undefined) ?? null;
  }

  list(options?: {
    run_id?: string;
    decision?: ApprovalDecision | null;
    scope?: ApprovalScope;
    pending?: boolean;
    limit?: number;
    offset?: number;
  }): Approval[] {
    let sql = 'SELECT * FROM approvals WHERE 1 = 1';
    const params: unknown[] = [];

    if (options?.run_id !== undefined) {
      sql += ' AND run_id = ?';
      params.push(options.run_id);
    }
    if (options?.decision !== undefined) {
      if (options.decision === null) sql += ' AND decision IS NULL';
      else {
        sql += ' AND decision = ?';
        params.push(options.decision);
      }
    }
    if (options?.pending) sql += ' AND decision IS NULL';
    if (options?.scope) {
      sql += ' AND scope = ?';
      params.push(options.scope);
    }

    sql += ' ORDER BY requested_at DESC';
    if (options?.limit !== undefined) {
      sql += ' LIMIT ?';
      params.push(options.limit);
    }
    if (options?.offset !== undefined) {
      sql += ' OFFSET ?';
      params.push(options.offset);
    }
    return this.db.prepare(sql).all(...params) as Approval[];
  }

  getByRunId(runId: string): Approval[] {
    return this.list({ run_id: runId });
  }

  listByRunId(runId: string): Approval[] {
    return this.getByRunId(runId);
  }

  getPending(options?: { run_id?: string; limit?: number }): Approval[] {
    return this.list({ pending: true, ...options });
  }

  update(id: string, input: UpdateApprovalInput): Approval | null {
    const fields: string[] = [];
    const params: unknown[] = [];

    if (input.decision !== undefined) {
      fields.push('decision = ?');
      params.push(input.decision);
    }
    if (input.scope !== undefined) {
      fields.push('scope = ?');
      params.push(input.scope);
    }
    if (input.reason !== undefined) {
      fields.push('reason = ?');
      params.push(input.reason);
    }
    if (input.decided_at !== undefined) {
      fields.push('decided_at = ?');
      params.push(input.decided_at);
    }

    if (fields.length === 0) return this.getById(id);
    params.push(id);
    this.db.prepare(`UPDATE approvals SET ${fields.join(', ')} WHERE id = ?`).run(...params);
    return this.getById(id);
  }

  decide(
    id: string,
    decision: ApprovalDecision,
    options: { scope?: ApprovalScope; reason?: string; decided_at?: string } = {},
  ): Approval | null {
    return this.update(id, {
      decision,
      scope: options.scope,
      reason: options.reason,
      decided_at: options.decided_at ?? new Date().toISOString(),
    });
  }

  delete(id: string): void {
    this.db.prepare('DELETE FROM approvals WHERE id = ?').run(id);
  }

  deleteByRunId(runId: string): void {
    this.db.prepare('DELETE FROM approvals WHERE run_id = ?').run(runId);
  }

  count(options?: { run_id?: string; pending?: boolean }): number {
    let sql = 'SELECT COUNT(*) AS count FROM approvals WHERE 1 = 1';
    const params: unknown[] = [];
    if (options?.run_id !== undefined) {
      sql += ' AND run_id = ?';
      params.push(options.run_id);
    }
    if (options?.pending) sql += ' AND decision IS NULL';
    return (this.db.prepare(sql).get(...params) as { count: number }).count;
  }
}
