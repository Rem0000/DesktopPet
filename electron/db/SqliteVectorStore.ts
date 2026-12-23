/**
 * SQLite 向量存储适配器（sqlite-vec）
 *
 * 使用字符串 ID ↔ 整型 rowid 映射，避免让业务层感知 vec0 的内部 rowid。
 * 表结构由 001/002 迁移固定为 512 维；构造时可显式覆盖以便测试或未来迁移。
 */

import type Database from 'better-sqlite3';
import { cosineSimilarity, type VectorSearchHit } from '../retrieval/vectorStore';

export type SqliteVectorKind = 'memory' | 'kb';

const TABLES: Record<SqliteVectorKind, { vec: string; map: string }> = {
  memory: { vec: 'memory_vec', map: 'memory_vec_map' },
  kb: { vec: 'kb_vec', map: 'kb_vec_map' },
};

type MappingRow = {
  id: string;
  vec_rowid: number;
  dimension: number;
};

function decodeEmbedding(raw: unknown): number[] | undefined {
  if (raw instanceof Uint8Array) {
    const bytes = new Uint8Array(raw.byteLength);
    bytes.set(raw);
    if (bytes.byteLength % 4 !== 0) return undefined;
    return Array.from(new Float32Array(bytes.buffer));
  }
  if (Array.isArray(raw) && raw.every((value) => typeof value === 'number')) {
    return raw as number[];
  }
  return undefined;
}

function toFloat32(vector: number[]): Float32Array {
  return new Float32Array(vector);
}

export class SqliteVectorStore {
  private readonly vecTable: string;
  private readonly mapTable: string;

  constructor(
    private readonly db: Database.Database,
    kind: SqliteVectorKind = 'memory',
    readonly dimension = 512,
  ) {
    const tables = TABLES[kind];
    this.vecTable = tables.vec;
    this.mapTable = tables.map;
  }

  async initialize(): Promise<void> {
    if (!Number.isInteger(this.dimension) || this.dimension <= 0) {
      throw new Error('向量维度必须为正整数');
    }
  }

  get(id: string): number[] | undefined {
    const mapping = this.getMapping(id);
    if (!mapping) return undefined;
    const row = this.db.prepare(`
      SELECT embedding FROM ${this.vecTable} WHERE rowid = ?
    `).get(Number(mapping.vec_rowid)) as { embedding: unknown } | undefined;
    return row ? decodeEmbedding(row.embedding) : undefined;
  }

  has(id: string): boolean {
    return Boolean(
      this.db.prepare(`SELECT 1 FROM ${this.mapTable} WHERE id = ?`).get(id),
    );
  }

  listIds(): string[] {
    return this.db.prepare(`
      SELECT id FROM ${this.mapTable} ORDER BY vec_rowid ASC
    `).pluck().all() as string[];
  }

  async upsert(id: string, vector: number[]): Promise<void> {
    this.upsertSync(id, vector);
  }

  upsertSync(id: string, vector: number[]): void {
    this.assertVector(vector);
    this.db.transaction(() => this.upsertUnsafe(id, vector))();
  }

  async upsertMany(entries: Array<{ id: string; vector: number[] }>): Promise<void> {
    this.upsertManySync(entries);
  }

  upsertManySync(entries: Array<{ id: string; vector: number[] }>): void {
    if (entries.length === 0) return;
    for (const entry of entries) this.assertVector(entry.vector);
    this.db.transaction(() => {
      for (const entry of entries) this.upsertUnsafe(entry.id, entry.vector);
    })();
  }

  async delete(id: string): Promise<void> {
    this.deleteSync(id);
  }

  deleteSync(id: string): boolean {
    return this.db.transaction(() => {
      const mapping = this.getMapping(id);
      if (!mapping) return false;
      this.db.prepare(`DELETE FROM ${this.vecTable} WHERE rowid = CAST(? AS INTEGER)`)
        .run(BigInt(mapping.vec_rowid));
      this.db.prepare(`DELETE FROM ${this.mapTable} WHERE id = ?`).run(id);
      return true;
    })();
  }

  async deleteMany(ids: string[]): Promise<void> {
    this.deleteManySync(ids);
  }

