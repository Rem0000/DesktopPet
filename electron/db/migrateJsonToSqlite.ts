/**
 * JSON → SQLite 一次性迁移。
 *
 * 迁移范围仅限运行时业务数据：
 * - chat/chat-data.json → threads / messages / provider_config
 * - memory/memory-data.json + vectors.json → memory_items / memory_summaries / 索引
 * - knowledge/index.json + vectors.json → kb_documents / kb_chunks / 索引
 * - memory/daily-meet.json → daily_meets
 * - reminders/reminder-data.json → reminders
 *
 * 不迁移：data/novels/、tool-config.json、guard/context/trace 等配置文件。
 * knowledge/documents/ 源文档保持原位，只迁移索引元数据。
 * 所有数据库写入位于单个事务内；成功后原 JSON 改名为 `*.migrated.bak`。
 * 若旧聊天 JSON 意外含明文 API Key，备份时会移除该字段。
 */

import fs from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { resolveDataRoot } from '../projectPaths';
import { DEFAULT_LIVE2D_PACKAGE_ID } from '../live2dLibrary';
import { getDatabase } from './database';
import { SqliteFtsIndex } from './SqliteFtsIndex';
import { SqliteVectorStore } from './SqliteVectorStore';

type JsonObject = Record<string, unknown>;

type LoadedJson = {
  path: string;
  data: unknown;
};

export type MigrateJsonToSqliteOptions = {
  dataRoot?: string;
  db?: Database.Database;
};

export type MigrateJsonToSqliteResult = {
  dataRoot: string;
  migratedFiles: string[];
  skippedFiles: string[];
};

