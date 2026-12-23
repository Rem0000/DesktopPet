import { mkdtemp, rm, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { resetDatabaseForTest } from './database'
import {
  SqliteChatBackend,
  SqliteDailyMeetBackend,
  SqliteKnowledgeBackend,
  SqliteMemoryBackend,
  SqliteReminderBackend,
} from './sqliteBackends'
import type { SecretCipher } from '../chat/chatStore'
import { ChatStore } from '../chat/chatStore'
import { DailyMeetStore } from '../chat/dailyMeetStore'
import { KnowledgeStore } from '../chat/knowledgeStore'
import { MemoryStore } from '../chat/memoryStore'
import { ReminderStore } from '../reminders/reminderStore'
import { ThreadRepo } from './repositories/ThreadRepo'
import { installMockEmbeddingPipeline, resetEmbeddingPipelineForTests } from '../retrieval/testHelpers'

const directories: string[] = []

async function tempDir(): Promise<string> {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'desktop-pet-sqlite-stores-'))
  directories.push(directory)
  return directory
}

const encryptingCipher: SecretCipher = {
  isEncryptionAvailable: () => true,
  encryptString: (plainText) => Buffer.from(Array.from(Buffer.from(plainText, 'utf8'), (byte) => byte ^ 0x5a)),
  decryptString: (encrypted) => Buffer.from(Array.from(encrypted, (byte) => byte ^ 0x5a)).toString('utf8'),
}

const memoryOnlyCipher: SecretCipher = {
  isEncryptionAvailable: () => false,
  encryptString: () => {
    throw new Error('encryption unavailable')
  },
  decryptString: () => {
    throw new Error('encryption unavailable')
  },
}

beforeEach(() => {
  installMockEmbeddingPipeline(512)
})

afterEach(async () => {
  resetEmbeddingPipelineForTests()
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })))
})

