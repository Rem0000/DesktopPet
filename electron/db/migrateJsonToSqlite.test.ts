import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { resetDatabaseForTest } from './database'
import { migrateJsonToSqlite } from './migrateJsonToSqlite'
import { SqliteFtsIndex } from './SqliteFtsIndex'
import { SqliteVectorStore } from './SqliteVectorStore'

const directories: string[] = []

function vector(seed: number): number[] {
  const result = new Array<number>(512).fill(0)
  result[seed] = 1
  return result
}

async function writeJson(filePath: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true })
  await writeFile(filePath, JSON.stringify(value, null, 2), 'utf8')
}

async function createFixture(): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'desktop-pet-migration-'))
  directories.push(root)

  await writeJson(path.join(root, 'chat', 'chat-data.json'), {
    version: 2,
    sessions: [
      {
        id: 'session-1',
        packageId: 'pkg-1',
        title: 'SQLite 迁移',
        createdAt: '2026-11-10T00:00:00.000Z',
        updatedAt: '2026-11-10T00:01:00.000Z',
        messages: [
          {
            id: 'msg-1',
            sessionId: 'session-1',
            role: 'user',
            content: '你好',
            status: 'complete',
            importance: 3,
            createdAt: '2026-11-10T00:00:00.000Z',
            updatedAt: '2026-11-10T00:00:01.000Z',
          },
          {
            id: 'msg-2',
            sessionId: 'session-1',
            role: 'assistant',
            content: '你好，有什么可以帮你？',
            status: 'error',
            createdAt: '2026-11-10T00:00:02.000Z',
            updatedAt: '2026-11-10T00:00:03.000Z',
            error: { code: 'network', message: '中断', retryable: true },
          },
        ],
      },
    ],
    provider: {
      baseUrl: 'https://api.example.com',
      model: 'model-a',
      plannerModel: 'planner-a',
      encryptedApiKey: 'ZW5jcnlwdGVkLWtleQ==',
      // 旧文件即使误含明文字段也必须被忽略。
      apiKey: 'sk-must-not-migrate',
    },
  })

  await writeJson(path.join(root, 'memory', 'memory-data.json'), {
    version: 1,
    items: [
      {
        id: 'mem-1',
        type: 'profile',
        key: 'user.nickname',
        content: '小明喜欢咖啡',
        importance: 3,
        pinned: true,
        sourceSessionId: 'session-1',
        sourceMessageIds: ['msg-1'],
        createdAt: '2026-11-10T00:00:00.000Z',
        updatedAt: '2026-11-10T00:00:00.000Z',
      },
      {
        id: 'mem-2',
        type: 'fact',
        content: '用户准备考研',
        importance: 2,
        createdAt: '2026-11-10T00:00:00.000Z',
        updatedAt: '2026-11-10T00:00:00.000Z',
      },
    ],
    summaries: [
      {
        sessionId: 'session-1',
        summary: '聊过名字',
        coveredUntilMessageId: 'msg-1',
        updatedAt: '2026-11-10T00:00:00.000Z',
      },
    ],
  })
  await writeJson(path.join(root, 'memory', 'vectors.json'), {
    version: 2,
    dim: 512,
    records: [
      { id: 'mem-1', vector: vector(0) },
      { id: 'mem-2', vector: vector(1) },
    ],
  })

  await writeJson(path.join(root, 'knowledge', 'index.json'), {
    version: 3,
    documents: [
      {
        id: 'doc-1',
        title: '咖啡指南',
        sourceName: 'coffee.md',
        relativePath: 'doc-1.md',
        createdAt: '2026-11-10T00:00:00.000Z',
        updatedAt: '2026-11-10T00:00:00.000Z',
      },
    ],
    chunks: [
      {
        chunkId: 'doc-1:p:0',
        parentChunkId: 'doc-1:p:0',
        documentId: 'doc-1',
        title: '咖啡指南',
        content: '咖啡指南\n用户喜欢拿铁。',
        headingPath: ['咖啡指南'],
        startOffset: 0,
        endOffset: 14,
        kind: 'parent',
      },
      {
        chunkId: 'doc-1:c:0',
        childChunkId: 'doc-1:c:0',
        parentChunkId: 'doc-1:p:0',
        documentId: 'doc-1',
        title: '咖啡指南',
        content: '用户喜欢拿铁。',
        headingPath: ['咖啡指南'],
        startOffset: 5,
        endOffset: 12,
        parentStartOffset: 0,
        parentEndOffset: 14,
        kind: 'child',
      },
    ],
  })
  await writeJson(path.join(root, 'knowledge', 'vectors.json'), {
    version: 2,
    dim: 512,
    records: [{ id: 'doc-1:c:0', vector: vector(2) }],
  })
  await mkdir(path.join(root, 'knowledge', 'documents'), { recursive: true })
  await writeFile(path.join(root, 'knowledge', 'documents', 'doc-1.md'), '# 咖啡指南\n\n用户喜欢拿铁。', 'utf8')

  await writeJson(path.join(root, 'memory', 'daily-meet.json'), {
    version: 1,
    byPackage: { 'pkg-1': { lastMeetDate: '2026-11-10' } },
  })
  await writeJson(path.join(root, 'reminders', 'reminder-data.json'), {
    version: 1,
    reminders: [
      {
        id: 'rem-1',
        content: '交报告',
        fireAt: '2026-11-11T00:00:00.000Z',
        status: 'pending',
        createdAt: '2026-11-10T00:00:00.000Z',
        sourceSessionId: 'session-1',
      },
    ],
  })
  await writeJson(path.join(root, 'config', 'tool-config.json'), { version: 1, tools: {} })
  await writeJson(path.join(root, 'novels', 'book.json'), { title: '不应迁移' })
  return root
}

