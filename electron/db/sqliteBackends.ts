/**
 * SQLite Store 后端实现
 *
 * 通过依赖注入挂到现有 Store 上；Store 对外 API 保持不变，默认仍使用 JSON。
 * 只有显式启用 `DESKTOP_PET_STORAGE=sqlite` 时才由主进程装配这些后端。
 */

import { randomUUID } from 'node:crypto';
import { copyFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type Database from 'better-sqlite3';
import type {
  ChatError,
  ChatMessage,
  ChatMessageStatus,
  ChatRole,
  ChatSession,
  ChatSessionSummary,
  MemoryImportance,
  MemoryItem as ContractMemoryItem,
  MemoryUpdateInput,
  MemoryWriteInput,
  ProviderConfigInput,
  ProviderPublicConfig,
  ProviderRuntimeConfig,
  Reminder,
  ReminderCreateInput,
  SessionMemorySummary,
} from '../../src/chat/contracts';
import { DEFAULT_LIVE2D_PACKAGE_ID } from '../live2dLibrary';
import type { ChatStoreBackend, SecretCipher } from '../chat/chatStore';
import type { DailyMeetStoreBackend } from '../chat/dailyMeetStore';
import {
  MAX_ITEMS,
  assertSafeMemoryContent,
  memoryEmbeddingText,
  normalizeImportance,
  normalizeKey,
  type MemoryStoreBackend,
} from '../chat/memoryStore';
import {
  assertKnowledgeIndexIntegrity,
  type KnowledgeChunk,
  type KnowledgeDocument,
  type KnowledgeHit,
  type KnowledgeStoreBackend,
  type KnowledgeStoreOptions,
} from '../chat/knowledgeStore';
import { embedQuery, embedTexts } from '../retrieval/embeddingService';
import { hybridSearch } from '../retrieval/hybridSearch';
import { chunkMarkdownParentChild } from '../retrieval/markdownChunker';
import * as rerankService from '../retrieval/rerankerService';
import { extractSearchTerms } from '../retrieval/tokenize';
import { EmbeddingModelError, type RerankFn, type RerankItem } from '../retrieval/types';
import type { ReminderStoreBackend } from '../reminders/reminderStore';
import { MAX_REMINDERS } from '../reminders/reminderStore';
import {
  DailyMeetRepo,
  KnowledgeRepo,
  MemoryRepo,
  MemorySummaryRepo,
  MessageRepo,
  ProviderRepo,
  ReminderRepo,
  ThreadRepo,
  type KnowledgeChunkRow,
  type MemoryItem as MemoryRow,
  type ReminderRow,
} from './repositories';
import { SqliteFtsIndex } from './SqliteFtsIndex';
import { SqliteVectorStore } from './SqliteVectorStore';

const DEFAULT_BASE_URL = 'https://api.deepseek.com';
const DEFAULT_MODEL = 'deepseek-chat';
const KNOWLEDGE_REBUILD_BATCH_SIZE = 8;

function titleFrom(text: string): string {
  const normalized = text.replace(/\s+/g, ' ').trim();
  return normalized.length > 32 ? `${normalized.slice(0, 32)}…` : normalized;
}

function clone<T>(value: T): T {
  return structuredClone(value);
}

function asChatStatus(value: string | null): ChatMessageStatus {
  return value === 'streaming' || value === 'complete' || value === 'cancelled' || value === 'error'
    ? value
    : 'complete';
}

function parseChatError(value: string | null): ChatError | undefined {
  if (!value) return undefined;
  try {
    const parsed: unknown = JSON.parse(value);
    if (!parsed || typeof parsed !== 'object') return undefined;
    const candidate = parsed as Partial<ChatError>;
    if (
      typeof candidate.message !== 'string' ||
      typeof candidate.retryable !== 'boolean' ||
      typeof candidate.code !== 'string'
    ) {
      return undefined;
    }
    return {
      code: candidate.code as ChatError['code'],
      message: candidate.message,
      retryable: candidate.retryable,
    };
  } catch {
    return undefined;
  }
}

function parseStringArray(value: string | null): string[] | undefined {
  if (!value) return undefined;
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) && parsed.every((item) => typeof item === 'string')
      ? parsed
      : undefined;
  } catch {
    return undefined;
  }
}

function parseHeadingPath(value: string | null, heading: string | null): string[] {
  if (value) {
    try {
      const parsed: unknown = JSON.parse(value);
      if (Array.isArray(parsed) && parsed.every((part) => typeof part === 'string')) return parsed;
    } catch {
      // fall through to heading text
    }
  }
  if (!heading) return [];
  return heading.split(' / ').filter(Boolean);
}

export class SqliteChatBackend implements ChatStoreBackend {
  private readonly threadRepo: ThreadRepo;
  private readonly messageRepo: MessageRepo;
  private readonly providerRepo: ProviderRepo;
  private memoryApiKey = '';