  deleteManySync(ids: string[]): number {
    if (ids.length === 0) return 0;
    return this.db.transaction(() => ids.reduce(
      (count, id) => count + Number(this.deleteUnsafe(id)),
      0,
    ))();
  }

  async clear(): Promise<void> {
    this.clearSync();
  }

  clearSync(): void {
    this.db.transaction(() => {
      const rows = this.db.prepare(`
        SELECT vec_rowid FROM ${this.mapTable}
      `).all() as Array<{ vec_rowid: number }>;
      const remove = this.db.prepare(`
        DELETE FROM ${this.vecTable} WHERE rowid = CAST(? AS INTEGER)
      `);
      for (const row of rows) remove.run(BigInt(row.vec_rowid));
      this.db.prepare(`DELETE FROM ${this.mapTable}`).run();
    })();
  }

  search(queryVector: number[], topK = 20): VectorSearchHit[] {
    if (queryVector.length === 0 || topK <= 0) return [];
    if (queryVector.length !== this.dimension) return [];
    const limit = Math.max(topK, Math.min(topK * 4, 256));
    const rows = this.db.prepare(`
      WITH knn AS (
        SELECT rowid, embedding, distance
        FROM ${this.vecTable}
        WHERE embedding MATCH ?
        ORDER BY distance
        LIMIT ?
      )
      SELECT m.id AS id, knn.embedding AS embedding
      FROM knn
      JOIN ${this.mapTable} AS m ON m.vec_rowid = knn.rowid
      ORDER BY knn.distance
    `).all(toFloat32(queryVector), limit) as Array<{ id: string; embedding: unknown }>;

    return rows
      .map((row) => {
        const embedding = decodeEmbedding(row.embedding);
        return embedding
          ? { id: row.id, score: cosineSimilarity(queryVector, embedding) }
          : null;
      })
      .filter((hit): hit is VectorSearchHit => hit !== null)
      .sort((a, b) => b.score - a.score)
      .slice(0, topK);
  }

  searchVector(queryVector: number[], topK = 20): VectorSearchHit[] {
    return this.search(queryVector, topK);
  }

  private assertVector(vector: number[]): void {
    if (vector.length === 0) throw new Error('向量不能为空');
    if (vector.length !== this.dimension) {
      throw new Error(`向量维度不匹配：期望 ${this.dimension}，实际 ${vector.length}`);
    }
    if (vector.some((value) => !Number.isFinite(value))) {
      throw new Error('向量包含非有限数值');
    }
  }

  private getMapping(id: string): MappingRow | undefined {
    return this.db.prepare(`
      SELECT id, vec_rowid, dimension FROM ${this.mapTable} WHERE id = ?
    `).get(id) as MappingRow | undefined;
  }

  private nextRowId(): number {
    const row = this.db.prepare(`
      SELECT COALESCE(MAX(vec_rowid), 0) + 1 AS next_rowid FROM ${this.mapTable}
    `).get() as { next_rowid: number };
    return row.next_rowid;
  }

  private upsertUnsafe(id: string, vector: number[]): void {
    const existing = this.getMapping(id);
    const rowid = existing?.vec_rowid ?? this.nextRowId();
    if (existing) {
      this.db.prepare(`DELETE FROM ${this.vecTable} WHERE rowid = CAST(? AS INTEGER)`)
        .run(BigInt(rowid));
    }
    this.db.prepare(`
      INSERT INTO ${this.vecTable} (rowid, embedding) VALUES (CAST(? AS INTEGER), ?)
    `).run(BigInt(rowid), toFloat32(vector));

    if (existing) {
      this.db.prepare(`
        UPDATE ${this.mapTable} SET dimension = ? WHERE id = ?
      `).run(vector.length, id);
    } else {
      this.db.prepare(`
        INSERT INTO ${this.mapTable} (id, vec_rowid, dimension) VALUES (?, ?, ?)
      `).run(id, rowid, vector.length);
    }
  }

  private deleteUnsafe(id: string): boolean {
    const mapping = this.getMapping(id);
    if (!mapping) return false;
    this.db.prepare(`DELETE FROM ${this.vecTable} WHERE rowid = CAST(? AS INTEGER)`)
      .run(BigInt(mapping.vec_rowid));
    this.db.prepare(`DELETE FROM ${this.mapTable} WHERE id = ?`).run(id);
    return true;
  }
}