describe('migrateJsonToSqlite', () => {
  let db: ReturnType<typeof resetDatabaseForTest>

  beforeEach(() => {
    db = resetDatabaseForTest()
  })

  afterEach(async () => {
    await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })))
  })

  it('migrates all runtime JSON data in one pass, preserves source docs, and backs up originals', async () => {
    const root = await createFixture()
    const result = migrateJsonToSqlite({ dataRoot: root, db })

    expect(result.migratedFiles).toHaveLength(7)
    expect(result.migratedFiles.every((file) => file.endsWith('.json'))).toBe(true)
    expect(db.prepare('SELECT COUNT(*) AS count FROM threads').get()).toEqual({ count: 1 })
    expect(db.prepare('SELECT COUNT(*) AS count FROM messages').get()).toEqual({ count: 2 })
    expect(db.prepare('SELECT profile, package_id, title FROM threads').get()).toEqual({
      profile: 'companion',
      package_id: 'pkg-1',
      title: 'SQLite 迁移',
    })
    expect(db.prepare('SELECT error_json FROM messages WHERE id = ?').get('msg-2')).toEqual({
      error_json: JSON.stringify({ code: 'network', message: '中断', retryable: true }),
    })

    const provider = db.prepare('SELECT * FROM provider_config WHERE id = 1').get() as Record<string, unknown>
    expect(provider.encrypted_api_key).toBe('ZW5jcnlwdGVkLWtleQ==')
    expect(JSON.stringify(provider)).not.toContain('sk-must-not-migrate')

    expect(db.prepare('SELECT COUNT(*) AS count FROM memory_items').get()).toEqual({ count: 2 })
    expect(db.prepare('SELECT pinned, source_message_ids_json FROM memory_items WHERE id = ?').get('mem-1')).toEqual({
      pinned: 1,
      source_message_ids_json: '["msg-1"]',
    })
    expect(db.prepare('SELECT COUNT(*) AS count FROM memory_summaries').get()).toEqual({ count: 1 })
    expect(new SqliteFtsIndex(db, 'memory').search('咖啡', 5)[0]?.id).toBe('mem-1')
    expect(new SqliteVectorStore(db, 'memory', 512).search(vector(0), 1)[0]?.id).toBe('mem-1')

    expect(db.prepare('SELECT COUNT(*) AS count FROM kb_documents').get()).toEqual({ count: 1 })
    expect(db.prepare('SELECT COUNT(*) AS count FROM kb_chunks').get()).toEqual({ count: 2 })
    expect(db.prepare('SELECT source_name, relative_path FROM kb_documents').get()).toEqual({
      source_name: 'coffee.md',
      relative_path: 'doc-1.md',
    })
    expect(new SqliteFtsIndex(db, 'kb').search('拿铁', 5)[0]?.id).toBe('doc-1:c:0')
    expect(new SqliteVectorStore(db, 'kb', 512).search(vector(2), 1)[0]?.id).toBe('doc-1:c:0')
    expect(existsSync(path.join(root, 'knowledge', 'documents', 'doc-1.md'))).toBe(true)

    expect(db.prepare('SELECT * FROM daily_meets').get()).toEqual({
      package_id: 'pkg-1',
      last_meet_date: '2026-11-10',
    })
    expect(db.prepare('SELECT id, content, source_session_id FROM reminders').get()).toEqual({
      id: 'rem-1',
      content: '交报告',
      source_session_id: 'session-1',
    })

    for (const relative of [
      'chat/chat-data.json',
      'memory/memory-data.json',
      'memory/vectors.json',
      'knowledge/index.json',
      'knowledge/vectors.json',
      'memory/daily-meet.json',
      'reminders/reminder-data.json',
    ]) {
      expect(existsSync(path.join(root, relative))).toBe(false)
      expect(existsSync(path.join(root, `${relative}.migrated.bak`))).toBe(true)
    }
    const chatBackup = await readFile(path.join(root, 'chat', 'chat-data.json.migrated.bak'), 'utf8')
    expect(chatBackup).not.toContain('sk-must-not-migrate')
    expect(chatBackup).toContain('encryptedApiKey')
    expect(existsSync(path.join(root, 'config', 'tool-config.json'))).toBe(true)
    expect(existsSync(path.join(root, 'novels', 'book.json'))).toBe(true)
  })

  it('is idempotent when original JSON files reappear', async () => {
    const root = await createFixture()
    migrateJsonToSqlite({ dataRoot: root, db })
    const chatBackup = await readFile(path.join(root, 'chat', 'chat-data.json.migrated.bak'), 'utf8')
    const memoryBackup = await readFile(path.join(root, 'memory', 'memory-data.json.migrated.bak'), 'utf8')
    await writeFile(path.join(root, 'chat', 'chat-data.json'), chatBackup, 'utf8')
    await writeFile(path.join(root, 'memory', 'memory-data.json'), memoryBackup, 'utf8')

    migrateJsonToSqlite({ dataRoot: root, db })

    expect(db.prepare('SELECT COUNT(*) AS count FROM threads').get()).toEqual({ count: 1 })
    expect(db.prepare('SELECT COUNT(*) AS count FROM messages').get()).toEqual({ count: 2 })
    expect(db.prepare('SELECT COUNT(*) AS count FROM memory_items').get()).toEqual({ count: 2 })
    expect(db.prepare('SELECT COUNT(*) AS count FROM memory_summaries').get()).toEqual({ count: 1 })
  })

  it('rolls back all database writes and leaves JSON untouched when a later file is invalid', async () => {
    const root = await createFixture()
    await writeJson(path.join(root, 'memory', 'memory-data.json'), {
      version: 1,
      items: 'broken',
      summaries: [],
    })

    expect(() => migrateJsonToSqlite({ dataRoot: root, db })).toThrow(/memory-data\.json\.items/)

    expect(db.prepare('SELECT COUNT(*) AS count FROM threads').get()).toEqual({ count: 0 })
    expect(db.prepare('SELECT COUNT(*) AS count FROM messages').get()).toEqual({ count: 0 })
    expect(existsSync(path.join(root, 'chat', 'chat-data.json'))).toBe(true)
    expect(existsSync(path.join(root, 'chat', 'chat-data.json.migrated.bak'))).toBe(false)
    expect(existsSync(path.join(root, 'memory', 'memory-data.json'))).toBe(true)
  })
})