function isObject(value: unknown): value is JsonObject {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function asObject(value: unknown, label: string): JsonObject {
  if (!isObject(value)) throw new Error(`${label} 格式无效`);
  return value;
}

function asArray(value: unknown, label: string): unknown[] {
  if (!Array.isArray(value)) throw new Error(`${label} 格式无效`);
  return value;
}

function asString(value: unknown, label: string): string {
  if (typeof value !== 'string') throw new Error(`${label} 格式无效`);
  return value;
}

function optionalString(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function loadJsonIfExists(filePath: string): LoadedJson | null {
  if (!fs.existsSync(filePath)) return null;
  const raw = fs.readFileSync(filePath, 'utf8');
  return { path: filePath, data: JSON.parse(raw) as unknown };
}

function readVectors(loaded: LoadedJson | null, maxDimension = 512): Map<string, number[]> {
  const result = new Map<string, number[]>();
  if (!loaded) return result;
  const root = asObject(loaded.data, path.basename(loaded.path));
  const records = asArray(root.records, `${path.basename(loaded.path)}.records`);
  for (const rawRecord of records) {
    const record = asObject(rawRecord, 'vector record');
    if (typeof record.id !== 'string' || !Array.isArray(record.vector)) continue;
    if (record.vector.length !== maxDimension) continue;
    if (!record.vector.every((value) => typeof value === 'number' && Number.isFinite(value))) continue;
    result.set(record.id, record.vector as number[]);
  }
  return result;
}

function sanitizeChatBackup(data: unknown): unknown | undefined {
  if (!isObject(data)) return undefined;
  const provider = data.provider;
  if (!isObject(provider)) return undefined;
  if (!('apiKey' in provider) && !('api_key' in provider)) return undefined;

  const sanitized = structuredClone(data) as JsonObject;
  const sanitizedProvider = sanitized.provider as JsonObject;
  delete sanitizedProvider.apiKey;
  delete sanitizedProvider.api_key;
  return sanitized;
}

function backupAndRemoveJson(filePath: string, sanitizedData?: unknown): void {
  const backupPath = `${filePath}.migrated.bak`;
  if (sanitizedData === undefined) {
    fs.copyFileSync(filePath, backupPath);
  } else {
    fs.writeFileSync(backupPath, `${JSON.stringify(sanitizedData, null, 2)}\n`, 'utf8');
  }
  fs.unlinkSync(filePath);
}


export function migrateJsonToSqlite(
  options: MigrateJsonToSqliteOptions = {},
): MigrateJsonToSqliteResult {
  const dataRoot = options.dataRoot ?? resolveDataRoot();
  const db = options.db ?? getDatabase();
  const now = new Date().toISOString();

  const chatFile = loadJsonIfExists(path.join(dataRoot, 'chat', 'chat-data.json'));
  const memoryFile = loadJsonIfExists(path.join(dataRoot, 'memory', 'memory-data.json'));
  const memoryVectorsFile = loadJsonIfExists(path.join(dataRoot, 'memory', 'vectors.json'));
  const knowledgeIndexFile = loadJsonIfExists(path.join(dataRoot, 'knowledge', 'index.json'));
  const knowledgeVectorsFile = loadJsonIfExists(path.join(dataRoot, 'knowledge', 'vectors.json'));
  const dailyMeetFile = loadJsonIfExists(path.join(dataRoot, 'memory', 'daily-meet.json'));
  const reminderFile = loadJsonIfExists(path.join(dataRoot, 'reminders', 'reminder-data.json'));

  const filesToBackup: string[] = [];
  if (chatFile) filesToBackup.push(chatFile.path);
  if (memoryFile) {
    filesToBackup.push(memoryFile.path);
    if (memoryVectorsFile) filesToBackup.push(memoryVectorsFile.path);
  }
  if (knowledgeIndexFile) {
    filesToBackup.push(knowledgeIndexFile.path);
    if (knowledgeVectorsFile) filesToBackup.push(knowledgeVectorsFile.path);
  }
  if (dailyMeetFile) filesToBackup.push(dailyMeetFile.path);
  if (reminderFile) filesToBackup.push(reminderFile.path);

  const skippedFiles = [memoryVectorsFile, knowledgeVectorsFile]
    .filter((loaded): loaded is LoadedJson => Boolean(loaded))
    .filter((loaded) => !filesToBackup.includes(loaded.path))
    .map((loaded) => loaded.path);

  if (filesToBackup.length === 0) {
    return { dataRoot, migratedFiles: [], skippedFiles };
  }

  const memoryVectorStore = new SqliteVectorStore(db, 'memory', 512);
  const memoryFtsIndex = new SqliteFtsIndex(db, 'memory');
  const knowledgeVectorStore = new SqliteVectorStore(db, 'kb', 512);
  const knowledgeFtsIndex = new SqliteFtsIndex(db, 'kb');

  const runMigration = db.transaction(() => {
    // 1) Chat sessions, messages and provider config
    if (chatFile) {
      const chat = asObject(chatFile.data, 'chat-data.json');
      const sessions = asArray(chat.sessions, 'chat-data.json.sessions');
      const insertThread = db.prepare(`
        INSERT OR IGNORE INTO threads (
          id, workspace_id, profile, package_id, parent_thread_id, title,
          permission_mode, model, created_at, updated_at, archived
        ) VALUES (?, NULL, 'companion', ?, NULL, ?, NULL, NULL, ?, ?, 0)
      `);
      const insertMessage = db.prepare(`
        INSERT OR IGNORE INTO messages (
          id, thread_id, run_id, role, content, tool_calls_json, tool_call_id,
          status, importance, created_at, updated_at, error_json
        ) VALUES (?, ?, NULL, ?, ?, NULL, NULL, ?, ?, ?, ?, ?)
      `);

      for (const rawSession of sessions) {
        const session = asObject(rawSession, 'chat session');
        const id = asString(session.id, 'chat session.id');
        const packageId = optionalString(session.packageId)?.trim() || DEFAULT_LIVE2D_PACKAGE_ID;
        const createdAt = optionalString(session.createdAt) ?? now;
        const updatedAt = optionalString(session.updatedAt) ?? createdAt;
        const title = optionalString(session.title) ?? '新对话';
        insertThread.run(id, packageId, title, createdAt, updatedAt);

        const messages = Array.isArray(session.messages) ? session.messages : [];
        for (const rawMessage of messages) {
          const message = asObject(rawMessage, 'chat message');
          const messageId = asString(message.id, 'chat message.id');
          const role = message.role === 'user' ? 'user' : 'assistant';
          const content = typeof message.content === 'string' ? message.content : '';
          const status = optionalString(message.status) ?? 'complete';
          const importance = message.importance === 1 || message.importance === 2 || message.importance === 3
            ? message.importance
            : 2;
          const messageCreatedAt = optionalString(message.createdAt) ?? now;
          const messageUpdatedAt = optionalString(message.updatedAt) ?? messageCreatedAt;
          const errorJson = isObject(message.error) ? JSON.stringify(message.error) : null;
          insertMessage.run(
            messageId,
            id,
            role,
            content,
            status,
            importance,
            messageCreatedAt,
            messageUpdatedAt,
            errorJson,
          );
        }
      }

      const provider = asObject(chat.provider, 'chat-data.json.provider');
      const baseUrl = asString(provider.baseUrl, 'chat-data.json.provider.baseUrl');
      const model = asString(provider.model, 'chat-data.json.provider.model');
      const plannerModel = optionalString(provider.plannerModel);
      // 只接受既有加密字段；即便旧文件意外出现 apiKey 明文也绝不导入。
      const encryptedApiKey = optionalString(provider.encryptedApiKey);
      db.prepare(`
        INSERT OR IGNORE INTO provider_config (
          id, base_url, model, planner_model, encrypted_api_key, updated_at
        ) VALUES (1, ?, ?, ?, ?, ?)
      `).run(baseUrl, model, plannerModel, encryptedApiKey, now);
    }

    // 2) Memory items, summaries, vectors and FTS
    if (memoryFile) {
      const memory = asObject(memoryFile.data, 'memory-data.json');
      const items = asArray(memory.items, 'memory-data.json.items');
      const summaries = Array.isArray(memory.summaries) ? memory.summaries : [];
      const insertItem = db.prepare(`
        INSERT OR IGNORE INTO memory_items (
          id, type, key, content, importance, scope, workspace_id,
          source_thread_id, pinned, expires_at, source_session_id,
          source_message_ids_json, last_accessed_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, NULL, NULL, NULL, ?, ?, ?, ?, ?, ?, ?)
      `);
      const insertSummary = db.prepare(`
        INSERT OR IGNORE INTO memory_summaries (
          session_id, summary, covered_until_message_id, updated_at
        ) VALUES (?, ?, ?, ?)
      `);
      const insertedMemoryIds: string[] = [];

      for (const rawItem of items) {
        const item = asObject(rawItem, 'memory item');
        const id = asString(item.id, 'memory item.id');
        const type = asString(item.type, 'memory item.type');
        const content = asString(item.content, 'memory item.content');
        const importance = typeof item.importance === 'number' && Number.isFinite(item.importance)
          ? Math.trunc(item.importance)
          : 2;
        const key = optionalString(item.key);
        const sourceMessageIds = Array.isArray(item.sourceMessageIds)
          ? item.sourceMessageIds.filter((value): value is string => typeof value === 'string')
          : null;
        insertItem.run(
          id,
          type,
          key,
          content,
          importance,
          item.pinned ? 1 : 0,
          optionalString(item.expiresAt),
          optionalString(item.sourceSessionId),
          sourceMessageIds?.length ? JSON.stringify(sourceMessageIds) : null,
          optionalString(item.lastAccessedAt),
          optionalString(item.createdAt) ?? now,
          optionalString(item.updatedAt) ?? optionalString(item.createdAt) ?? now,
        );
        insertedMemoryIds.push(id);
      }

      for (const rawSummary of summaries) {
        const summary = asObject(rawSummary, 'memory summary');
        insertSummary.run(
          asString(summary.sessionId, 'memory summary.sessionId'),
          asString(summary.summary, 'memory summary.summary'),
          asString(summary.coveredUntilMessageId, 'memory summary.coveredUntilMessageId'),
          optionalString(summary.updatedAt) ?? now,
        );
      }

      const vectors = readVectors(memoryVectorsFile, 512);
      for (const id of insertedMemoryIds) {
        const row = db.prepare(`
          SELECT key, content FROM memory_items WHERE id = ?
        `).get(id) as { key: string | null; content: string } | undefined;
        if (!row) continue;
        const text = `${row.key ?? ''} ${row.content}`.trim();
        const vector = vectors.get(id);
        if (vector) memoryVectorStore.upsertSync(id, vector);
        memoryFtsIndex.upsert(id, text);
      }
    }

    // 3) Knowledge documents, chunks, vectors and FTS
    if (knowledgeIndexFile) {
      const index = asObject(knowledgeIndexFile.data, 'knowledge/index.json');
      const documents = Array.isArray(index.documents) ? index.documents : [];
      const chunks = Array.isArray(index.chunks) ? index.chunks : [];
      const insertDocument = db.prepare(`
        INSERT OR IGNORE INTO kb_documents (
          id, title, path, created_at, source_name, relative_path, updated_at
        ) VALUES (?, ?, NULL, ?, ?, ?, ?)
      `);
      const insertChunk = db.prepare(`
        INSERT OR IGNORE INTO kb_chunks (
          id, document_id, parent_id, heading, content, ord, title,
          heading_path_json, start_offset, end_offset, parent_start_offset,
          parent_end_offset, kind
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const ordinals = new Map<string, number>();
      const childChunks: Array<{
        id: string;
        title: string;
        headingPath: string[];
        content: string;
      }> = [];

      for (const rawDocument of documents) {
        const document = asObject(rawDocument, 'knowledge document');
        const id = asString(document.id, 'knowledge document.id');
        const title = asString(document.title, 'knowledge document.title');
        const createdAt = optionalString(document.createdAt) ?? now;
        const sourceName = optionalString(document.sourceName) ?? title;
        insertDocument.run(
          id,
          title,
          createdAt,
          sourceName,
          optionalString(document.relativePath),
          optionalString(document.updatedAt) ?? createdAt,
        );
      }

      for (const rawChunk of chunks) {
        const chunk = asObject(rawChunk, 'knowledge chunk');
        const kind = chunk.kind === 'child' ? 'child' : 'parent';
        const id = optionalString(chunk.chunkId)
          ?? optionalString(chunk.childChunkId)
          ?? optionalString(chunk.parentChunkId);
        const documentId = optionalString(chunk.documentId);
        if (!id || !documentId) continue;
        const content = typeof chunk.content === 'string' ? chunk.content : '';
        const title = optionalString(chunk.title) ?? '';
        const headingPath = Array.isArray(chunk.headingPath)
          ? chunk.headingPath.filter((part): part is string => typeof part === 'string')
          : [];
        const ord = ordinals.get(documentId) ?? 0;
        ordinals.set(documentId, ord + 1);
        insertChunk.run(
          id,
          documentId,
          optionalString(chunk.parentChunkId) ?? id,
          headingPath.join(' / ') || null,
          content,
          ord,
          title || null,
          JSON.stringify(headingPath),
          typeof chunk.startOffset === 'number' ? chunk.startOffset : 0,
          typeof chunk.endOffset === 'number' ? chunk.endOffset : content.length,
          typeof chunk.parentStartOffset === 'number' ? chunk.parentStartOffset : null,
          typeof chunk.parentEndOffset === 'number' ? chunk.parentEndOffset : null,
          kind,
        );
        if (kind === 'child') {
          childChunks.push({ id, title, headingPath, content });
        }
      }

      const vectors = readVectors(knowledgeVectorsFile, 512);
      for (const child of childChunks) {
        const vector = vectors.get(child.id);
        if (vector) knowledgeVectorStore.upsertSync(child.id, vector);
        const text = `${child.title}\n${child.headingPath.join(' / ')}\n${child.content}`;
        knowledgeFtsIndex.upsert(child.id, text);
      }
    }

    // 4) Daily meet state
    if (dailyMeetFile) {
      const daily = asObject(dailyMeetFile.data, 'daily-meet.json');
      const byPackage = asObject(daily.byPackage, 'daily-meet.json.byPackage');
      const upsert = db.prepare(`
        INSERT OR IGNORE INTO daily_meets (package_id, last_meet_date) VALUES (?, ?)
      `);
      for (const [packageId, rawRecord] of Object.entries(byPackage)) {
        const record = asObject(rawRecord, 'daily meet record');
        const date = optionalString(record.lastMeetDate);
        if (date) upsert.run(packageId, date);
      }
    }

    // 5) Reminders
    if (reminderFile) {
      const reminders = asObject(reminderFile.data, 'reminder-data.json');
      const items = asArray(reminders.reminders, 'reminder-data.json.reminders');
      const insertReminder = db.prepare(`
        INSERT OR IGNORE INTO reminders (
          id, content, fire_at, status, created_at, source_session_id, fired_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
      `);
      for (const rawReminder of items) {
        const reminder = asObject(rawReminder, 'reminder');
        insertReminder.run(
          asString(reminder.id, 'reminder.id'),
          asString(reminder.content, 'reminder.content'),
          asString(reminder.fireAt, 'reminder.fireAt'),
          optionalString(reminder.status) ?? 'pending',
          optionalString(reminder.createdAt) ?? now,
          optionalString(reminder.sourceSessionId),
          optionalString(reminder.firedAt),
        );
      }
    }
  });

  runMigration();

  const migratedFiles: string[] = [];
  for (const filePath of filesToBackup) {
    const sanitizedChat = chatFile?.path === filePath
      ? sanitizeChatBackup(chatFile.data)
      : undefined;
    backupAndRemoveJson(filePath, sanitizedChat);
    migratedFiles.push(filePath);
  }
  return { dataRoot, migratedFiles, skippedFiles };
}
