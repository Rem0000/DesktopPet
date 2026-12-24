import { AIMessage, HumanMessage, ToolMessage } from '@langchain/core/messages'
import { SqliteSaver } from '@langchain/langgraph-checkpoint-sqlite'
import type Database from 'better-sqlite3'
import { beforeEach, describe, expect, it } from 'vitest'
import type { AgentTool } from '../../src/chat/contracts'
import type { ProviderRuntimeConfig } from '../../src/chat/contracts'
import type { StopReason } from '../../src/agent/contracts'
import { EMPTY_TOKEN_USAGE, type TokenUsage } from '../../src/trace/contracts'
import { resetDatabaseForTest } from '../db/database'
import { ApprovalRepo, RunRepo, ThreadRepo, ToolCallRepo } from '../db/repositories'
import { ToolRegistry } from '../chat/toolRegistry'
import {
  createAgentGraph,
  createResumeCommand,
  initialAgentState,
  type AgentGraphDependencies,
  type AgentGuardOptions,
} from './graph'
import { MockAgentModel, type AgentModelResult } from './model'

type GraphResult = {
  messages: Array<AIMessage | HumanMessage | ToolMessage>
  stopReason?: StopReason | null
  usage?: TokenUsage
  step?: number
  __interrupt__?: unknown[]
}

const providerConfig: ProviderRuntimeConfig = {
  baseUrl: 'https://example.invalid/v1',
  model: 'mock-model',
  apiKey: 'test-key',
  providerKind: 'deepseek',
}

const guard: AgentGuardOptions = {
  maxSteps: 20,
  tokenBudget: 100_000,
  consecutiveFailureLimit: 3,
  duplicateCallLimit: 2,
}

function textResponse(text: string, usage?: Partial<TokenUsage>): AgentModelResult {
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
  usage?: Partial<TokenUsage>,
): AgentModelResult {
  return {
    text: '',
    toolCalls: [{ id, name, input }],
    usage: { ...EMPTY_TOKEN_USAGE, ...usage },
  }
}

type TestToolInput = Record<string, unknown>
type TestToolExecute = (
  input: TestToolInput,
  signal: AbortSignal,
  ctx?: AgentTool['execute'] extends (input: unknown, signal: AbortSignal, ctx?: infer C) => unknown ? C : never,
) => Promise<string>

function makeTool(
  name: string,
  options: {
    category?: AgentTool['category']
    riskLevel?: AgentTool['riskLevel']
    concurrencySafe?: boolean
    execute?: TestToolExecute
  } = {},
): AgentTool {
  return {
    name,
    description: `${name} tool`,
    parameters: {
      type: 'object',
      properties: {},
      additionalProperties: true,
    },
    category: options.category ?? 'read',
    riskLevel: options.riskLevel ?? 'safe',
    concurrencySafe: options.concurrencySafe,
    validate: (input) =>
      input && typeof input === 'object' && !Array.isArray(input)
        ? (input as TestToolInput)
        : {},
    execute: (input, signal, ctx) => {
      const record =
        input && typeof input === 'object' && !Array.isArray(input)
          ? (input as TestToolInput)
          : {}
      return options.execute
        ? options.execute(record, signal, ctx)
        : Promise.resolve(`${name}:${JSON.stringify(record)}`)
    },
    renderForModel: (output) => String(output),
  }
}

