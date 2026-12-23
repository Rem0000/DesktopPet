/**
 * SQLite FTS5 检索适配器
 *
 * 使用 contentless FTS5 表与映射表保存字符串 ID 和原始 token 文本；
 * 查询通过 BM25 的相反数转换为“分数越高越相关”。
 */

import type Database from 'better-sqlite3';
import type { Bm25Hit } from '../retrieval/bm25Index';
import { tokenizeForBm25 } from '../retrieval/tokenize';

export type SqliteFtsKind = 'memory' | 'kb';

const TABLES: Record<SqliteFtsKind, { fts: string; map: string }> = {
  memory: { fts: 'memory_fts', map: 'memory_fts_map' },
  kb: { fts: 'kb_fts', map: 'kb_fts_map' },
};

type MappingRow = {
  id: string;
  fts_rowid: number;
  content_tokens: string;
};

function quoteFtsTerm(term: string): string {
  return `"${term.replace(/"/g, '""')}"`;
}

export class SqliteFtsIndex {
  private readonly ftsTable: string;
  private readonly mapTable: string;

  constructor(
    private readonly db: Database.Database,
    kind: SqliteFtsKind = 'memory',
  ) {
    const tables = TABLES[kind];
    this.ftsTable = tables.fts;
    this.mapTable = tables.map;
  }

  upsert(id: string, text: string): void {
    const tokens = tokenizeForBm25(text).join(' ');
    this.db.transaction(() => this.upsertUnsafe(id, tokens))();
  }

  upsertMany(entries: Array<{ id: string; text?: string; tokens?: string }>): void {
    if (entries.length === 0) return;
    const prepared = entries.map((entry) => ({
      id: entry.id,
      tokens: entry.tokens ?? tokenizeForBm25(entry.text ?? '').join(' '),
    }));
    this.db.transaction(() => {
      for (const entry of prepared) this.upsertUnsafe(entry.id, entry.tokens);
    })();
  }

  delete(id: string): boolean {
    return this.db.transaction(() => this.deleteUnsafe(id))();
  }

  deleteMany(ids: string[]): number {
    if (ids.length === 0) return 0;
    return this.db.transaction(() => ids.reduce(
      (count, id) => count + Number(this.deleteUnsafe(id)),
      0,
    ))();
  }

  clear(): void {
    this.db.transaction(() => {
      const rows = this.db.prepare(`
        SELECT fts_rowid, content_tokens FROM ${this.mapTable}
      `).all() as Array<{ fts_rowid: number; content_tokens: string }>;
      for (const row of rows) this.deleteFtsRow(row.fts_rowid, row.content_tokens);
      this.db.prepare(`DELETE FROM ${this.mapTable}`).run();
    })();
  }

  hasDocument(id: string): boolean {
    return Boolean(this.db.prepare(`SELECT 1 FROM ${this.mapTable} WHERE id = ?`).get(id));
  }

  search(query: string, topK = 20): Bm25Hit[] {
    if (topK <= 0) return [];
    const terms = tokenizeForBm25(query).filter((term) => term.length > 0);
    if (terms.length === 0) return [];
    const matchQuery = terms.map(quoteFtsTerm).join(' OR ');
    const rows = this.db.prepare(`
      SELECT m.id AS id, -bm25(${this.ftsTable}) AS score
      FROM ${this.ftsTable}
      JOIN ${this.mapTable} AS m ON m.fts_rowid = ${this.ftsTable}.rowid
      WHERE ${this.ftsTable} MATCH ?
      ORDER BY score DESC
      LIMIT ?
    `).all(matchQuery, topK) as Array<{ id: string; score: number }>;
    return rows.map((row) => ({ id: row.id, score: Number(row.score) }));
  }

  private getMapping(id: string): MappingRow | undefined {
    return this.db.prepare(`
      SELECT id, fts_rowid, content_tokens FROM ${this.mapTable} WHERE id = ?
    `).get(id) as MappingRow | undefined;
  }

  private nextRowId(): number {
    const row = this.db.prepare(`
      SELECT COALESCE(MAX(fts_rowid), 0) + 1 AS next_rowid FROM ${this.mapTable}
    `).get() as { next_rowid: number };
    return row.next_rowid;
  }

  private upsertUnsafe(id: string, contentTokens: string): void {
    const existing = this.getMapping(id);
    const rowid = existing?.fts_rowid ?? this.nextRowId();
    if (existing) this.deleteFtsRow(rowid, existing.content_tokens);
    this.db.prepare(`
      INSERT INTO ${this.ftsTable} (rowid, content_tokens) VALUES (?, ?)
    `).run(rowid, contentTokens);
    if (existing) {
      this.db.prepare(`
        UPDATE ${this.mapTable} SET content_tokens = ? WHERE id = ?
      `).run(contentTokens, id);
    } else {
      this.db.prepare(`
        INSERT INTO ${this.mapTable} (id, fts_rowid, content_tokens) VALUES (?, ?, ?)
      `).run(id, rowid, contentTokens);
    }
  }

  private deleteUnsafe(id: string): boolean {
    const mapping = this.getMapping(id);
    if (!mapping) return false;
    this.deleteFtsRow(mapping.fts_rowid, mapping.content_tokens);
    this.db.prepare(`DELETE FROM ${this.mapTable} WHERE id = ?`).run(id);
    return true;
  }

  private deleteFtsRow(rowid: number, contentTokens: string): void {
    this.db.prepare(`
      INSERT INTO ${this.ftsTable} (${this.ftsTable}, rowid, content_tokens)
      VALUES ('delete', ?, ?)
    `).run(rowid, contentTokens);
  }
}