  constructor(
    private readonly db: Database.Database,
    private readonly cipher: SecretCipher,
  ) {
    this.threadRepo = new ThreadRepo(db);
    this.messageRepo = new MessageRepo(db);
    this.providerRepo = new ProviderRepo(db);
  }

  async initialize(): Promise<void> {
    // Schema 已由迁移系统准备；此处不访问全局数据库。
  }

  listSessions(packageId?: string): ChatSessionSummary[] {
    const sql = `
      SELECT
        t.id,
        t.package_id,
        t.title,
        t.created_at,
        t.updated_at,
        COUNT(m.id) AS message_count
      FROM threads AS t
      LEFT JOIN messages AS m ON m.thread_id = t.id
      WHERE t.profile = 'companion'
      ${packageId ? 'AND t.package_id = ?' : ''}
      GROUP BY t.id
      ORDER BY t.updated_at DESC
    `;
    const rows = (packageId
      ? this.db.prepare(sql).all(packageId)
      : this.db.prepare(sql).all()) as Array<{
        id: string;
        package_id: string | null;
        title: string | null;
        created_at: string;
        updated_at: string;
        message_count: number;
      }>;

    return rows.map((row) => ({
      id: row.id,
      packageId: row.package_id || DEFAULT_LIVE2D_PACKAGE_ID,
      title: row.title || '新对话',
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      messageCount: Number(row.message_count),
    }));
  }

  getSession(sessionId: string): ChatSession | null {
    const thread = this.threadRepo.getById(sessionId);
    if (!thread || thread.profile !== 'companion') return null;
    const messages = this.messageRepo
      .getByThreadId(sessionId, { ascending: true })
      .map((message) => this.mapMessage(message));
    return {
      id: thread.id,
      packageId: thread.package_id || DEFAULT_LIVE2D_PACKAGE_ID,
      title: thread.title || '新对话',
      createdAt: thread.created_at,
      updatedAt: thread.updated_at,
      messages,
    };
  }

  async createSession(packageId: string): Promise<ChatSession> {
    const normalized = packageId.trim();
    if (!normalized) throw new Error('模型包标识无效');
    const id = randomUUID();
    this.db.transaction(() => {
      this.threadRepo.create({
        id,
        profile: 'companion',
        package_id: normalized,
        title: '新对话',
      });
    })();
    return this.getSession(id)!;
  }

  async deleteSession(sessionId: string): Promise<boolean> {
    return this.db.transaction(() => {
      const thread = this.threadRepo.getById(sessionId);
      if (!thread || thread.profile !== 'companion') return false;
      this.threadRepo.delete(sessionId);
      return true;
    })();
  }

  async deleteSessionsByPackageId(packageId: string): Promise<string[]> {
    const ids = this.db.prepare(`
      SELECT id FROM threads
      WHERE profile = 'companion' AND package_id = ?
    `).pluck().all(packageId) as string[];
    if (ids.length === 0) return [];
    this.db.transaction(() => {
      for (const id of ids) this.threadRepo.delete(id);
    })();
    return ids;
  }

  async appendMessage(
    sessionId: string,
    role: ChatRole,
    content: string,
    status: ChatMessageStatus = 'complete',
    importance?: 1 | 2 | 3,
  ): Promise<ChatMessage> {
    const id = randomUUID();
    this.db.transaction(() => {
      const thread = this.threadRepo.getById(sessionId);
      if (!thread || thread.profile !== 'companion') throw new Error('会话不存在');
      const existing = this.messageRepo.getByThreadId(sessionId, { ascending: true });
      const firstUser = role === 'user' && !existing.some((message) => message.role === 'user');
      this.messageRepo.create({
        id,
        thread_id: sessionId,
        role,
        content,
        status,
        importance: importance === 1 || importance === 2 || importance === 3 ? importance : null,
      });
      if (firstUser) {
        this.threadRepo.update(sessionId, { title: titleFrom(content) || '新对话' });
      } else {
        this.threadRepo.touch(sessionId);
      }
    })();
    return this.mapMessage(this.messageRepo.getById(id)!);
  }

  async updateMessage(
    sessionId: string,
    messageId: string,
    patch: Pick<ChatMessage, 'content' | 'status'> &
      Partial<Pick<ChatMessage, 'error' | 'importance'>>,
  ): Promise<ChatMessage> {
    this.db.transaction(() => {
      const thread = this.threadRepo.getById(sessionId);
      if (!thread || thread.profile !== 'companion') throw new Error('会话不存在');
      const message = this.messageRepo.getById(messageId);
      if (!message || message.thread_id !== sessionId) throw new Error('消息不存在');
      const now = new Date().toISOString();
      this.messageRepo.update(messageId, {
        content: patch.content,
        status: patch.status,
        updated_at: now,
        error_json: patch.error ? JSON.stringify(patch.error) : null,
        ...(patch.importance === 1 || patch.importance === 2 || patch.importance === 3
          ? { importance: patch.importance }
          : {}),
      });
      this.threadRepo.touch(sessionId, now);
    })();
    return this.mapMessage(this.messageRepo.getById(messageId)!);
  }

