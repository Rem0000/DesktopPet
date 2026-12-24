import type Database from 'better-sqlite3'
import { SqliteSaver } from '@langchain/langgraph-checkpoint-sqlite'
import { beforeEach, afterEach, describe, expect, it } from 'vitest'
import type { AgentTool } from '../../src/chat/contracts'
import type { ProviderRuntimeConfig } from '../../src/chat/contracts'
import { EMPTY_TOKEN_USAGE, type TokenUsage } from '../../src/trace/contracts'
import { resetDatabaseForTest } from '../db/database'
import {
  ApprovalRepo,
  MessageRepo,
  RunRepo,
  ThreadRepo,
  TodoRepo,
} from '../db/repositories'
import { ToolRegistry } from '../chat/toolRegistry'
import { AgentRunManager, AgentRunError } from './runManager'
import { MockAgentModel, type AgentModelResult } from './model'

const providerConfig: ProviderRuntimeConfig = {
  baseUrl: 'https://example.invalid/v1',
  model: 'mock-model',
  apiKey: 'test-key',
  providerKind: 'deepseek',
}

function response(text: string, usage: Partial<TokenUsage> = {}): AgentModelResult {
  return {
    text,
    toolCalls: [],
    usage: { ...EMPTY_TOKEN_USAGE, ...usage },
  }
}

function callResponse(
  id: string,
  name: string,
  input: unknown,
  usage: Partial<TokenUsage> = {},
): AgentModelResult {
  return {
    text: '',
    toolCalls: [{ id, name, input }],
    usage: { ...EMPTY_TOKEN_USAGE, ...usage },
  }
}

function makeTool(
  name: string,
  options: {
    category?: AgentTool['category']
    riskLevel?: AgentTool['riskLevel']
    execute?: () => Promise<string>
  } = {},
): AgentTool {
  return {
    name,
    description: `${name} tool`,
    parameters: { type: 'object', properties: {}, additionalProperties: true },
    category: options.category ?? 'read',
    riskLevel: options.riskLevel ?? 'safe',
    validate: (input) =>
      input && typeof input === 'object' && !Array.isArray(input) ? input : {},
    execute: options.execute ?? (async () => 'ok'),
    renderForModel: (output) => String(output),
  }
}

