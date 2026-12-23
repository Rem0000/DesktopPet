/**
 * Provider Repository
 *
 * 单行 Provider 配置。安全约束：只允许持久化 encrypted_api_key，
 * 任何明文 apiKey 字段都会被拒绝，不得写入 SQLite。
 */

import type Database from 'better-sqlite3';
import { getDatabase } from '../database';

export interface ProviderConfigRow {
  id: number;
  base_url: string;
  model: string;
  planner_model: string | null;
  encrypted_api_key: string | null;
  updated_at: string;
}

export interface UpsertProviderConfigInput {
  base_url: string;
  model: string;
  planner_model?: string | null;
  encrypted_api_key?: string | null;
  updated_at?: string;
}

export class ProviderRepo {
  private db: Database.Database;

  constructor(db?: Database.Database) {
    this.db = db || getDatabase();
  }

  get(): ProviderConfigRow | null {
    return (this.db.prepare('SELECT * FROM provider_config WHERE id = 1').get() as
      | ProviderConfigRow
      | undefined) ?? null;
  }

  upsert(input: UpsertProviderConfigInput): ProviderConfigRow {
    if ('apiKey' in input || 'api_key' in input) {
      throw new Error('ProviderRepo 禁止接收明文 API Key');
    }
    const now = new Date().toISOString();
    this.db.prepare(`
      INSERT INTO provider_config (
        id, base_url, model, planner_model, encrypted_api_key, updated_at
      ) VALUES (1, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        base_url = excluded.base_url,
        model = excluded.model,
        planner_model = excluded.planner_model,
        encrypted_api_key = excluded.encrypted_api_key,
        updated_at = excluded.updated_at
    `).run(
      input.base_url,
      input.model,
      input.planner_model ?? null,
      input.encrypted_api_key ?? null,
      input.updated_at ?? now,
    );
    return this.get()!;
  }

  updateEncryptedApiKey(encryptedApiKey: string | null): ProviderConfigRow | null {
    const result = this.db.prepare(`
      UPDATE provider_config SET encrypted_api_key = ?, updated_at = ? WHERE id = 1
    `).run(encryptedApiKey, new Date().toISOString());
    return result.changes > 0 ? this.get() : null;
  }

  delete(): void {
    this.db.prepare('DELETE FROM provider_config WHERE id = 1').run();
  }
}