  getProviderConfig(): ProviderPublicConfig {
    const row = this.providerRepo.get();
    const hasEncrypted = Boolean(row?.encrypted_api_key);
    return {
      baseUrl: row?.base_url ?? DEFAULT_BASE_URL,
      model: row?.model ?? DEFAULT_MODEL,
      ...(row?.planner_model ? { plannerModel: row.planner_model } : {}),
      hasApiKey: Boolean(this.memoryApiKey) || hasEncrypted,
      apiKeyStorage: this.memoryApiKey ? 'memory' : hasEncrypted ? 'encrypted' : 'none',
    };
  }

  getRuntimeProviderConfig(): ProviderRuntimeConfig | null {
    const row = this.providerRepo.get();
    let apiKey = this.memoryApiKey;
    if (!apiKey && row?.encrypted_api_key) {
      if (!this.cipher.isEncryptionAvailable()) return null;
      try {
        apiKey = this.cipher.decryptString(Buffer.from(row.encrypted_api_key, 'base64'));
      } catch {
        return null;
      }
    }
    if (!apiKey) return null;
    return {
      baseUrl: row?.base_url ?? DEFAULT_BASE_URL,
      model: row?.model ?? DEFAULT_MODEL,
      ...(row?.planner_model ? { plannerModel: row.planner_model } : {}),
      apiKey,
    };
  }

  async updateProviderConfig(input: ProviderConfigInput): Promise<ProviderPublicConfig> {
    const baseUrl = input.baseUrl.trim().replace(/\/+$/, '');
    const model = input.model.trim();
    const plannerModel = input.plannerModel?.trim() || undefined;
    const key = input.apiKey?.trim();
    const existing = this.providerRepo.get();
    let encrypted = existing?.encrypted_api_key ?? null;

    if (key !== undefined) {
      this.memoryApiKey = '';
      encrypted = null;
      if (key) {
        if (this.cipher.isEncryptionAvailable()) {
          encrypted = this.cipher.encryptString(key).toString('base64');
        } else {
          // 不可加密时只保存在进程内存，绝不把明文写入 SQLite。
          this.memoryApiKey = key;
        }
      }
    }

    this.providerRepo.upsert({
      base_url: baseUrl,
      model,
      planner_model: plannerModel ?? null,
      encrypted_api_key: encrypted,
    });
    return this.getProviderConfig();
  }

  private mapMessage(row: ReturnType<MessageRepo['getById']> & object): ChatMessage {
    const message: ChatMessage = {
      id: row.id,
      sessionId: row.thread_id,
      role: row.role === 'user' ? 'user' : 'assistant',
      content: row.content ?? '',
      status: asChatStatus(row.status),
      createdAt: row.created_at,
      updatedAt: row.updated_at ?? row.created_at,
    };
    if (row.importance === 1 || row.importance === 2 || row.importance === 3) {
      message.importance = row.importance;
    }
    const error = parseChatError(row.error_json);
    if (error) message.error = error;
    return message;
  }
}