describe('AgentRunManager', () => {
  let db: Database.Database
  let checkpointer: SqliteSaver
  let threadRepo: ThreadRepo
  let runRepo: RunRepo
  let messageRepo: MessageRepo
  let todoRepo: TodoRepo
  let toolRegistry: ToolRegistry
  let manager: AgentRunManager

  beforeEach(() => {
    db = resetDatabaseForTest()
    checkpointer = new SqliteSaver(db)
    threadRepo = new ThreadRepo(db)
    runRepo = new RunRepo(db)
    messageRepo = new MessageRepo(db)
    todoRepo = new TodoRepo(db)
    toolRegistry = new ToolRegistry()
    threadRepo.create({ id: 'thread-1', profile: 'assistant' })
    manager = createManager([])
  })

  afterEach(() => {
    manager.dispose()
  })

  function createManager(
    responses: ConstructorParameters<typeof MockAgentModel>[0],
    options: { tools?: ToolRegistry } = {},
  ): AgentRunManager {
    return new AgentRunManager({
      db,
      checkpointer,
      modelFactory: () => new MockAgentModel(responses),
      toolRegistry: options.tools ?? toolRegistry,
      getProviderConfig: () => providerConfig,
    })
  }

  it('persists user/assistant messages, usage and steps after completion', async () => {
    toolRegistry.register(makeTool('read'))
    manager = createManager([
      callResponse('read-1', 'read', { path: 'a' }, {
        inputTokens: 7,
        outputTokens: 3,
      }),
      response('总结完成', { inputTokens: 2, outputTokens: 4 }),
    ])

    const started = manager.start({ threadId: 'thread-1', text: '请完成任务' })
    expect(started.status).toBe('running')
    const initial = manager.snapshot(started.runId)
    expect(initial.messages.map((message) => message.role)).toEqual([
      'user',
      'assistant',
    ])
    expect(initial.messages[0].content).toBe('请完成任务')

    await manager.waitForRun(started.runId)
    const snapshot = manager.snapshot(started.runId)

    expect(snapshot.status).toBe('completed')
    expect(snapshot.stopReason).toBe('completed')
    expect(snapshot.steps).toBe(2)
    expect(snapshot.usage.inputTokens).toBe(9)
    expect(snapshot.usage.outputTokens).toBe(7)
    expect(snapshot.messages[1]).toMatchObject({
      role: 'assistant',
      content: '总结完成',
      status: 'completed',
    })
    expect(snapshot.messages).toHaveLength(2)
  })

  it('rejects a second active run in the same thread', async () => {
    let release: (() => void) | undefined
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    toolRegistry.register(makeTool('wait', { execute: async () => {
      await gate
      return 'ok'
    } }))
    manager = createManager([
      callResponse('wait-1', 'wait', {}),
      response('done'),
    ])

    const first = manager.start({ threadId: 'thread-1', text: 'first' })
    expect(() => manager.start({ threadId: 'thread-1', text: 'second' })).toThrow(
      AgentRunError,
    )
    release?.()
    await manager.waitForRun(first.runId)
    expect(manager.snapshot(first.runId).status).toBe('completed')
  })

  it('exposes a waiting approval snapshot and resumes after approval', async () => {
    let executions = 0
    toolRegistry.register(
      makeTool('write', {
        category: 'write',
        riskLevel: 'confirm',
        execute: async () => {
          executions += 1
          return 'written'
        },
      }),
    )
    manager = createManager([
      callResponse('confirm-1', 'write', { path: 'a' }),
      response('已写入'),
    ])

    const started = manager.start({ threadId: 'thread-1', text: '写入文件' })
    await manager.waitForRun(started.runId)
    const waiting = manager.snapshot(started.runId)

    expect(waiting.status).toBe('waiting_approval')
    expect(waiting.pendingApprovals).toHaveLength(1)
    expect(waiting.pendingApprovals[0]).toMatchObject({
      toolName: 'write',
      riskLevel: 'confirm',
    })

    const approvalId = waiting.pendingApprovals[0].approvalId
    manager.respondApproval({
      runId: started.runId,
      decision: { approvalId, decision: 'approved', scope: 'once' },
    })
    await manager.waitForRun(started.runId)

    expect(manager.snapshot(started.runId)).toMatchObject({
      status: 'completed',
      stopReason: 'completed',
      pendingApprovals: [],
    })
    expect(executions).toBe(1)
  })

  it('does not execute a rejected tool and records an error result', async () => {
    let executions = 0
    toolRegistry.register(
      makeTool('write', {
        category: 'write',
        riskLevel: 'confirm',
        execute: async () => {
          executions += 1
          return 'written'
        },
      }),
    )
    manager = createManager([
      callResponse('confirm-1', 'write', { path: 'a' }),
      response('操作已取消'),
    ])

    const started = manager.start({ threadId: 'thread-1', text: '写入文件' })
    await manager.waitForRun(started.runId)
    const approvalId = manager.snapshot(started.runId).pendingApprovals[0].approvalId
    manager.respondApproval({
      runId: started.runId,
      decision: { approvalId, decision: 'rejected', reason: '用户拒绝' },
    })
    await manager.waitForRun(started.runId)

    const snapshot = manager.snapshot(started.runId)
    expect(executions).toBe(0)
    expect(snapshot.status).toBe('completed')
    expect(new ApprovalRepo(db).getById(approvalId)).toMatchObject({
      decision: 'rejected',
      reason: '用户拒绝',
    })
  })

  it('cancels a running model call and marks the assistant message cancelled', async () => {
    let resolveStarted: (() => void) | undefined
    const startedPromise = new Promise<void>((resolve) => {
      resolveStarted = resolve
    })
    const model = new MockAgentModel(
      (request) =>
        new Promise<AgentModelResult>((_resolve, reject) => {
          resolveStarted?.()
          request.signal.addEventListener(
            'abort',
            () => reject(new Error('aborted')),
            { once: true },
          )
        }),
    )
    manager = new AgentRunManager({
      db,
      checkpointer,
      modelFactory: () => model,
      toolRegistry,
      getProviderConfig: () => providerConfig,
    })

    const started = manager.start({ threadId: 'thread-1', text: '慢任务' })
    await startedPromise
    const completion = manager.waitForRun(started.runId)
    const snapshot = manager.cancel(started.runId)
    await completion

    expect(snapshot.status).toBe('cancelled')
    expect(snapshot.stopReason).toBe('cancelled')
    expect(manager.snapshot(started.runId).messages[1]).toMatchObject({
      role: 'assistant',
      status: 'cancelled',
    })
  })

  it('recovers running database rows as interrupted on a new manager', () => {
    runRepo.create({ id: 'orphan-run', thread_id: 'thread-1', status: 'running' })
    messageRepo.create({
      id: 'assistant:orphan-run',
      thread_id: 'thread-1',
      run_id: 'orphan-run',
      role: 'assistant',
      content: 'partial',
      status: 'running',
    })

    const recovered = createManager([])
    expect(recovered.snapshot('orphan-run').status).toBe('interrupted')
    expect(messageRepo.getById('assistant:orphan-run')?.status).toBe('interrupted')
    recovered.dispose()
  })

  it('resumes a waiting approval checkpoint from a new manager instance', async () => {
    let executions = 0
    toolRegistry.register(
      makeTool('write', {
        category: 'write',
        riskLevel: 'confirm',
        execute: async () => {
          executions += 1
          return 'written'
        },
      }),
    )
    manager = createManager([
      callResponse('confirm-1', 'write', { path: 'a' }),
      response('恢复完成'),
    ])
    const started = manager.start({ threadId: 'thread-1', text: '写入文件' })
    await manager.waitForRun(started.runId)
    const approvalId = manager.snapshot(started.runId).pendingApprovals[0].approvalId
    manager.dispose()

    manager = new AgentRunManager({
      db,
      checkpointer,
      modelFactory: () => new MockAgentModel([response('新实例完成')]),
      toolRegistry,
      getProviderConfig: () => providerConfig,
    })
    expect(manager.snapshot(started.runId).status).toBe('waiting_approval')
    manager.resume({
      runId: started.runId,
      decisions: [{ approvalId, decision: 'approved' }],
    })
    await manager.waitForRun(started.runId)

    expect(manager.snapshot(started.runId).status).toBe('completed')
    expect(executions).toBe(1)
  })

  it('deletes a thread and its run data when no run is active', async () => {
    const started = manager.start({ threadId: 'thread-1', text: '完成' })
    await manager.waitForRun(started.runId)

    expect(await manager.deleteThread('thread-1')).toBe(true)
    expect(manager.getThread('thread-1')).toBeNull()
    expect(runRepo.getById(started.runId)).toBeUndefined()
    expect(messageRepo.getByRunId(started.runId)).toHaveLength(0)
  })

  it('rejects starting an archived thread and deleting an active thread', async () => {
    manager.updateThread('thread-1', { archived: true })
    expect(() => manager.start({ threadId: 'thread-1', text: 'hello' })).toThrow(
      AgentRunError,
    )

    manager.updateThread('thread-1', { archived: false })
    let release: (() => void) | undefined
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    toolRegistry.register(makeTool('wait', { execute: async () => {
      await gate
      return 'ok'
    } }))
    manager = createManager([callResponse('wait-1', 'wait', {}), response('done')])
    const started = manager.start({ threadId: 'thread-1', text: 'active' })
    await expect(manager.deleteThread('thread-1')).rejects.toMatchObject({
      code: 'conflict',
    })
    release?.()
    await manager.waitForRun(started.runId)
  })

  it('includes todos and surfaces run failures in snapshots', async () => {
    todoRepo.create({ id: 'todo-1', thread_id: 'thread-1', content: '检查结果' })
    manager = new AgentRunManager({
      db,
      checkpointer,
      modelFactory: () => ({
        stream: async () => {
          throw new Error('provider unavailable')
        },
      }),
      toolRegistry,
      getProviderConfig: () => providerConfig,
    })

    const started = manager.start({ threadId: 'thread-1', text: '执行任务' })
    await manager.waitForRun(started.runId)
    const snapshot = manager.snapshot(started.runId)

    expect(snapshot.status).toBe('failed')
    expect(snapshot.stopReason).toBe('error')
    expect(snapshot.error).toBe('provider unavailable')
    expect(snapshot.todos).toHaveLength(1)
    expect(snapshot.todos[0].content).toBe('检查结果')
  })
})