describe('createAgentGraph', () => {
  let db: Database.Database
  let approvalRepo: ApprovalRepo
  let toolCallRepo: ToolCallRepo
  let checkpointer: SqliteSaver
  let toolRegistry: ToolRegistry

  beforeEach(() => {
    db = resetDatabaseForTest()
    new ThreadRepo(db).create({ id: 'thread-1', profile: 'assistant' })
    new RunRepo(db).create({ id: 'run-1', thread_id: 'thread-1' })
    approvalRepo = new ApprovalRepo(db)
    toolCallRepo = new ToolCallRepo(db)
    checkpointer = new SqliteSaver(db)
    toolRegistry = new ToolRegistry()
  })

  function dependencies(
    model: MockAgentModel,
    signal = new AbortController().signal,
    emit?: AgentGraphDependencies['emit'],
  ): AgentGraphDependencies {
    return {
      model,
      toolRegistry,
      providerConfig,
      signal,
      approvalRepo,
      toolCallRepo,
      emit,
    }
  }

  function input(overrides: Partial<Parameters<typeof initialAgentState>[0]> = {}) {
    return initialAgentState({
      runId: 'run-1',
      threadId: 'thread-1',
      workspaceId: null,
      packageId: 'desktop-pet',
      profile: 'assistant',
      permissionMode: 'default',
      todos: [],
      messages: [new HumanMessage({ id: 'user-1', content: '完成任务' })],
      guard,
      ...overrides,
    })
  }

  async function invoke(
    graph: ReturnType<typeof createAgentGraph>,
    state = input(),
  ): Promise<GraphResult> {
    return (await graph.invoke(
      state as Parameters<typeof graph.invoke>[0],
      { configurable: { thread_id: 'agent-run:run-1' } },
    )) as GraphResult
  }

  it('completes a five-step search/read task with native tool messages', async () => {
    const executed: string[] = []
    toolRegistry.register(
      makeTool('search', {
        category: 'search',
        execute: async (value) => {
          executed.push(`search:${String(value.query)}`)
          return `result:${String(value.query)}`
        },
      }),
    )
    toolRegistry.register(
      makeTool('read', {
        category: 'read',
        execute: async (value) => {
          executed.push(`read:${String(value.path)}`)
          return `content:${String(value.path)}`
        },
      }),
    )
    const model = new MockAgentModel([
      callResponse('search-1', 'search', { query: 'alpha' }),
      callResponse('search-2', 'search', { query: 'beta' }),
      callResponse('read-1', 'read', { path: 'a.md' }),
      callResponse('read-2', 'read', { path: 'b.md' }),
      textResponse('五步任务完成', {
        inputTokens: 5,
        outputTokens: 3,
      }),
    ])

    const result = await invoke(createAgentGraph(dependencies(model), checkpointer))

    expect(result.stopReason).toBe('completed')
    expect(result.step).toBe(5)
    expect(executed).toEqual([
      'search:alpha',
      'search:beta',
      'read:a.md',
      'read:b.md',
    ])
    expect(result.messages.filter(ToolMessage.isInstance)).toHaveLength(4)
    expect(result.messages.at(-1)).toBeInstanceOf(AIMessage)
    expect((result.messages.at(-1) as AIMessage).content).toBe('五步任务完成')
  })

  it('runs consecutive read/search tools in parallel', async () => {
    let active = 0
    let maxActive = 0
    let release: (() => void) | undefined
    const bothStarted = new Promise<void>((resolve) => {
      release = resolve
    })
    const waitForPeer = async (): Promise<string> => {
      active += 1
      maxActive = Math.max(maxActive, active)
      if (active === 2) release?.()
      await bothStarted
      active -= 1
      return 'ok'
    }
    toolRegistry.register(
      makeTool('read', { category: 'read', execute: waitForPeer }),
    )
    toolRegistry.register(
      makeTool('search', { category: 'search', execute: waitForPeer }),
    )
    const model = new MockAgentModel([
      {
        text: '',
        toolCalls: [
          { id: 'read-1', name: 'read', input: { path: 'a' } },
          { id: 'search-1', name: 'search', input: { query: 'b' } },
        ],
      },
      textResponse('done'),
    ])

    const result = await invoke(createAgentGraph(dependencies(model), checkpointer))

    expect(result.stopReason).toBe('completed')
    expect(maxActive).toBe(2)
  })

  it('keeps write tools serial even when concurrencySafe is true', async () => {
    let active = 0
    let maxActive = 0
    const execute = async (): Promise<string> => {
      active += 1
      maxActive = Math.max(maxActive, active)
      await new Promise((resolve) => setTimeout(resolve, 15))
      active -= 1
      return 'ok'
    }
    toolRegistry.register(
      makeTool('write', {
        category: 'write',
        concurrencySafe: true,
        execute,
      }),
    )
    const model = new MockAgentModel([
      {
        text: '',
        toolCalls: [
          { id: 'write-1', name: 'write', input: { path: 'a', text: '1' } },
          { id: 'write-2', name: 'write', input: { path: 'b', text: '2' } },
        ],
      },
      textResponse('done'),
    ])

    const result = await invoke(createAgentGraph(dependencies(model), checkpointer))

    expect(result.stopReason).toBe('completed')
    expect(maxActive).toBe(1)
  })

  it('interrupts for confirmation and resumes with an approved decision', async () => {
    let executions = 0
    toolRegistry.register(
      makeTool('danger', {
        category: 'write',
        riskLevel: 'confirm',
        execute: async () => {
          executions += 1
          return 'written'
        },
      }),
    )
    const model = new MockAgentModel([
      callResponse('confirm-1', 'danger', { path: 'a' }),
      textResponse('已写入'),
    ])
    const graph = createAgentGraph(dependencies(model), checkpointer)

    const interrupted = await invoke(graph)
    expect(interrupted.__interrupt__).toHaveLength(1)
    expect(approvalRepo.getPending({ run_id: 'run-1' })).toHaveLength(1)

    const approvalId = 'appr:run-1:confirm-1'
    const resumed = (await graph.invoke(
      createResumeCommand([
        { approvalId, decision: 'approved', scope: 'once' },
      ]) as Parameters<typeof graph.invoke>[0],
      { configurable: { thread_id: 'agent-run:run-1' } },
    )) as GraphResult

    expect(executions).toBe(1)
    expect(resumed.stopReason).toBe('completed')
    expect(resumed.messages.some((message) =>
      ToolMessage.isInstance(message) && message.status === 'success',
    )).toBe(true)
  })

  it('turns a rejected confirmation into an error ToolMessage without executing', async () => {
    let executions = 0
    toolRegistry.register(
      makeTool('danger', {
        category: 'write',
        riskLevel: 'confirm',
        execute: async () => {
          executions += 1
          return 'written'
        },
      }),
    )
    const model = new MockAgentModel([
      callResponse('confirm-1', 'danger', { path: 'a' }),
      textResponse('操作未执行'),
    ])
    const graph = createAgentGraph(dependencies(model), checkpointer)

    await invoke(graph)
    const result = (await graph.invoke(
      createResumeCommand([
        {
          approvalId: 'appr:run-1:confirm-1',
          decision: 'rejected',
          reason: '用户拒绝',
        },
      ]) as Parameters<typeof graph.invoke>[0],
      { configurable: { thread_id: 'agent-run:run-1' } },
    )) as GraphResult

    expect(executions).toBe(0)
    expect(result.stopReason).toBe('completed')
    const errorMessage = result.messages.find(
      (message) => ToolMessage.isInstance(message) && message.status === 'error',
    ) as ToolMessage | undefined
    expect(errorMessage?.content).toContain('用户拒绝')
  })

  it('resumes an interrupted checkpoint from a newly created graph instance', async () => {
    let executions = 0
    toolRegistry.register(
      makeTool('danger', {
        category: 'write',
        riskLevel: 'confirm',
        execute: async () => {
          executions += 1
          return 'written'
        },
      }),
    )
    const firstModel = new MockAgentModel([
      callResponse('confirm-1', 'danger', { path: 'a' }),
    ])
    const firstGraph = createAgentGraph(dependencies(firstModel), checkpointer)
    await invoke(firstGraph)

    const resumedModel = new MockAgentModel([textResponse('恢复完成')])
    const secondGraph = createAgentGraph(dependencies(resumedModel), checkpointer)
    const result = (await secondGraph.invoke(
      createResumeCommand([
        { approvalId: 'appr:run-1:confirm-1', decision: 'approved' },
      ]) as Parameters<typeof secondGraph.invoke>[0],
      { configurable: { thread_id: 'agent-run:run-1' } },
    )) as GraphResult

    expect(executions).toBe(1)
    expect(result.stopReason).toBe('completed')
    expect((result.messages.at(-1) as AIMessage).content).toBe('恢复完成')
  })

  it('stops at maxSteps before another model call', async () => {
    let executions = 0
    toolRegistry.register(
      makeTool('read', {
        execute: async () => {
          executions += 1
          return 'ok'
        },
      }),
    )
    const model = new MockAgentModel([
      callResponse('read-1', 'read', { path: 'a' }),
    ])

    const result = await invoke(
      createAgentGraph(
        dependencies(model),
        checkpointer,
      ),
      input({ guard: { ...guard, maxSteps: 1 } }),
    )

    expect(result.stopReason).toBe('max_steps')
    expect(result.step).toBe(1)
    expect(executions).toBe(1)
  })

  it('stops when the token budget is exhausted after a tool step', async () => {
    toolRegistry.register(makeTool('read'))
    const model = new MockAgentModel([
      callResponse('read-1', 'read', { path: 'a' }, {
        inputTokens: 10,
        outputTokens: 5,
      }),
    ])

    const result = await invoke(
      createAgentGraph(dependencies(model), checkpointer),
      input({ guard: { ...guard, tokenBudget: 1 } }),
    )

    expect(result.stopReason).toBe('token_budget')
    expect(result.usage?.inputTokens).toBe(10)
    expect(result.step).toBe(1)
  })

  it('stops duplicate tool calls before executing the duplicate', async () => {
    let executions = 0
    toolRegistry.register(
      makeTool('search', {
        category: 'search',
        execute: async () => {
          executions += 1
          return 'ok'
        },
      }),
    )
    const model = new MockAgentModel([
      callResponse('search-1', 'search', { query: 'same' }),
      callResponse('search-2', 'search', { query: 'same' }),
    ])

    const result = await invoke(
      createAgentGraph(dependencies(model), checkpointer),
      input({ guard: { ...guard, duplicateCallLimit: 1 } }),
    )

    expect(result.stopReason).toBe('duplicate_tool_call')
    expect(executions).toBe(1)
  })

  it('stops after the configured number of consecutive tool failures', async () => {
    toolRegistry.register(
      makeTool('fail', {
        execute: async () => {
          throw new Error('boom')
        },
      }),
    )
    let modelCalls = 0
    const model = new MockAgentModel((_request, index) => {
      modelCalls += 1
      return callResponse(`fail-${index}`, 'fail', { attempt: index })
    })

    const result = await invoke(
      createAgentGraph(dependencies(model), checkpointer),
      input({ guard: { ...guard, consecutiveFailureLimit: 2 } }),
    )

    expect(result.stopReason).toBe('consecutive_failures')
    expect(modelCalls).toBe(2)
    expect(toolCallRepo.getByRunId('run-1')).toHaveLength(2)
    expect(toolCallRepo.getByRunId('run-1').every((call) => call.ok === 0)).toBe(true)
  })
})