function mapMemoryRow(row: MemoryRow): ContractMemoryItem {
  const importance = normalizeImportance(row.importance as MemoryImportance);
  const item: ContractMemoryItem = {
    id: row.id,
    type: row.type,
    content: row.content,
    importance,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
  if (row.key) item.key = row.key;
  if (row.pinned) item.pinned = true;
  if (row.last_accessed_at) item.lastAccessedAt = row.last_accessed_at;
  if (row.source_session_id) item.sourceSessionId = row.source_session_id;
  const sourceMessageIds = parseStringArray(row.source_message_ids_json);
  if (sourceMessageIds?.length) item.sourceMessageIds = sourceMessageIds;
  if (row.expires_at) item.expiresAt = row.expires_at;
  return item;
}

export class SqliteMemoryBackend implements MemoryStoreBackend {
  private readonly repo: MemoryRepo;
  private readonly summaryRepo: MemorySummaryRepo;
  private readonly vectorStore: SqliteVectorStore;
  private readonly ftsIndex: SqliteFtsIndex;

  constructor(private readonly db: Database.Database) {
    this.repo = new MemoryRepo(db);
    this.summaryRepo = new MemorySummaryRepo(db);
    this.vectorStore = new SqliteVectorStore(db, 'memory', 512);
    this.ftsIndex = new SqliteFtsIndex(db, 'memory');
  }

  async initialize(): Promise<void> {
    await this.vectorStore.initialize();
  }

  getVector(memoryId: string): number[] | undefined {
    return this.vectorStore.get(memoryId);
  }

  searchVector(queryVector: number[], topK = 20): Array<{ id: string; score: number }> {
    return this.vectorStore.searchVector(queryVector, topK);
  }

  searchSparse(query: string, topK = 20): Array<{ id: string; score: number }> {
    return this.ftsIndex.search(query, topK);
  }

  async rebuildVectorIndex(): Promise<void> {
    const entries = this.getActiveItems().map((item) => ({
      id: item.id,
      text: memoryEmbeddingText(item),
    }));
    const vectors = entries.length > 0
      ? await embedTexts(entries.map((entry) => entry.text))
      : [];
    this.db.transaction(() => {
      this.vectorStore.clearSync();
      this.ftsIndex.clear();
      entries.forEach((entry, index) => {
        const vector = vectors[index];
        if (vector) this.vectorStore.upsertSync(entry.id, vector);
        this.ftsIndex.upsert(entry.id, entry.text);
      });
    })();
  }

  listItems(): ContractMemoryItem[] {
    return this.repo.list().map(mapMemoryRow).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  getItem(id: string): ContractMemoryItem | null {
    const row = this.repo.getById(id);
    return row ? mapMemoryRow(row) : null;
  }

  getActiveItems(now = new Date()): ContractMemoryItem[] {
    const iso = now.toISOString();
    return this.repo.list({ active_at: iso })
      .filter((row) => row.type !== 'preference')
      .map(mapMemoryRow);
  }

  async writeItem(input: MemoryWriteInput): Promise<ContractMemoryItem> {
    if (input.type === 'preference') {
      throw new Error('已不支持 preference；请将模型个性化要求写入人设文件');
    }
    assertSafeMemoryContent(input.content);
    const key = normalizeKey(input.key, input.type);
    const importance = normalizeImportance(input.importance);
    const content = input.content.trim();
    const now = new Date().toISOString();

    if (key && input.type === 'profile') {
      const existing = this.repo.findByTypeAndKey(input.type, key);
      if (existing) {
        const sourceMessageIds = input.sourceMessageIds ?? parseStringArray(existing.source_message_ids_json);
        const text = `${key} ${content}`.trim();
        const vector = await this.embedOne(text);
        this.db.transaction(() => {
          this.repo.update(existing.id, {
            content,
            importance,
            source_session_id: input.sourceSessionId ?? existing.source_session_id,
            source_message_ids_json: sourceMessageIds?.length ? JSON.stringify(sourceMessageIds) : null,
            expires_at: input.expiresAt ?? null,
            updated_at: now,
          });
          this.vectorStore.upsertSync(existing.id, vector);
          this.ftsIndex.upsert(existing.id, text);
        })();
        return this.getItem(existing.id)!;
      }
    }

    if (this.repo.count() >= MAX_ITEMS) {
      throw new Error('长期记忆条目已达上限，请先清理部分记忆');
    }

    const id = randomUUID();
    const item: ContractMemoryItem = {
      id,
      type: input.type,
      content,
      importance,
      createdAt: now,
      updatedAt: now,
    };
    if (key) item.key = key;
    if (input.pinned) item.pinned = true;
    if (input.sourceSessionId) item.sourceSessionId = input.sourceSessionId;
    if (input.sourceMessageIds?.length) item.sourceMessageIds = [...input.sourceMessageIds];
    if (input.expiresAt) item.expiresAt = input.expiresAt;

    const text = memoryEmbeddingText(item);
    const vector = await this.embedOne(text);
    this.db.transaction(() => {
      this.repo.create({
        id,
        type: input.type,
        key: key ?? null,
        content,
        importance,
        pinned: Boolean(input.pinned),
        expires_at: input.expiresAt ?? null,
        source_session_id: input.sourceSessionId ?? null,
        source_message_ids_json: input.sourceMessageIds?.length
          ? JSON.stringify(input.sourceMessageIds)
          : null,
        created_at: now,
        updated_at: now,
      });
      this.vectorStore.upsertSync(id, vector);
      this.ftsIndex.upsert(id, text);
    })();
    return this.getItem(id)!;
  }

  async updateItem(id: string, patch: MemoryUpdateInput): Promise<ContractMemoryItem> {
    const current = this.repo.getById(id);
    if (!current) throw new Error('记忆条目不存在');
    const updated = mapMemoryRow(current);
    if (patch.content !== undefined) {
      assertSafeMemoryContent(patch.content);
      updated.content = patch.content.trim();
    }
    if (patch.key !== undefined) {
      updated.key = normalizeKey(patch.key, updated.type);
    }
    if (patch.importance !== undefined) {
      updated.importance = normalizeImportance(patch.importance);
    }
    if (patch.pinned === true) updated.pinned = true;
    else if (patch.pinned === false) delete updated.pinned;
    if (patch.expiresAt === null) delete updated.expiresAt;
    else if (typeof patch.expiresAt === 'string') updated.expiresAt = patch.expiresAt;
    updated.updatedAt = new Date().toISOString();

    const text = memoryEmbeddingText(updated);
    const vector = await this.embedOne(text);
    this.db.transaction(() => {
      this.repo.update(id, {
        content: updated.content,
        key: updated.key ?? null,
        importance: updated.importance,
        pinned: Boolean(updated.pinned),
        expires_at: updated.expiresAt ?? null,
        updated_at: updated.updatedAt,
      });
      this.vectorStore.upsertSync(id, vector);
      this.ftsIndex.upsert(id, text);
    })();
    return this.getItem(id)!;
  }

  async deleteItem(id: string): Promise<boolean> {
    return this.db.transaction(() => {
      const exists = Boolean(this.repo.getById(id));
      if (!exists) return false;
      this.repo.delete(id);
      this.vectorStore.deleteSync(id);
      this.ftsIndex.delete(id);
      return true;
    })();
  }

  async clearItems(): Promise<number> {
    return this.db.transaction(() => {
      const count = this.repo.count();
      this.db.prepare('DELETE FROM memory_items').run();
      this.vectorStore.clearSync();
      this.ftsIndex.clear();
      return count;
    })();
  }

  getSummary(sessionId: string): SessionMemorySummary | null {
    const row = this.summaryRepo.get(sessionId);
    return row
      ? {
          sessionId: row.session_id,
          summary: row.summary,
          coveredUntilMessageId: row.covered_until_message_id,
          updatedAt: row.updated_at,
        }
      : null;
  }

  async upsertSummary(summary: SessionMemorySummary): Promise<SessionMemorySummary> {
    this.summaryRepo.upsert({
      session_id: summary.sessionId,
      summary: summary.summary,
      covered_until_message_id: summary.coveredUntilMessageId,
      updated_at: summary.updatedAt,
    });
    return clone(summary);
  }

  async touchAccessed(ids: string[], at = new Date().toISOString()): Promise<void> {
    if (ids.length === 0) return;
    this.repo.touchAccessed(ids, at);
  }

  async deleteSessionSummary(sessionId: string): Promise<boolean> {
    return this.summaryRepo.delete(sessionId);
  }

  async deleteSessionSummaries(sessionIds: string[]): Promise<number> {
    return this.summaryRepo.deleteMany(sessionIds);
  }

  private async embedOne(text: string): Promise<number[]> {
    const [vector] = await embedTexts([text]);
    if (!vector) throw new Error('记忆向量生成失败');
    return vector;
  }
}

export class SqliteDailyMeetBackend implements DailyMeetStoreBackend {
  private readonly repo: DailyMeetRepo;

  constructor(db: Database.Database) {
    this.repo = new DailyMeetRepo(db);
  }

  async initialize(): Promise<void> {}

  getLastMeetDate(packageId: string): string | null {
    return this.repo.get(packageId)?.last_meet_date ?? null;
  }

  async setMeetToday(packageId: string, date: string): Promise<void> {
    this.repo.set(packageId, date);
  }
}

function mapReminderRow(row: ReminderRow): Reminder {
  const reminder: Reminder = {
    id: row.id,
    content: row.content,
    fireAt: row.fire_at,
    status: row.status,
    createdAt: row.created_at,
  };
  if (row.source_session_id) reminder.sourceSessionId = row.source_session_id;
  if (row.fired_at) reminder.firedAt = row.fired_at;
  return reminder;
}

export class SqliteReminderBackend implements ReminderStoreBackend {
  private readonly repo: ReminderRepo;

  constructor(db: Database.Database) {
    this.repo = new ReminderRepo(db);
  }

  async initialize(): Promise<void> {}

  list(): Reminder[] {
    return this.repo.list().map(mapReminderRow);
  }

  listPending(): Reminder[] {
    return this.repo.listPending().map(mapReminderRow);
  }

  listDue(now = new Date()): Reminder[] {
    return this.repo.listDue(now.toISOString()).map(mapReminderRow);
  }

  get(id: string): Reminder | null {
    const row = this.repo.getById(id);
    return row ? mapReminderRow(row) : null;
  }

  async create(input: ReminderCreateInput, resolvedFireAt: string): Promise<Reminder> {
    if (this.repo.count() >= MAX_REMINDERS) {
      throw new Error('提醒条目已达上限，请先清理');
    }
    const content = input.content.trim();
    const row = this.repo.create({
      id: randomUUID(),
      content,
      fire_at: resolvedFireAt,
      status: 'pending',
      source_session_id: input.sourceSessionId ?? null,
    });
    return mapReminderRow(row);
  }

  async cancel(id: string): Promise<boolean> {
    return this.repo.cancel(id);
  }

  async markFired(ids: string[], firedAt = new Date().toISOString()): Promise<number> {
    return this.repo.markFired(ids, firedAt);
  }
}

function mapKnowledgeDocument(row: {
  id: string;
  title: string;
  source_name: string | null;
  relative_path: string | null;
  created_at: string;
  updated_at: string | null;
}): KnowledgeDocument {
  return {
    id: row.id,
    title: row.title,
    sourceName: row.source_name ?? row.title,
    relativePath: row.relative_path ?? '',
    createdAt: row.created_at,
    updatedAt: row.updated_at ?? row.created_at,
  };
}

function mapKnowledgeChunk(row: KnowledgeChunkRow): KnowledgeChunk {
  const kind = row.kind === 'child' ? 'child' : 'parent';
  const chunk: KnowledgeChunk = {
    chunkId: row.id,
    documentId: row.document_id,
    title: row.title ?? '',
    content: row.content,
    headingPath: parseHeadingPath(row.heading_path_json, row.heading),
    startOffset: row.start_offset ?? 0,
    endOffset: row.end_offset ?? row.content.length,
    parentChunkId: row.parent_id ?? row.id,
    kind,
  };
  if (kind === 'child') chunk.childChunkId = row.id;
  if (row.parent_start_offset !== null) chunk.parentStartOffset = row.parent_start_offset;
  if (row.parent_end_offset !== null) chunk.parentEndOffset = row.parent_end_offset;
  return chunk;
}

function toKnowledgeChunkInput(
  documentId: string,
  chunk: KnowledgeChunk,
  ord: number,
) {
  return {
    id: chunk.chunkId,
    document_id: documentId,
    parent_id: chunk.parentChunkId,
    heading: chunk.headingPath.join(' / '),
    content: chunk.content,
    ord,
    title: chunk.title,
    heading_path_json: JSON.stringify(chunk.headingPath),
    start_offset: chunk.startOffset,
    end_offset: chunk.endOffset,
    parent_start_offset: chunk.parentStartOffset ?? null,
    parent_end_offset: chunk.parentEndOffset ?? null,
    kind: chunk.kind,
  };
}

function knowledgeEmbeddingText(chunk: KnowledgeChunk): string {
  return `${chunk.title}\n${chunk.headingPath.join(' / ')}\n${chunk.content}`;
}

export class SqliteKnowledgeBackend implements KnowledgeStoreBackend {
  private readonly docsDir: string;
  private readonly repo: KnowledgeRepo;
  private readonly vectorStore: SqliteVectorStore;
  private readonly ftsIndex: SqliteFtsIndex;
  private readonly enableRerank: boolean;
  private readonly vectorScoreThreshold: number;
  private readonly rerankTopK: number;
  private readonly rerankCandidateTopK: number;
  private readonly rerankFn: RerankFn;
  private readonly rebuildQueue: Promise<void> = Promise.resolve();

  constructor(
    private readonly db: Database.Database,
    storageDirectory: string,
    options: KnowledgeStoreOptions = {},
  ) {
    this.docsDir = path.join(storageDirectory, 'documents');
    this.repo = new KnowledgeRepo(db);
    this.vectorStore = new SqliteVectorStore(db, 'kb', 512);
    this.ftsIndex = new SqliteFtsIndex(db, 'kb');
    this.enableRerank = options.enableRerank ?? false;
    this.vectorScoreThreshold = options.vectorScoreThreshold ?? 0.55;
    this.rerankTopK = options.rerankTopK ?? 20;
    this.rerankCandidateTopK = options.rerankCandidateTopK ?? 10;
    this.rerankFn = options.rerank
      ?? ((query, candidates) => rerankService.rerank(query, candidates, this.rerankTopK));
  }

  async initialize(): Promise<void> {
    await mkdir(this.docsDir, { recursive: true });
  }

  listDocuments(): KnowledgeDocument[] {
    return this.repo.listDocuments().map(mapKnowledgeDocument);
  }

  listChunks(): KnowledgeChunk[] {
    return this.listParentChunks();
  }

  listParentChunks(): KnowledgeChunk[] {
    return this.repo.listChunks({ kind: 'parent' }).map(mapKnowledgeChunk);
  }

  listChildChunks(): KnowledgeChunk[] {
    return this.repo.listChunks({ kind: 'child' }).map(mapKnowledgeChunk);
  }

  isRebuildRequired(): boolean {
    return false;
  }

  async importFile(sourcePath: string): Promise<KnowledgeDocument> {
    await mkdir(this.docsDir, { recursive: true });
    const ext = path.extname(sourcePath).toLowerCase();
    if (ext !== '.md' && ext !== '.txt') throw new Error('仅支持导入 .md / .txt 文件');
    const sourceName = path.basename(sourcePath);
    const title = sourceName.replace(/\.(md|txt)$/i, '');
    const text = await readFile(sourcePath, 'utf8');
    if (!text.trim()) throw new Error('文档内容为空');

    const id = randomUUID();
    const relativePath = `${id}${ext}`;
    const targetPath = path.join(this.docsDir, relativePath);
    const now = new Date().toISOString();
    const document: KnowledgeDocument = {
      id,
      title,
      sourceName,
      relativePath,
      createdAt: now,
      updatedAt: now,
    };
    await copyFile(sourcePath, targetPath);
    try {
      await this.prepareAndIndexDocument(document, text);
      return document;
    } catch (error) {
      await rm(targetPath, { force: true });
      throw error;
    }
  }

  async importText(
    title: string,
    text: string,
    sourceName = `${title}.md`,
  ): Promise<KnowledgeDocument> {
    await mkdir(this.docsDir, { recursive: true });
    if (!text.trim()) throw new Error('文档内容为空');
    const id = randomUUID();
    const relativePath = `${id}.md`;
    const now = new Date().toISOString();
    const document: KnowledgeDocument = {
      id,
      title,
      sourceName,
      relativePath,
      createdAt: now,
      updatedAt: now,
    };
    const targetPath = path.join(this.docsDir, relativePath);
    await writeFile(targetPath, text, 'utf8');
    try {
      await this.prepareAndIndexDocument(document, text);
      return document;
    } catch (error) {
      await rm(targetPath, { force: true });
      throw error;
    }
  }

  async deleteDocument(documentId: string): Promise<boolean> {
    const document = this.repo.getDocument(documentId);
    if (!document) return false;
    const childIds = this.repo
      .listChunks({ kind: 'child', document_id: documentId })
      .map((chunk) => chunk.id);
    this.db.transaction(() => {
      this.vectorStore.deleteManySync(childIds);
      this.ftsIndex.deleteMany(childIds);
      this.repo.deleteDocument(documentId);
    })();
    if (document.relative_path) {
      await rm(path.join(this.docsDir, document.relative_path), { force: true });
    }
    return true;
  }

  async search(query: string, topK = 4): Promise<KnowledgeHit[]> {
    if (!query.trim()) return [];
    const children = this.listChildChunks();
    if (children.length === 0) return [];
    const documents = new Map(this.listDocuments().map((document) => [document.id, document]));
    const parents = new Map(this.listParentChunks().map((chunk) => [chunk.parentChunkId, chunk]));
    const childrenById = new Map(children.map((child) => [child.chunkId, child]));
    const candidateTopK = Math.max(topK * 4, this.rerankCandidateTopK, 16);
    const corpus = children.map((child) => ({
      id: child.chunkId,
      text: knowledgeEmbeddingText(child),
      metadata: {
        documentId: child.documentId,
        parentChunkId: child.parentChunkId,
        headingPath: child.headingPath,
      },
    }));

    const candidateHits = await hybridSearch(query, corpus, {
      topK: candidateTopK,
      embedQuery,
      getVector: (id) => this.vectorStore.get(id),
      searchVector: (queryVector, k) => this.vectorStore.searchVector(queryVector, k),
      searchSparse: (queryText, k) => this.ftsIndex.search(queryText, k),
      ...(this.enableRerank
        ? {
            rerankTopK: candidateTopK,
            reranker: (q: string, candidates: RerankItem[]) => this.rerankFn(q, candidates),
          }
        : {}),
      metadataBoost: (item) => {
        const headingPath = (item.metadata?.headingPath as string[] | undefined) ?? [];
        const joined = headingPath.join(' ').toLowerCase();
        const terms = extractSearchTerms(query);
        return Math.min(
          terms.reduce((boost, term) => boost + (joined.includes(term) ? 0.2 : 0), 0),
          1,
        );
      },
    });

    const byParent = new Map<string, (typeof candidateHits)[number]>();
    for (const hit of candidateHits) {
      if (!(hit.sparseScore > 0 || hit.vectorScore >= this.vectorScoreThreshold)) continue;
      const child = childrenById.get(hit.id);
      if (!child) continue;
      const previous = byParent.get(child.parentChunkId);
      if (!previous || hit.score > previous.score || (hit.score === previous.score && hit.id < previous.id)) {
        byParent.set(child.parentChunkId, hit);
      }
    }

    return [...byParent.values()]
      .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id))
      .slice(0, topK)
      .flatMap((hit) => {
        const child = childrenById.get(hit.id);
        if (!child) return [];
        const parent = parents.get(child.parentChunkId);
        if (!parent) throw new Error(`子块缺少父块：${child.chunkId}`);
        return [{
          documentId: parent.documentId,
          chunkId: parent.parentChunkId,
          parentChunkId: parent.parentChunkId,
          childChunkId: child.childChunkId ?? child.chunkId,
          title: parent.title,
          sourceName: documents.get(parent.documentId)?.sourceName ?? parent.title,
          content: parent.content,
          headingPath: parent.headingPath,
          startOffset: parent.startOffset,
          endOffset: parent.endOffset,
          childStartOffset: child.startOffset,
          childEndOffset: child.endOffset,
          score: hit.score,
          recallSource: hit.recallSource,
        }];
      });
  }

  async rebuildIndex(onProgress?: (done: number, total: number) => void): Promise<void> {
    const operation = this.rebuildQueue.then(async () => {
      const documents = this.repo.listDocuments();
      const allChunks: KnowledgeChunk[] = [];
      const indexedChildren: Array<{ chunk: KnowledgeChunk; vector?: number[] }> = [];
      const ordinals = new Map<string, number>();

      for (let index = 0; index < documents.length; index += KNOWLEDGE_REBUILD_BATCH_SIZE) {
        const batch = documents.slice(index, index + KNOWLEDGE_REBUILD_BATCH_SIZE);
        for (const row of batch) {
          const document = mapKnowledgeDocument(row);
          const text = await readFile(path.join(this.docsDir, document.relativePath), 'utf8');
          const chunks = this.createChunks(document, text);
          let ord = 0;
          for (const chunk of chunks) {
            ordinals.set(chunk.chunkId, ord++);
            allChunks.push(chunk);
          }
        }
        const batchChildren = allChunks.filter((chunk) =>
          batch.some((row) => row.id === chunk.documentId) && chunk.kind === 'child',
        );
        const vectors = batchChildren.length > 0
          ? await embedTexts(batchChildren.map(knowledgeEmbeddingText))
          : [];
        batchChildren.forEach((chunk, childIndex) => {
          indexedChildren.push({ chunk, vector: vectors[childIndex] });
        });
        onProgress?.(Math.min(index + batch.length, documents.length), documents.length);
      }

      assertKnowledgeIndexIntegrity({ chunks: allChunks });
      this.db.transaction(() => {
        this.db.prepare('DELETE FROM kb_chunks').run();
        this.vectorStore.clearSync();
        this.ftsIndex.clear();
        for (const chunk of allChunks) {
          this.repo.createChunk(
            toKnowledgeChunkInput(chunk.documentId, chunk, ordinals.get(chunk.chunkId) ?? 0),
          );
        }
        for (const entry of indexedChildren) {
          if (entry.vector) this.vectorStore.upsertSync(entry.chunk.chunkId, entry.vector);
          this.ftsIndex.upsert(entry.chunk.chunkId, knowledgeEmbeddingText(entry.chunk));
        }
      })();
    });
    this.rebuildQueue.catch(() => undefined);
    await operation;
  }

  private async prepareAndIndexDocument(document: KnowledgeDocument, text: string): Promise<void> {
    const chunks = this.createChunks(document, text);
    const children = chunks.filter((chunk) => chunk.kind === 'child');
    let vectors: number[][] = [];
    if (children.length > 0) {
      try {
        vectors = await embedTexts(children.map(knowledgeEmbeddingText));
      } catch (error) {
        if (error instanceof EmbeddingModelError) throw error;
        throw error;
      }
    }

    this.db.transaction(() => {
      this.repo.createDocument({
        id: document.id,
        title: document.title,
        source_name: document.sourceName,
        relative_path: document.relativePath,
        created_at: document.createdAt,
        updated_at: document.updatedAt,
      });
      this.repo.replaceDocumentChunks(
        document.id,
        chunks.map((chunk, ord) => toKnowledgeChunkInput(document.id, chunk, ord)),
      );
      children.forEach((child, index) => {
        const vector = vectors[index];
        if (vector) this.vectorStore.upsertSync(child.chunkId, vector);
        this.ftsIndex.upsert(child.chunkId, knowledgeEmbeddingText(child));
      });
    })();
  }

  private createChunks(document: KnowledgeDocument, text: string): KnowledgeChunk[] {
    const { parents, children } = chunkMarkdownParentChild(document.id, text);
    const result: KnowledgeChunk[] = [
      ...parents.map((chunk) => ({
        chunkId: chunk.parentChunkId,
        parentChunkId: chunk.parentChunkId,
        documentId: document.id,
        title: document.title,
        content: chunk.content,
        headingPath: chunk.headingPath,
        startOffset: chunk.startOffset,
        endOffset: chunk.endOffset,
        kind: 'parent' as const,
      })),
      ...children.map((chunk) => ({
        chunkId: chunk.childChunkId,
        childChunkId: chunk.childChunkId,
        parentChunkId: chunk.parentChunkId,
        documentId: document.id,
        title: document.title,
        content: chunk.content,
        headingPath: chunk.headingPath,
        startOffset: chunk.startOffset,
        endOffset: chunk.endOffset,
        parentStartOffset: chunk.parentStartOffset,
        parentEndOffset: chunk.parentEndOffset,
        kind: 'child' as const,
      })),
    ];
    assertKnowledgeIndexIntegrity({ chunks: result });
    return result;
  }
}