describe('SQLite store backends', () => {
  it('ChatStore persists sessions/messages and preserves first-user title semantics', async () => {
    const db = resetDatabaseForTest()
    const store = new ChatStore(await tempDir(), encryptingCipher, new SqliteChatBackend(db, encryptingCipher))
    await store.initialize()

    const session = await store.createSession('pkg-1')
    const user = await store.appendMessage(session.id, 'user', '  今天想聊 SQLite  ', 'complete', 3)
    const assistant = await store.appendMessage(session.id, 'assistant', '好的', 'streaming')
    expect(user.importance).toBe(3)
    expect(assistant.status).toBe('streaming')

    const loaded = store.getSession(session.id)
    expect(loaded?.title).toBe('今天想聊 SQLite')
    expect(loaded?.messages.map((message) => message.content)).toEqual(['  今天想聊 SQLite  ', '好的'])
    expect(store.listSessions('pkg-1')[0]?.messageCount).toBe(2)

    const updated = await store.updateMessage(session.id, assistant.id, {
      content: '好的，开始吧',
      status: 'error',
      error: { code: 'network', message: '连接中断', retryable: true },
    })
    expect(updated.status).toBe('error')
    expect(updated.error?.code).toBe('network')

    expect(await store.deleteSession(session.id)).toBe(true)
    expect(store.getSession(session.id)).toBeNull()
  })

  it('ChatStore isolates companion sessions from non-companion threads', async () => {
    const db = resetDatabaseForTest()
    const threads = new ThreadRepo(db)
    threads.create({ id: 'assistant-thread', profile: 'assistant' })
    const store = new ChatStore(await tempDir(), encryptingCipher, new SqliteChatBackend(db, encryptingCipher))
    await store.initialize()

    expect(store.getSession('assistant-thread')).toBeNull()
    expect(await store.deleteSession('assistant-thread')).toBe(false)
    expect(threads.getById('assistant-thread')).not.toBeNull()
    await expect(
      store.appendMessage('assistant-thread', 'user', '不应写入'),
    ).rejects.toThrow('会话不存在')
  })

  it('ChatStore only persists ciphertext and keeps non-encryptable keys in memory', async () => {
    const db = resetDatabaseForTest()
    const store = new ChatStore(await tempDir(), encryptingCipher, new SqliteChatBackend(db, encryptingCipher))
    await store.initialize()
    const secret = 'sk-secret-p1-test'
    await store.updateProviderConfig({
      baseUrl: 'https://api.example.com/',
      model: 'model-a',
      plannerModel: 'planner-a',
      apiKey: secret,
    })
    const row = db.prepare('SELECT * FROM provider_config WHERE id = 1').get() as Record<string, unknown>
    expect(row.base_url).toBe('https://api.example.com')
    expect(row.encrypted_api_key).toBeTruthy()
    expect(String(row.encrypted_api_key)).not.toContain(secret)
    expect(JSON.stringify(row)).not.toContain(secret)
    expect(store.getRuntimeProviderConfig()?.apiKey).toBe(secret)
    expect(store.getProviderConfig().apiKeyStorage).toBe('encrypted')

    const db2 = resetDatabaseForTest()
    const memoryStore = new ChatStore(await tempDir(), memoryOnlyCipher, new SqliteChatBackend(db2, memoryOnlyCipher))
    await memoryStore.initialize()
    await memoryStore.updateProviderConfig({
      baseUrl: 'https://api.example.com',
      model: 'model-b',
      apiKey: secret,
    })
    const row2 = db2.prepare('SELECT * FROM provider_config WHERE id = 1').get() as Record<string, unknown>
    expect(row2.encrypted_api_key).toBeNull()
    expect(JSON.stringify(row2)).not.toContain(secret)
    expect(memoryStore.getRuntimeProviderConfig()?.apiKey).toBe(secret)
    expect(memoryStore.getProviderConfig().apiKeyStorage).toBe('memory')
  })

  it('MemoryStore keeps SQLite rows, vectors, FTS and summaries in sync', async () => {
    const db = resetDatabaseForTest()
    const store = new MemoryStore(await tempDir(), new SqliteMemoryBackend(db))
    await store.initialize()

    const item = await store.writeItem({
      type: 'profile',
      key: 'user.nickname',
      content: '小明',
      importance: 3,
      pinned: true,
      sourceSessionId: 's1',
      sourceMessageIds: ['m1'],
    })
    expect(store.getVector(item.id)).toHaveLength(512)
    expect(store.searchSparse('小明', 5)?.[0]?.id).toBe(item.id)
    expect(store.listItems()[0]).toMatchObject({
      id: item.id,
      key: 'user.nickname',
      pinned: true,
      sourceMessageIds: ['m1'],
    })

    const updated = await store.updateItem(item.id, { content: '阿明', importance: 2 })
    expect(updated.content).toBe('阿明')
    expect(store.searchSparse('小明', 5)).toHaveLength(0)
    expect(store.searchSparse('阿明', 5)?.[0]?.id).toBe(item.id)

    await store.upsertSummary({
      sessionId: 's1',
      summary: '聊过名字',
      coveredUntilMessageId: 'm1',
      updatedAt: new Date().toISOString(),
    })
    expect(store.getSummary('s1')?.summary).toBe('聊过名字')
    expect(await store.deleteSessionSummary('s1')).toBe(true)
    expect(store.listItems()).toHaveLength(1)
    expect(await store.clearItems()).toBe(1)
    expect(db.prepare('SELECT COUNT(*) AS count FROM memory_vec_map').get()).toEqual({ count: 0 })
    expect(db.prepare('SELECT COUNT(*) AS count FROM memory_fts_map').get()).toEqual({ count: 0 })
  })

  it('KnowledgeStore indexes documents in SQLite and preserves/deletes source files correctly', async () => {
    const db = resetDatabaseForTest()
    const directory = await tempDir()
    const store = new KnowledgeStore(
      directory,
      {},
      new SqliteKnowledgeBackend(db, directory),
    )
    await store.initialize()

    const document = await store.importText(
      '咖啡指南',
      '# 咖啡\n\n用户喜欢喝咖啡，也喜欢拿铁。\n\n## 冲煮\n\n手冲咖啡需要合适水温。',
    )
    const sourcePath = path.join(directory, 'documents', document.relativePath)
    expect((await stat(sourcePath)).isFile()).toBe(true)
    expect(store.listDocuments()).toHaveLength(1)
    expect(store.listParentChunks().length).toBeGreaterThan(0)
    expect(store.listChildChunks().length).toBeGreaterThan(0)

    const hits = await store.search('咖啡', 4)
    expect(hits.length).toBeGreaterThan(0)
    expect(hits[0]?.documentId).toBe(document.id)
    expect(hits[0]?.content).toContain('咖啡')
    expect(hits[0]?.recallSource === 'sparse' || hits[0]?.recallSource === 'both').toBe(true)

    const progress: number[] = []
    await store.rebuildIndex((done) => progress.push(done))
    expect(progress.at(-1)).toBe(1)
    expect((await store.search('拿铁', 4))[0]?.documentId).toBe(document.id)
    expect(store.listChildChunks().length).toBeGreaterThan(0)

    expect(await store.deleteDocument(document.id)).toBe(true)
    await expect(stat(sourcePath)).rejects.toThrow()
    expect(store.listDocuments()).toHaveLength(0)
    expect(db.prepare('SELECT COUNT(*) AS count FROM kb_chunks').get()).toEqual({ count: 0 })
    expect(db.prepare('SELECT COUNT(*) AS count FROM kb_vec_map').get()).toEqual({ count: 0 })
    expect(db.prepare('SELECT COUNT(*) AS count FROM kb_fts_map').get()).toEqual({ count: 0 })
  })

  it('DailyMeetStore and ReminderStore use SQLite backends', async () => {
    const db = resetDatabaseForTest()
    const daily = new DailyMeetStore(await tempDir(), new SqliteDailyMeetBackend(db))
    await daily.initialize()
    await daily.setMeetToday('pkg-1', '2026-11-10')
    expect(daily.getLastMeetDate('pkg-1')).toBe('2026-11-10')

    const reminders = new ReminderStore(await tempDir(), new SqliteReminderBackend(db))
    await reminders.initialize()
    const reminder = await reminders.create({
      content: '交报告',
      fireAt: '2026-11-10T00:00:00.000Z',
      sourceSessionId: 's1',
    })
    expect(reminders.listPending()).toHaveLength(1)
    expect(reminders.listDue(new Date('2026-11-10T00:00:00.000Z'))[0]?.id).toBe(reminder.id)
    expect(await reminders.markFired([reminder.id], '2026-11-10T00:01:00.000Z')).toBe(1)
    expect(reminders.get(reminder.id)?.status).toBe('fired')
  })
})
