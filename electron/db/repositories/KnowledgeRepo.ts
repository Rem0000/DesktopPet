/**
 * Knowledge Repository
 *
 * 管理知识库文档与父子分块，文档删除时级联清理分块。
 */

import type Database from 'better-sqlite3';
import { getDatabase } from '../database';

export interface KnowledgeDocumentRow {
  id: string;
  title: string;
  path: string | null;
  created_at: string;
  source_name: string | null;
  relative_path: string | null;
  updated_at: string | null;
}

export interface KnowledgeChunkRow {
  rowid: number;
  id: string;
  document_id: string;
  parent_id: string | null;
  heading: string | null;
  content: string;
  ord: number;
  title: string | null;
  heading_path_json: string | null;
  start_offset: number | null;
  end_offset: number | null;
  parent_start_offset: number | null;
  parent_end_offset: number | null;
  kind: string | null;
}

export interface CreateKnowledgeDocumentInput {
  id: string;
  title: string;
  path?: string | null;
  source_name?: string | null;
  relative_path?: string | null;
  created_at?: string;
  updated_at?: string | null;
}

export interface CreateKnowledgeChunkInput {
  id: string;
  document_id: string;
  parent_id?: string | null;
  heading?: string | null;
  content: string;
  ord: number;
  title?: string | null;
  heading_path_json?: string | null;
  start_offset?: number | null;
  end_offset?: number | null;
  parent_start_offset?: number | null;
  parent_end_offset?: number | null;
  kind?: string | null;
}

export class KnowledgeRepo {
  private db: Database.Database;

  constructor(db?: Database.Database) {
    this.db = db || getDatabase();
  }

  createDocument(input: CreateKnowledgeDocumentInput): KnowledgeDocumentRow {
    const now = new Date().toISOString();
    this.db.prepare(`
      INSERT INTO kb_documents (
        id, title, path, created_at, source_name, relative_path, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(
      input.id,
      input.title,
      input.path ?? null,
      input.created_at ?? now,
      input.source_name ?? input.title,
      input.relative_path ?? null,
      input.updated_at ?? input.created_at ?? now,
    );
    return this.getDocument(input.id)!;
  }

  getDocument(id: string): KnowledgeDocumentRow | null {
    return (this.db.prepare('SELECT * FROM kb_documents WHERE id = ?').get(id) as
      | KnowledgeDocumentRow
      | undefined) ?? null;
  }

  listDocuments(): KnowledgeDocumentRow[] {
    return this.db.prepare(`
      SELECT * FROM kb_documents ORDER BY updated_at DESC, created_at DESC
    `).all() as KnowledgeDocumentRow[];
  }

  updateDocument(id: string, input: Partial<CreateKnowledgeDocumentInput>): KnowledgeDocumentRow | null {
    const fields: string[] = [];
    const params: unknown[] = [];
    const assign = (column: string, value: unknown) => {
      fields.push(`${column} = ?`);
      params.push(value);
    };
    if (input.title !== undefined) assign('title', input.title);
    if (input.path !== undefined) assign('path', input.path);
    if (input.source_name !== undefined) assign('source_name', input.source_name);
    if (input.relative_path !== undefined) assign('relative_path', input.relative_path);
    if (input.updated_at !== undefined) assign('updated_at', input.updated_at);
    if (fields.length === 0) return this.getDocument(id);
    params.push(id);
    this.db.prepare(`UPDATE kb_documents SET ${fields.join(', ')} WHERE id = ?`).run(...params);
    return this.getDocument(id);
  }

  deleteDocument(id: string): boolean {
    return this.db.prepare('DELETE FROM kb_documents WHERE id = ?').run(id).changes > 0;
  }

  createChunk(input: CreateKnowledgeChunkInput): KnowledgeChunkRow {
    this.db.prepare(`
      INSERT INTO kb_chunks (
        id, document_id, parent_id, heading, content, ord, title,
        heading_path_json, start_offset, end_offset, parent_start_offset,
        parent_end_offset, kind
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      input.id,
      input.document_id,
      input.parent_id ?? null,
      input.heading ?? null,
      input.content,
      input.ord,
      input.title ?? null,
      input.heading_path_json ?? null,
      input.start_offset ?? null,
      input.end_offset ?? null,
      input.parent_start_offset ?? null,
      input.parent_end_offset ?? null,
      input.kind ?? null,
    );
    return this.getChunk(input.id)!;
  }

  getChunk(id: string): KnowledgeChunkRow | null {
    return (this.db.prepare('SELECT * FROM kb_chunks WHERE id = ?').get(id) as
      | KnowledgeChunkRow
      | undefined) ?? null;
  }

  getChunksByDocument(documentId: string): KnowledgeChunkRow[] {
    return this.db.prepare(`
      SELECT * FROM kb_chunks WHERE document_id = ? ORDER BY ord ASC, rowid ASC
    `).all(documentId) as KnowledgeChunkRow[];
  }

  listChunks(options?: { kind?: string; document_id?: string }): KnowledgeChunkRow[] {
    let sql = 'SELECT * FROM kb_chunks WHERE 1 = 1';
    const params: unknown[] = [];
    if (options?.kind) {
      sql += ' AND kind = ?';
      params.push(options.kind);
    }
    if (options?.document_id) {
      sql += ' AND document_id = ?';
      params.push(options.document_id);
    }
    sql += ' ORDER BY document_id ASC, ord ASC, rowid ASC';
    return this.db.prepare(sql).all(...params) as KnowledgeChunkRow[];
  }

  replaceDocumentChunks(documentId: string, chunks: CreateKnowledgeChunkInput[]): KnowledgeChunkRow[] {
    const replace = this.db.transaction(() => {
      this.db.prepare('DELETE FROM kb_chunks WHERE document_id = ?').run(documentId);
      for (const chunk of chunks) this.createChunk(chunk);
    });
    replace();
    return this.getChunksByDocument(documentId);
  }

  deleteChunksByDocument(documentId: string): number {
    return this.db.prepare('DELETE FROM kb_chunks WHERE document_id = ?').run(documentId).changes;
  }

  deleteChunk(id: string): boolean {
    return this.db.prepare('DELETE FROM kb_chunks WHERE id = ?').run(id).changes > 0;
  }

  countDocuments(): number {
    return (this.db.prepare('SELECT COUNT(*) AS count FROM kb_documents').get() as { count: number }).count;
  }

  countChunks(options?: { kind?: string }): number {
    if (options?.kind) {
      return (this.db.prepare('SELECT COUNT(*) AS count FROM kb_chunks WHERE kind = ?')
        .get(options.kind) as { count: number }).count;
    }
    return (this.db.prepare('SELECT COUNT(*) AS count FROM kb_chunks').get() as { count: number }).count;
  }
}
