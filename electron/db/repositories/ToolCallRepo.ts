/**
 * ToolCall Repository
 *
 * 管理工具调用记录的 CRUD 操作
 */

import type Database from 'better-sqlite3';
import { getDatabase } from '../database';

export interface ToolCall {
  id: string;
  run_id: string | null;
  step: number;
  name: string;
  input_json: string;
  ok: number;
  error_code: string | null;
  output_preview: string | null;
  output_ref: string | null;
  latency_ms: number | null;
  created_at: string;
}

export interface CreateToolCallInput {
  id: string;
  run_id?: string | null;
  step: number;
  name: string;
  input_json: string;
  ok?: boolean;
  error_code?: string | null;
  output_preview?: string | null;
  output_ref?: string | null;
  latency_ms?: number | null;
}

export interface UpdateToolCallInput {
  ok?: boolean;
  error_code?: string | null;
  output_preview?: string | null;
  output_ref?: string | null;
  latency_ms?: number | null;
}

export class ToolCallRepo {
  private db: Database.Database;

  constructor(db?: Database.Database) {
    this.db = db || getDatabase();
  }

  /**
   * 创建新工具调用记录
   */
  create(input: CreateToolCallInput): ToolCall {
    const now = new Date().toISOString();

    this.db.prepare(`
      INSERT INTO tool_calls (
        id, run_id, step, name, input_json, ok, error_code,
        output_preview, output_ref, latency_ms, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      input.id,
      input.run_id ?? null,
      input.step,
      input.name,
      input.input_json,
      input.ok ? 1 : 0,
      input.error_code ?? null,
      input.output_preview ?? null,
      input.output_ref ?? null,
      input.latency_ms ?? null,
      now
    );

    return this.getById(input.id)!;
  }

  /**
   * 根据 ID 获取工具调用
   */
  getById(id: string): ToolCall | null {
    const row = this.db.prepare(`
      SELECT * FROM tool_calls WHERE id = ?
    `).get(id);

    return row as ToolCall | null;
  }

  /**
   * 获取 run 的所有工具调用
   */
  getByRunId(runId: string): ToolCall[] {
    return this.db.prepare(`
      SELECT * FROM tool_calls
      WHERE run_id = ?
      ORDER BY step ASC, created_at ASC
    `).all(runId) as ToolCall[];
  }

  /**
   * 获取指定步骤的工具调用
   */
  getByRunIdAndStep(runId: string, step: number): ToolCall[] {
    return this.db.prepare(`
      SELECT * FROM tool_calls
      WHERE run_id = ? AND step = ?
      ORDER BY created_at ASC
    `).all(runId, step) as ToolCall[];
  }

  /**
   * 更新工具调用
   */
  update(id: string, input: UpdateToolCallInput): ToolCall | null {
    const updates: string[] = [];
    const params: any[] = [];

    if (input.ok !== undefined) {
      updates.push('ok = ?');
      params.push(input.ok ? 1 : 0);
    }

    if (input.error_code !== undefined) {
      updates.push('error_code = ?');
      params.push(input.error_code);
    }

    if (input.output_preview !== undefined) {
      updates.push('output_preview = ?');
      params.push(input.output_preview);
    }

    if (input.output_ref !== undefined) {
      updates.push('output_ref = ?');
      params.push(input.output_ref);
    }

    if (input.latency_ms !== undefined) {
      updates.push('latency_ms = ?');
      params.push(input.latency_ms);
    }

    if (updates.length === 0) {
      return this.getById(id);
    }

    params.push(id);

    this.db.prepare(`
      UPDATE tool_calls SET ${updates.join(', ')} WHERE id = ?
    `).run(...params);

    return this.getById(id);
  }

  /**
   * 删除工具调用
   */
  delete(id: string): void {
    this.db.prepare('DELETE FROM tool_calls WHERE id = ?').run(id);
  }

  /**
   * 删除 run 的所有工具调用
   */
  deleteByRunId(runId: string): void {
    this.db.prepare('DELETE FROM tool_calls WHERE run_id = ?').run(runId);
  }

  /**
   * 获取工具调用统计
   */
  getStats(runId?: string): {
    total: number;
    success: number;
    failed: number;
    avg_latency: number | null;
  } {
    let sql = `
      SELECT
        COUNT(*) as total,
        SUM(CASE WHEN ok = 1 THEN 1 ELSE 0 END) as success,
        SUM(CASE WHEN ok = 0 THEN 1 ELSE 0 END) as failed,
        AVG(latency_ms) as avg_latency
      FROM tool_calls
    `;

    const params: any[] = [];

    if (runId) {
      sql += ' WHERE run_id = ?';
      params.push(runId);
    }

    return this.db.prepare(sql).get(...params) as any;
  }

  /**
   * 获取工具使用频率统计
   */
  getToolUsageStats(options?: {
    run_id?: string;
    limit?: number;
  }): Array<{ name: string; count: number; success_rate: number }> {
    let sql = `
      SELECT
        name,
        COUNT(*) as count,
        CAST(SUM(ok) AS FLOAT) / COUNT(*) as success_rate
      FROM tool_calls
    `;

    const params: any[] = [];

    if (options?.run_id) {
      sql += ' WHERE run_id = ?';
      params.push(options.run_id);
    }

    sql += ' GROUP BY name ORDER BY count DESC';

    if (options?.limit) {
      sql += ' LIMIT ?';
      params.push(options.limit);
    }

    return this.db.prepare(sql).all(...params) as any[];
  }

  /**
   * 存储大输出到 tool_outputs 表
   */
  storeOutput(ref: string, content: string | Buffer): void {
    const buffer = typeof content === 'string' ? Buffer.from(content, 'utf-8') : content;

    this.db.prepare(`
      INSERT OR REPLACE INTO tool_outputs (ref, content, size)
      VALUES (?, ?, ?)
    `).run(ref, buffer, buffer.length);
  }

  /**
   * 读取大输出
   */
  getOutput(ref: string): Buffer | null {
    const row = this.db.prepare(`
      SELECT content FROM tool_outputs WHERE ref = ?
    `).get(ref) as { content: Buffer } | undefined;

    return row?.content ?? null;
  }

  /**
   * 删除大输出
   */
  deleteOutput(ref: string): void {
    this.db.prepare('DELETE FROM tool_outputs WHERE ref = ?').run(ref);
  }

  /**
   * 获取失败的工具调用（用于排查问题）
   */
  getFailedCalls(options?: {
    run_id?: string;
    tool_name?: string;
    limit?: number;
  }): ToolCall[] {
    let sql = 'SELECT * FROM tool_calls WHERE ok = 0';
    const params: any[] = [];

    if (options?.run_id) {
      sql += ' AND run_id = ?';
      params.push(options.run_id);
    }

    if (options?.tool_name) {
      sql += ' AND name = ?';
      params.push(options.tool_name);
    }

    sql += ' ORDER BY created_at DESC';

    if (options?.limit) {
      sql += ' LIMIT ?';
      params.push(options.limit);
    }

    return this.db.prepare(sql).all(...params) as ToolCall[];
  }
}
