/**
 * Run Repository
 *
 * 管理 agent 运行记录的 CRUD 操作
 */

import type Database from 'better-sqlite3';
import { getDatabase } from '../database';

export interface Run {
  id: string;
  thread_id: string;
  mode: 'foreground' | 'background' | 'scheduled' | null;
  status: 'running' | 'waiting_approval' | 'completed' | 'failed' | 'cancelled' | 'interrupted';
  stop_reason: string | null;
  steps: number;
  input_tokens: number;
  output_tokens: number;
  cost_usd: number;
  started_at: string;
  ended_at: string | null;
  error_json: string | null;
}

export interface CreateRunInput {
  id: string;
  thread_id: string;
  mode?: 'foreground' | 'background' | 'scheduled';
  status?: 'running' | 'waiting_approval';
}

export interface UpdateRunInput {
  status?: 'running' | 'waiting_approval' | 'completed' | 'failed' | 'cancelled' | 'interrupted';
  stop_reason?: string;
  steps?: number;
  input_tokens?: number;
  output_tokens?: number;
  cost_usd?: number;
  ended_at?: string;
  error_json?: string;
}

export class RunRepo {
  private db: Database.Database;

  constructor(db?: Database.Database) {
    this.db = db || getDatabase();
  }

  /**
   * 创建新运行
   */
  create(input: CreateRunInput): Run {
    const now = new Date().toISOString();

    this.db.prepare(`
      INSERT INTO runs (
        id, thread_id, mode, status, steps, input_tokens, output_tokens,
        cost_usd, started_at
      ) VALUES (?, ?, ?, ?, 0, 0, 0, 0, ?)
    `).run(
      input.id,
      input.thread_id,
      input.mode ?? null,
      input.status ?? 'running',
      now
    );

    return this.getById(input.id)!;
  }

  /**
   * 根据 ID 获取运行
   */
  getById(id: string): Run | null {
    const row = this.db.prepare(`
      SELECT * FROM runs WHERE id = ?
    `).get(id);

    return row as Run | null;
  }

  /**
   * 获取会话的运行列表
   */
  getByThreadId(threadId: string, options?: {
    status?: string;
    limit?: number;
  }): Run[] {
    let sql = 'SELECT * FROM runs WHERE thread_id = ?';
    const params: any[] = [threadId];

    if (options?.status) {
      sql += ' AND status = ?';
      params.push(options.status);
    }

    sql += ' ORDER BY started_at DESC';

    if (options?.limit) {
      sql += ' LIMIT ?';
      params.push(options.limit);
    }

    return this.db.prepare(sql).all(...params) as Run[];
  }

  /**
   * 获取最新的运行
   */
  getLatestByThreadId(threadId: string): Run | null {
    const row = this.db.prepare(`
      SELECT * FROM runs
      WHERE thread_id = ?
      ORDER BY started_at DESC
      LIMIT 1
    `).get(threadId);

    return row as Run | null;
  }

  /**
   * 更新运行
   */
  update(id: string, input: UpdateRunInput): Run | null {
    const updates: string[] = [];
    const params: any[] = [];

    if (input.status !== undefined) {
      updates.push('status = ?');
      params.push(input.status);
    }

    if (input.stop_reason !== undefined) {
      updates.push('stop_reason = ?');
      params.push(input.stop_reason);
    }

    if (input.steps !== undefined) {
      updates.push('steps = ?');
      params.push(input.steps);
    }

    if (input.input_tokens !== undefined) {
      updates.push('input_tokens = ?');
      params.push(input.input_tokens);
    }

    if (input.output_tokens !== undefined) {
      updates.push('output_tokens = ?');
      params.push(input.output_tokens);
    }

    if (input.cost_usd !== undefined) {
      updates.push('cost_usd = ?');
      params.push(input.cost_usd);
    }

    if (input.ended_at !== undefined) {
      updates.push('ended_at = ?');
      params.push(input.ended_at);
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
      UPDATE runs SET ${updates.join(', ')} WHERE id = ?
    `).run(...params);

    return this.getById(id);
  }

  /**
   * 增量更新 token 和步数
   */
  incrementStats(id: string, deltaInput: number, deltaOutput: number, deltaSteps: number = 1): void {
    this.db.prepare(`
      UPDATE runs
      SET input_tokens = input_tokens + ?,
          output_tokens = output_tokens + ?,
          steps = steps + ?
      WHERE id = ?
    `).run(deltaInput, deltaOutput, deltaSteps, id);
  }

  /**
   * 标记运行完成
   */
  complete(id: string, stopReason?: string): Run | null {
    return this.update(id, {
      status: 'completed',
      stop_reason: stopReason,
      ended_at: new Date().toISOString()
    });
  }

  /**
   * 标记运行失败
   */
  fail(id: string, error: Error | string): Run | null {
    const errorJson = typeof error === 'string'
      ? JSON.stringify({ message: error })
      : JSON.stringify({ message: error.message, stack: error.stack });

    return this.update(id, {
      status: 'failed',
      error_json: errorJson,
      ended_at: new Date().toISOString()
    });
  }

  /**
   * 标记运行被取消
   */
  cancel(id: string): Run | null {
    return this.update(id, {
      status: 'cancelled',
      ended_at: new Date().toISOString()
    });
  }

  /**
   * 标记运行被中断（等待恢复）
   */
  interrupt(id: string): Run | null {
    return this.update(id, {
      status: 'interrupted'
    });
  }

  /**
   * 获取所有正在运行的 runs
   */
  getRunning(): Run[] {
    return this.db.prepare(`
      SELECT * FROM runs
      WHERE status = 'running'
      ORDER BY started_at ASC
    `).all() as Run[];
  }

  /**
   * 获取所有等待审批的 runs
   */
  getWaitingApproval(): Run[] {
    return this.db.prepare(`
      SELECT * FROM runs
      WHERE status = 'waiting_approval'
      ORDER BY started_at ASC
    `).all() as Run[];
  }

  /**
   * 获取所有中断的 runs（用于启动时恢复）
   */
  getInterrupted(): Run[] {
    return this.db.prepare(`
      SELECT * FROM runs
      WHERE status = 'interrupted'
      ORDER BY started_at ASC
    `).all() as Run[];
  }

  /**
   * 删除运行
   */
  delete(id: string): void {
    this.db.prepare('DELETE FROM runs WHERE id = ?').run(id);
  }

  /**
   * 统计运行数量
   */
  count(options?: {
    thread_id?: string;
    status?: string;
  }): number {
    let sql = 'SELECT COUNT(*) as count FROM runs WHERE 1=1';
    const params: any[] = [];

    if (options?.thread_id) {
      sql += ' AND thread_id = ?';
      params.push(options.thread_id);
    }

    if (options?.status) {
      sql += ' AND status = ?';
      params.push(options.status);
    }

    const result = this.db.prepare(sql).get(...params) as { count: number };
    return result.count;
  }

  /**
   * 获取运行统计信息
   */
  getStats(threadId?: string): {
    total: number;
    completed: number;
    failed: number;
    total_steps: number;
    total_tokens: number;
    total_cost: number;
  } {
    let sql = `
      SELECT
        COUNT(*) as total,
        SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) as completed,
        SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) as failed,
        SUM(steps) as total_steps,
        SUM(input_tokens + output_tokens) as total_tokens,
        SUM(cost_usd) as total_cost
      FROM runs
    `;

    const params: any[] = [];

    if (threadId) {
      sql += ' WHERE thread_id = ?';
      params.push(threadId);
    }

    return this.db.prepare(sql).get(...params) as any;
  }
}
