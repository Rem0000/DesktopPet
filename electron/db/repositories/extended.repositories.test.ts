import { beforeEach, describe, expect, it } from 'vitest'
import { resetDatabaseForTest } from '../database'
import {
  ApprovalRepo,
  DailyMeetRepo,
  KnowledgeRepo,
  MemoryRepo,
  MemorySummaryRepo,
  ProviderRepo,
  ReminderRepo,
  SnapshotRepo,
  ThreadRepo,
  RunRepo,
  TodoRepo,
} from './index'

describe('extended repositories', () => {
  let db: ReturnType<typeof resetDatabaseForTest>

  beforeEach(() => {
    db = resetDatabaseForTest()
  })

  it('ApprovalRepo supports pending/decide/delete workflows', () => {
    const threads = new ThreadRepo(db)
    const runs = new RunRepo(db)
    const approvals = new ApprovalRepo(db)
    threads.create({ id: 'thread-1', profile: 'assistant' })
    runs.create({ id: 'run-1', thread_id: 'thread-1' })
    approvals.create({
      id: 'approval-1',
      run_id: 'run-1',
      preview_json: JSON.stringify({ tool: 'write_file' }),
    })

    expect(approvals.getPending({ run_id: 'run-1' })).toHaveLength(1)
    const decided = approvals.decide('approval-1', 'rejected', {
      reason: 'not allowed',
      scope: 'once',
    })
    expect(decided?.decision).toBe('rejected')
    expect(decided?.decided_at).toBeTruthy()
    expect(approvals.count({ run_id: 'run-1', pending: true })).toBe(0)
    approvals.deleteByRunId('run-1')
    expect(approvals.count()).toBe(0)
  })

  it('TodoRepo auto-orders and reorders per thread', () => {
    const threads = new ThreadRepo(db)
    const todos = new TodoRepo(db)
    threads.create({ id: 'thread-1', profile: 'assistant' })
    todos.create({ id: 'todo-1', thread_id: 'thread-1', content: '第一步' })
    todos.create({ id: 'todo-2', thread_id: 'thread-1', content: '第二步' })

    expect(todos.getByThreadId('thread-1').map((todo) => todo.ord)).toEqual([0, 1])
    todos.reorder('thread-1', ['todo-2', 'todo-1'])
    expect(todos.getByThreadId('thread-1').map((todo) => todo.id)).toEqual(['todo-2', 'todo-1'])
    expect(todos.setStatus('todo-2', 'in_progress')?.status).toBe('in_progress')
    expect(todos.count({ thread_id: 'thread-1' })).toBe(2)
    todos.deleteByThreadId('thread-1')
    expect(todos.count()).toBe(0)
  })

  it('SnapshotRepo stores binary content and returns latest step', () => {
    const snapshots = new SnapshotRepo(db)
    const first = snapshots.create({
      run_id: 'run-1',
      step: 1,
      rel_path: 'src/a.ts',
      content: 'before',
      existed: true,
    })
    snapshots.create({
      run_id: 'run-1',
      step: 2,
      rel_path: 'src/a.ts',
      content: Buffer.from('after'),
      sha256: 'abc',
    })

    expect(snapshots.getLatest('run-1', 1)?.id).toBe(first.id)
    expect(snapshots.getById(first.id)?.content?.toString('utf8')).toBe('before')
    expect(snapshots.listByRunAndStep('run-1', 2)).toHaveLength(1)
    expect(snapshots.count('run-1')).toBe(2)
    snapshots.deleteByRun('run-1')
    expect(snapshots.count()).toBe(0)
  })

  it('KnowledgeRepo cascades chunks when a document is deleted', () => {
    const repo = new KnowledgeRepo(db)
    repo.createDocument({
      id: 'doc-1',
      title: '使用说明',
      source_name: 'guide.md',
      relative_path: 'doc-1.md',
    })
    repo.createChunk({
      id: 'doc-1:p:0',
      document_id: 'doc-1',
      parent_id: 'doc-1:p:0',
      content: '父块',
      ord: 0,
      title: '使用说明',
      heading_path_json: '[]',
      kind: 'parent',
    })
    repo.createChunk({
      id: 'doc-1:c:0',
      document_id: 'doc-1',
      parent_id: 'doc-1:p:0',
      content: '子块',
      ord: 1,
      title: '使用说明',
      heading_path_json: '[]',
      kind: 'child',
    })

    expect(repo.countChunks()).toBe(2)
    expect(repo.listChunks({ kind: 'child' })[0]?.content).toBe('子块')
    expect(repo.deleteDocument('doc-1')).toBe(true)
    expect(repo.countDocuments()).toBe(0)
    expect(repo.countChunks()).toBe(0)
  })

  it('ProviderRepo rejects plaintext keys and only stores encrypted_api_key', () => {
    const repo = new ProviderRepo(db)
    expect(() => repo.upsert({
      base_url: 'https://example.com',
      model: 'model',
      ...({ apiKey: 'sk-plaintext' } as object),
    })).toThrow(/明文/)
    const row = repo.upsert({
      base_url: 'https://example.com',
      model: 'model',
      encrypted_api_key: 'base64-ciphertext',
    })
    expect(row.encrypted_api_key).toBe('base64-ciphertext')
    expect(JSON.stringify(row)).not.toContain('sk-plaintext')
    expect(repo.updateEncryptedApiKey(null)?.encrypted_api_key).toBeNull()
  })

  it('DailyMeet, Reminder and MemorySummary repositories persist their state', () => {
    const daily = new DailyMeetRepo(db)
    daily.set('pkg-1', '2026-11-10')
    expect(daily.get('pkg-1')?.last_meet_date).toBe('2026-11-10')

    const reminders = new ReminderRepo(db)
    reminders.create({
      id: 'rem-1',
      content: '交报告',
      fire_at: '2026-11-10T00:00:00.000Z',
      source_session_id: 's1',
    })
    reminders.create({
      id: 'rem-2',
      content: '已取消',
      fire_at: '2026-11-10T00:00:00.000Z',
    })
    expect(reminders.cancel('rem-2')).toBe(true)
    expect(reminders.markFired(['rem-1'], '2026-11-10T00:01:00.000Z')).toBe(1)
    expect(reminders.listDue('2026-11-10T00:00:00.000Z')).toHaveLength(0)
    expect(reminders.getById('rem-1')?.status).toBe('fired')

    const summaries = new MemorySummaryRepo(db)
    summaries.upsert({
      session_id: 's1',
      summary: '摘要',
      covered_until_message_id: 'm1',
      updated_at: '2026-11-10T00:00:00.000Z',
    })
    expect(summaries.get('s1')?.summary).toBe('摘要')
    expect(summaries.deleteMany(['s1'])).toBe(1)
  })

  it('MemoryRepo exposes extended memory fields and filters', () => {
    const repo = new MemoryRepo(db)
    repo.create({
      id: 'mem-1',
      type: 'commitment',
      content: '明天提醒',
      key: 'daily.reminder',
      importance: 3,
      pinned: true,
      expires_at: '2026-11-11T00:00:00.000Z',
      source_session_id: 's1',
      source_message_ids_json: '["m1"]',
    })
    repo.create({ id: 'mem-2', type: 'fact', content: '喜欢咖啡', importance: 1 })

    expect(repo.list({ active_at: '2026-11-10T00:00:00.000Z' })).toHaveLength(2)
    expect(repo.list({ pinned: true })[0]?.id).toBe('mem-1')
    expect(repo.findByTypeAndKey('commitment', 'daily.reminder')?.id).toBe('mem-1')
    expect(repo.touchAccessed(['mem-1'], '2026-11-10T01:00:00.000Z')).toBe(1)
    expect(repo.getById('mem-1')?.last_accessed_at).toBe('2026-11-10T01:00:00.000Z')
    expect(repo.deleteMany(['mem-1', 'mem-2'])).toBe(2)
  })
})
