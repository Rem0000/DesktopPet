import { randomUUID } from 'node:crypto'
import {
  AIMessage,
  HumanMessage,
  SystemMessage,
  ToolMessage,
  type BaseMessage,
} from '@langchain/core/messages'
import type { BaseCheckpointSaver } from '@langchain/langgraph'
import { SqliteSaver } from '@langchain/langgraph-checkpoint-sqlite'
import type Database from 'better-sqlite3'
import type {
  AgentApprovalResponseInput,
  AgentEvent,
  AgentMessage,
  AgentResumeInput,
  AgentRunSnapshot,
  AgentStartInput,
  AgentStartResult,
  AgentThread,
  ApprovalDecisionInput,
  ApprovalPreview,
  CreateAgentThreadInput,
  PermissionMode,
  RunStatus,
  StopReason,
  TodoItem,
  UpdateAgentThreadInput,
} from '../../src/agent/contracts'
import type { ProviderRuntimeConfig } from '../../src/chat/contracts'
import { EMPTY_TOKEN_USAGE, type TokenUsage } from '../../src/trace/contracts'
import { getDatabase } from '../db/database'
import {
  ApprovalRepo,
  MessageRepo,
  RunRepo,
  ThreadRepo,
  TodoRepo,
  ToolCallRepo,
  type Message,
  type Run,
  type Thread,
} from '../db/repositories'
import { defaultToolRegistry, type ToolRegistry } from '../chat/toolRegistry'
import type { TraceRecorder } from '../trace/traceRecorder'
import type { TraceStore } from '../trace/traceStore'
import {
  createAgentGraph,
  createResumeCommand,
  initialAgentState,
  type AgentGraphEvent,
  type AgentGuardOptions,
} from './graph'
import { DeepSeekAgentModel, type AgentModel } from './model'

const DEFAULT_GUARD: AgentGuardOptions = {
  maxSteps: 20,
  tokenBudget: 120_000,
  consecutiveFailureLimit: 3,
  duplicateCallLimit: 2,
}

const ACTIVE_STATUSES: RunStatus[] = ['running', 'waiting_approval']
const FINAL_STATUSES: RunStatus[] = ['completed', 'failed', 'cancelled']

export type AgentRunErrorCode =
  | 'validation'
  | 'not_found'
  | 'conflict'
  | 'configuration'
  | 'unavailable'

export class AgentRunError extends Error {
  constructor(
    public readonly code: AgentRunErrorCode,
    message: string,
  ) {
    super(message)
    this.name = 'AgentRunError'
  }
}

export type AgentRunManagerOptions = {
  db?: Database.Database
  checkpointer?: BaseCheckpointSaver
  modelFactory?: (config: ProviderRuntimeConfig) => AgentModel
  toolRegistry?: ToolRegistry
  traceStore?: TraceStore | null
  getProviderConfig: () => ProviderRuntimeConfig | null
  emit?: (event: AgentEvent) => void
  now?: () => Date
}

type ActiveRun = {
  runId: string
  threadId: string
  assistantId: string
  assistantContent: string
  controller: AbortController
  promise: Promise<void>
  model: AgentModel
  modelConfig: ProviderRuntimeConfig
  permissionMode: PermissionMode
  guard: AgentGuardOptions
  traceRecorder: TraceRecorder | null
  traceStarted: boolean
  cancelled: boolean
}

type GraphInvokeResult = {
  stopReason?: StopReason | null
  usage?: TokenUsage
  step?: number
  __interrupt__?: unknown[]
}

const VALID_PERMISSION_MODES: PermissionMode[] = [
  'plan',
  'default',
  'accept_edits',
  'bypass_permissions',
]

function isPermissionMode(value: string | null): value is PermissionMode {
  return Boolean(value && VALID_PERMISSION_MODES.includes(value as PermissionMode))
}

function normalizePermissionMode(
  value: string | null | undefined,
  fallback: PermissionMode = 'default',
): PermissionMode {
  return isPermissionMode(value ?? null) ? (value as PermissionMode) : fallback
}

function toAgentThread(row: Thread): AgentThread {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    profile: row.profile,
    packageId: row.package_id,
    parentThreadId: row.parent_thread_id,
    title: row.title,
    permissionMode: normalizePermissionMode(row.permission_mode),
    model: row.model,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    archived: row.archived === 1,
  }
}

function toAgentMessage(row: Message): AgentMessage {
  return {
    id: row.id,
    threadId: row.thread_id,
    runId: row.run_id,
    role: row.role,
    content: row.content ?? '',
    createdAt: row.created_at,
    status: row.status,
  }
}

function toTodoItem(row: {
  id: string
  thread_id: string | null
  content: string
  status: TodoItem['status']
  ord: number
  updated_at: string
}): TodoItem {
  return {
    id: row.id,
    threadId: row.thread_id ?? '',
    content: row.content,
    status: row.status,
    order: row.ord,
    updatedAt: row.updated_at,
  }
}

function usageFromRun(run: Run): TokenUsage {
  return {
    ...EMPTY_TOKEN_USAGE,
    inputTokens: run.input_tokens,
    outputTokens: run.output_tokens,
  }
}

function parseJsonObject(value: string): unknown {
  try {
    return JSON.parse(value)
  } catch {
    return null
  }
}

function errorMessage(value: string | null): string | null {
  if (!value) return null
  const parsed = parseJsonObject(value)
  if (parsed && typeof parsed === 'object' && 'message' in parsed) {
    return typeof parsed.message === 'string' ? parsed.message : String(parsed.message)
  }
  return value
}

function normalizeStopReason(value: unknown): StopReason {
  if (
    value === 'completed' ||
    value === 'max_steps' ||
    value === 'token_budget' ||
    value === 'duplicate_tool_call' ||
    value === 'consecutive_failures' ||
    value === 'cancelled' ||
    value === 'error'
  ) {
    return value
  }
  return 'completed'
}

function buildGuard(input: Pick<AgentStartInput, 'maxSteps' | 'tokenBudget'>): AgentGuardOptions {
  return {
    maxSteps: input.maxSteps ?? DEFAULT_GUARD.maxSteps,
    tokenBudget: input.tokenBudget ?? DEFAULT_GUARD.tokenBudget,
    consecutiveFailureLimit: DEFAULT_GUARD.consecutiveFailureLimit,
    duplicateCallLimit: DEFAULT_GUARD.duplicateCallLimit,
  }
}

function assertPositiveInteger(value: number, name: string, max: number): number {
  if (!Number.isInteger(value) || value < 1 || value > max) {
    throw new AgentRunError('validation', `${name} 必须是 1-${max} 的整数`)
  }
  return value
}

export class AgentRunManager {
  private readonly db: Database.Database
  private readonly threadRepo: ThreadRepo
  private readonly runRepo: RunRepo
  private readonly messageRepo: MessageRepo
  private readonly approvalRepo: ApprovalRepo
  private readonly toolCallRepo: ToolCallRepo
  private readonly todoRepo: TodoRepo
  private readonly checkpointer: BaseCheckpointSaver
  private readonly toolRegistry: ToolRegistry
  private readonly traceStore: TraceStore | null
  private readonly activeRuns = new Map<string, ActiveRun>()
  private readonly modelFactory: (config: ProviderRuntimeConfig) => AgentModel
  private readonly now: () => Date

  constructor(private readonly options: AgentRunManagerOptions) {
    this.db = options.db ?? getDatabase()
    this.threadRepo = new ThreadRepo(this.db)
    this.runRepo = new RunRepo(this.db)
    this.messageRepo = new MessageRepo(this.db)
    this.approvalRepo = new ApprovalRepo(this.db)
    this.toolCallRepo = new ToolCallRepo(this.db)
    this.todoRepo = new TodoRepo(this.db)
    this.checkpointer = options.checkpointer ?? new SqliteSaver(this.db)
    this.toolRegistry = options.toolRegistry ?? defaultToolRegistry
    this.traceStore = options.traceStore ?? null
    this.modelFactory = options.modelFactory ?? (() => new DeepSeekAgentModel())
    this.now = options.now ?? (() => new Date())
    this.recoverRunningRuns()
  }

  listThreads(includeArchived = false): AgentThread[] {
    return this.threadRepo
      .list(includeArchived ? undefined : { archived: false })
      .map(toAgentThread)
  }

  createThread(input: CreateAgentThreadInput = {}): AgentThread {
    const id = input.id?.trim() || randomUUID()
    try {
      const row = this.threadRepo.create({
        id,
        workspace_id: input.workspaceId ?? null,
        profile: input.profile ?? 'assistant',
        package_id: input.packageId ?? null,
        parent_thread_id: input.parentThreadId ?? null,
        title: input.title ?? null,
        permission_mode: input.permissionMode ?? 'default',
        model: input.model ?? null,
      })
      return toAgentThread(row)
    } catch (error) {
      throw new AgentRunError(
        'conflict',
        error instanceof Error ? `无法创建 Agent 会话：${error.message}` : '无法创建 Agent 会话',
      )
    }
  }

  getThread(threadId: string): AgentThread | null {
    const row = this.threadRepo.getById(threadId)
    return row ? toAgentThread(row) : null
  }

  updateThread(threadId: string, input: UpdateAgentThreadInput): AgentThread | null {
    const row = this.threadRepo.update(threadId, {
      title: input.title,
      permission_mode: input.permissionMode,
      model: input.model,
      archived: input.archived === undefined ? undefined : input.archived ? 1 : 0,
    })
    return row ? toAgentThread(row) : null
  }

  async deleteThread(threadId: string): Promise<boolean> {
    const thread = this.threadRepo.getById(threadId)
    if (!thread) return false
    if (this.getActiveRunForThread(threadId)) {
      throw new AgentRunError('conflict', '会话仍有运行中的 Agent 任务，不能删除')
    }

    const runs = this.runRepo.getByThreadId(threadId)
    const removeApprovals = this.db.prepare('DELETE FROM approvals WHERE run_id = ?')
    const removeToolCalls = this.db.prepare('DELETE FROM tool_calls WHERE run_id = ?')
    this.db.transaction(() => {
      for (const run of runs) {
        removeApprovals.run(run.id)
        removeToolCalls.run(run.id)
      }
      this.db.prepare('DELETE FROM runs WHERE thread_id = ?').run(threadId)
      this.db.prepare('DELETE FROM todos WHERE thread_id = ?').run(threadId)
      this.threadRepo.delete(threadId)
    })()

    await Promise.all(
      runs.map((run) =>
        this.checkpointer.deleteThread(this.checkpointKey(run.id)).catch(() => undefined),
      ),
    )
    return true
  }

  start(input: AgentStartInput): AgentStartResult {
    const thread = this.threadRepo.getById(input.threadId)
    if (!thread) throw new AgentRunError('not_found', 'Agent 会话不存在')
    if (thread.archived === 1) throw new AgentRunError('conflict', '归档会话不能启动新任务')
    if (this.getActiveRunForThread(input.threadId)) {
      throw new AgentRunError('conflict', '当前会话已有运行中的 Agent 任务')
    }

    const text = input.text.trim()
    if (!text) throw new AgentRunError('validation', '消息内容不能为空')
    const permissionMode = normalizePermissionMode(
      input.permissionMode ?? thread.permission_mode,
    )
    const guard = buildGuard({
      maxSteps:
        input.maxSteps === undefined
          ? undefined
          : assertPositiveInteger(input.maxSteps, 'maxSteps', 100),
      tokenBudget:
        input.tokenBudget === undefined
          ? undefined
          : assertPositiveInteger(input.tokenBudget, 'tokenBudget', 2_000_000),
    })
    const providerConfig = this.runtimeConfigFor(thread)
    const model = this.modelFactory(providerConfig)
    const runId = randomUUID()
    const userId = `user:${runId}`
    const assistantId = this.assistantMessageId(runId)

    this.db.transaction(() => {
      this.runRepo.create({
        id: runId,
        thread_id: thread.id,
        mode: 'foreground',
        status: 'running',
      })
      this.messageRepo.create({
        id: userId,
        thread_id: thread.id,
        run_id: runId,
        role: 'user',
        content: text,
        status: 'completed',
      })
      this.messageRepo.create({
        id: assistantId,
        thread_id: thread.id,
        run_id: runId,
        role: 'assistant',
        content: '',
        status: 'running',
      })
      this.threadRepo.touch(thread.id, this.now().toISOString())
    })()

    const controller = new AbortController()
    const active: ActiveRun = {
      runId,
      threadId: thread.id,
      assistantId,
      assistantContent: '',
      controller,
      promise: Promise.resolve(),
      model,
      modelConfig: providerConfig,
      permissionMode,
      guard,
      traceRecorder: null,
      traceStarted: false,
      cancelled: false,
    }
    this.activeRuns.set(runId, active)
    this.emitEvent({
      type: 'run.started',
      runId,
      threadId: thread.id,
      at: this.now().toISOString(),
      status: 'running',
      step: 0,
    })

    active.promise = Promise.resolve().then(() =>
      this.executeRun(active, this.toGraphMessages(thread.id, assistantId)),
    )
    void active.promise.catch(() => undefined)
    return { runId, threadId: thread.id, status: 'running' }
  }

  cancel(runId: string): AgentRunSnapshot {
    const run = this.requireRun(runId)
    if (FINAL_STATUSES.includes(run.status)) return this.snapshot(runId)
    const active = this.activeRuns.get(runId)
    if (active) {
      active.cancelled = true
      active.controller.abort()
    }
    const endedAt = this.now().toISOString()
    this.runRepo.update(runId, {
      status: 'cancelled',
      stop_reason: 'cancelled',
      ended_at: endedAt,
    })
    const assistant = this.messageRepo.getById(this.assistantMessageId(runId))
    if (assistant) this.messageRepo.update(assistant.id, { status: 'cancelled' })
    this.finishTrace(active, 'cancelled', 'cancelled')
    this.activeRuns.delete(runId)
    this.emitStatus(runId, run.thread_id, 'cancelled')
    this.emitFinished(runId, run.thread_id, 'cancelled', 'cancelled')
    return this.snapshot(runId)
  }

  resume(input: AgentResumeInput): AgentStartResult {
    const run = this.requireRun(input.runId)
    if (run.status !== 'waiting_approval' && run.status !== 'interrupted') {
      throw new AgentRunError('conflict', '当前运行不处于可恢复状态')
    }
    const thread = this.threadRepo.getById(run.thread_id)
    if (!thread) throw new AgentRunError('not_found', 'Agent 会话不存在')
    if (thread.archived === 1) throw new AgentRunError('conflict', '归档会话不能恢复任务')
    if (input.decisions.length === 0) {
      throw new AgentRunError('validation', '恢复运行至少需要一个审批决定')
    }
    this.persistDecisions(run.id, input.decisions)

    let active = this.activeRuns.get(run.id)
    if (!active) {
      const providerConfig = this.runtimeConfigFor(thread)
      const assistant = this.messageRepo.getById(this.assistantMessageId(run.id))
      if (!assistant) throw new AgentRunError('not_found', '运行对应的助手消息不存在')
      active = {
        runId: run.id,
        threadId: thread.id,
        assistantId: assistant.id,
        assistantContent: assistant.content ?? '',
        controller: new AbortController(),
        promise: Promise.resolve(),
        model: this.modelFactory(providerConfig),
        modelConfig: providerConfig,
        permissionMode: normalizePermissionMode(thread.permission_mode),
        guard: { ...DEFAULT_GUARD },
        traceRecorder: null,
        traceStarted: false,
        cancelled: false,
      }
    } else {
      active.controller = new AbortController()
      active.cancelled = false
    }

    this.db
      .prepare(
        `UPDATE runs
         SET status = 'running', stop_reason = NULL, ended_at = NULL, error_json = NULL
         WHERE id = ?`,
      )
      .run(run.id)
    this.messageRepo.update(active.assistantId, { status: 'running' })
    this.activeRuns.set(run.id, active)
    this.emitEvent({
      type: 'run.resumed',
      runId: run.id,
      threadId: thread.id,
      at: this.now().toISOString(),
      status: 'running',
    })

    active.promise = Promise.resolve().then(() =>
      this.executeRun(active, [], input.decisions),
    )
    void active.promise.catch(() => undefined)
    return { runId: run.id, threadId: thread.id, status: 'running' }
  }

  respondApproval(input: AgentApprovalResponseInput): AgentRunSnapshot {
    const decision = input.decision
    const approval = this.approvalRepo.getById(decision.approvalId)
    if (!approval) throw new AgentRunError('not_found', '审批记录不存在')
    const runId = input.runId ?? approval.run_id
    if (!runId || approval.run_id !== runId) {
      throw new AgentRunError('validation', '审批记录与运行不匹配')
    }
    const run = this.requireRun(runId)
    if (run.status !== 'waiting_approval') {
      throw new AgentRunError('conflict', '运行当前不在等待审批')
    }
    if (decision.toolCallId && approval.tool_call_id !== decision.toolCallId) {
      throw new AgentRunError('validation', '审批与工具调用不匹配')
    }
    if (approval.decision && approval.decision !== decision.decision) {
      throw new AgentRunError('conflict', '审批已有不同决定')
    }
    if (!approval.decision) {
      this.approvalRepo.decide(approval.id, decision.decision, {
        scope: decision.scope,
        reason: decision.reason,
      })
    }

    if (this.approvalRepo.getPending({ run_id: runId }).length > 0) {
      return this.snapshot(runId)
    }
    const decisions = this.approvalRepo
      .getByRunId(runId)
      .filter((item) => item.decision !== null)
      .map((item) => ({
        approvalId: item.id,
        toolCallId: item.tool_call_id ?? undefined,
        decision: item.decision!,
        scope: item.scope ?? undefined,
        reason: item.reason ?? undefined,
      }))
    if (decisions.length > 0) this.resume({ runId, decisions })
    return this.snapshot(runId)
  }

  snapshot(runId: string): AgentRunSnapshot {
    const run = this.requireRun(runId)
    const pendingApprovals: ApprovalPreview[] = []
    for (const approval of this.approvalRepo.getPending({ run_id: runId })) {
      const preview = parseJsonObject(approval.preview_json)
      if (preview && typeof preview === 'object') {
        pendingApprovals.push(preview as ApprovalPreview)
      }
    }
    return {
      runId: run.id,
      threadId: run.thread_id,
      status: run.status,
      stopReason: run.stop_reason ? normalizeStopReason(run.stop_reason) : null,
      steps: run.steps,
      usage: usageFromRun(run),
      startedAt: run.started_at,
      endedAt: run.ended_at,
      error: errorMessage(run.error_json),
      pendingApprovals,
      todos: this.todoRepo.getByThreadId(run.thread_id).map(toTodoItem),
      messages: this.messageRepo.getByRunId(runId).map(toAgentMessage),
    }
  }

  async waitForRun(runId: string): Promise<void> {
    const active = this.activeRuns.get(runId)
    if (active) await active.promise
  }

  dispose(): void {
    for (const active of this.activeRuns.values()) {
      active.cancelled = true
      active.controller.abort()
    }
    this.activeRuns.clear()
  }

  private async executeRun(
    active: ActiveRun,
    messages: BaseMessage[],
    decisions?: ApprovalDecisionInput[],
  ): Promise<void> {
    try {
      const run = this.runRepo.getById(active.runId)
      const thread = this.threadRepo.getById(active.threadId)
      if (!run || !thread) {
        this.activeRuns.delete(active.runId)
        return
      }

      if (!active.traceStarted) {
        active.traceRecorder = await this.beginTrace(thread, run)
        active.traceStarted = true
        const user = this.messageRepo.getById(`user:${active.runId}`)
        if (user) active.traceRecorder?.turnStart(user.id, active.runId)
        if (user?.content) {
          active.traceRecorder?.userMessage({ messageId: user.id, content: user.content })
        }
      }

      const graph = createAgentGraph(
        {
          model: active.model,
          toolRegistry: this.toolRegistry,
          providerConfig: active.modelConfig,
          signal: active.controller.signal,
          approvalRepo: this.approvalRepo,
          toolCallRepo: this.toolCallRepo,
          trace: active.traceRecorder,
          emit: (event) => this.handleGraphEvent(active, event),
        },
        this.checkpointer,
      )
      const graphConfig = { configurable: { thread_id: this.checkpointKey(active.runId) } }
      const graphInput = decisions
        ? createResumeCommand(decisions)
        : initialAgentState({
            runId: active.runId,
            threadId: active.threadId,
            workspaceId: thread.workspace_id,
            packageId: thread.package_id,
            profile: thread.profile,
            permissionMode: active.permissionMode,
            todos: this.todoRepo.getByThreadId(thread.id).map(toTodoItem),
            messages,
            guard: active.guard,
          })
      const result = (await graph.invoke(
        graphInput as Parameters<typeof graph.invoke>[0],
        graphConfig,
      )) as GraphInvokeResult
      if (active.cancelled || active.controller.signal.aborted) return

      const latest = this.runRepo.getById(active.runId)
      if (latest?.status === 'waiting_approval' || (result.__interrupt__?.length ?? 0) > 0) {
        this.runRepo.update(active.runId, { status: 'waiting_approval' })
        this.messageRepo.update(active.assistantId, { status: 'waiting_approval' })
        this.emitStatus(active.runId, active.threadId, 'waiting_approval')
        return
      }

      this.completeRun(active, normalizeStopReason(result.stopReason))
    } catch (error) {
      if (active.cancelled || active.controller.signal.aborted) {
        this.activeRuns.delete(active.runId)
        return
      }
      this.failRun(active, error)
    }
  }

  private completeRun(active: ActiveRun, stopReason: StopReason): void {
    const endedAt = this.now().toISOString()
    this.runRepo.update(active.runId, {
      status: 'completed',
      stop_reason: stopReason,
      ended_at: endedAt,
    })
    this.messageRepo.update(active.assistantId, {
      status: 'completed',
      updated_at: endedAt,
    })
    this.threadRepo.touch(active.threadId, endedAt)
    this.finishTrace(active, 'completed')
    this.activeRuns.delete(active.runId)
    this.emitStatus(active.runId, active.threadId, 'completed')
    this.emitFinished(active.runId, active.threadId, 'completed', stopReason)
  }

  private failRun(active: ActiveRun, error: unknown): void {
    const message = error instanceof Error ? error.message : String(error)
    const endedAt = this.now().toISOString()
    this.runRepo.update(active.runId, {
      status: 'failed',
      stop_reason: 'error',
      error_json: JSON.stringify({
        message,
        stack: error instanceof Error ? error.stack : undefined,
      }),
      ended_at: endedAt,
    })
    this.messageRepo.update(active.assistantId, {
      status: 'failed',
      error_json: JSON.stringify({ message }),
      updated_at: endedAt,
    })
    this.finishTrace(active, 'error', 'agent_error', message)
    this.activeRuns.delete(active.runId)
    this.emitStatus(active.runId, active.threadId, 'failed')
    this.emitFinished(active.runId, active.threadId, 'failed', 'error', message)
  }

  private handleGraphEvent(active: ActiveRun, event: AgentGraphEvent): void {
    if (active.cancelled) return
    if (event.type === 'message.delta') {
      active.assistantContent += event.delta
      this.messageRepo.update(active.assistantId, {
        content: active.assistantContent,
        status: 'running',
        updated_at: this.now().toISOString(),
      })
      this.emitEvent({
        ...event,
        runId: active.runId,
        threadId: active.threadId,
        at: this.now().toISOString(),
        messageId: active.assistantId,
      })
      return
    }
    if (event.type === 'reasoning.delta') {
      this.emitEvent({
        ...event,
        runId: active.runId,
        threadId: active.threadId,
        at: this.now().toISOString(),
        messageId: active.assistantId,
      })
      return
    }
    if (event.type === 'usage') {
      this.runRepo.update(active.runId, {
        input_tokens: event.usage.inputTokens,
        output_tokens: event.usage.outputTokens,
        steps: event.step,
      })
    }
    if (event.type === 'approval.required') {
      this.runRepo.update(active.runId, { status: 'waiting_approval' })
      this.messageRepo.update(active.assistantId, { status: 'waiting_approval' })
      this.emitStatus(active.runId, active.threadId, 'waiting_approval')
    }
    this.emitEvent({
      ...event,
      runId: active.runId,
      threadId: active.threadId,
      at: this.now().toISOString(),
    } as AgentEvent)
  }

  private persistDecisions(runId: string, decisions: ApprovalDecisionInput[]): void {
    for (const decision of decisions) {
      const approval = this.approvalRepo.getById(decision.approvalId)
      if (!approval) throw new AgentRunError('not_found', '审批记录不存在')
      if (approval.run_id !== runId) {
        throw new AgentRunError('validation', '审批记录不属于当前运行')
      }
      if (decision.toolCallId && approval.tool_call_id !== decision.toolCallId) {
        throw new AgentRunError('validation', '审批与工具调用不匹配')
      }
      if (approval.decision && approval.decision !== decision.decision) {
        throw new AgentRunError('conflict', '审批已有不同决定')
      }
      if (!approval.decision) {
        this.approvalRepo.decide(approval.id, decision.decision, {
          scope: decision.scope,
          reason: decision.reason,
        })
      }
    }
  }

  private runtimeConfigFor(thread: Thread): ProviderRuntimeConfig {
    const config = this.options.getProviderConfig()
    if (!config) throw new AgentRunError('configuration', '尚未配置可用的模型 Provider')
    const model = thread.model?.trim() || config.model
    return { ...config, model }
  }

  private toGraphMessages(threadId: string, assistantId: string): BaseMessage[] {
    const messages: BaseMessage[] = []
    for (const row of this.messageRepo.getByThreadId(threadId, { ascending: true })) {
      if (row.id === assistantId || !row.content) continue
      if (row.role === 'system') {
        messages.push(new SystemMessage({ id: row.id, content: row.content }))
      } else if (row.role === 'user') {
        messages.push(new HumanMessage({ id: row.id, content: row.content }))
      } else if (row.role === 'assistant') {
        messages.push(new AIMessage({ id: row.id, content: row.content }))
      } else if (row.role === 'tool' && row.tool_call_id) {
        messages.push(
          new ToolMessage({
            id: row.id,
            tool_call_id: row.tool_call_id,
            content: row.content,
            status: row.status === 'error' ? 'error' : 'success',
          }),
        )
      }
    }
    return messages
  }

  private async beginTrace(thread: Thread, _run: Run): Promise<TraceRecorder | null> {
    if (!this.traceStore) return null
    try {
      const turn = this.runRepo.getByThreadId(thread.id).length
      const recorder = await this.traceStore.beginTurn({
        sessionId: `agent:${thread.id}`,
        packageId: thread.package_id ?? 'desktop-pet',
        turn,
        provider: {
          kind: this.runtimeConfigFor(thread).providerKind ?? 'deepseek',
          baseUrl: this.runtimeConfigFor(thread).baseUrl,
          model: this.runtimeConfigFor(thread).model,
        },
        context: {
          budgetCharacters: this.options.getProviderConfig() ? 120_000 : 0,
          importanceTrim: true,
          recentWindowChars: 80_000,
        },
        tools: this.toolRegistry.listMeta().map((tool) => ({
          name: tool.name,
          enabled: tool.enabled,
          riskLevel: tool.riskLevel,
        })),
      })
      return recorder
    } catch {
      return null
    }
  }

  private finishTrace(
    active: ActiveRun | undefined,
    status: 'completed' | 'cancelled' | 'error' | 'interrupted',
    errorCode?: string,
    message?: string,
  ): void {
    if (!active?.traceRecorder) return
    try {
      active.traceRecorder.assistantMessage({
        messageId: active.assistantId,
        content: active.assistantContent,
      })
      active.traceRecorder.turnEnd({
        status,
        latencyMs: Math.max(
          0,
          this.now().getTime() - new Date(this.requireRun(active.runId).started_at).getTime(),
        ),
        errorCode,
        message,
      })
    } catch {
      // 观测失败不能影响运行状态落库。
    }
    active.traceRecorder = null
  }

  private recoverRunningRuns(): void {
    for (const run of this.runRepo.getRunning()) {
      this.runRepo.update(run.id, {
        status: 'interrupted',
        stop_reason: 'error',
      })
      const assistant = this.messageRepo.getById(this.assistantMessageId(run.id))
      if (assistant) this.messageRepo.update(assistant.id, { status: 'interrupted' })
    }
  }

  private getActiveRunForThread(threadId: string): Run | null {
    for (const status of ACTIVE_STATUSES) {
      const run = this.runRepo.getByThreadId(threadId, { status, limit: 1 })[0]
      if (run) return run
    }
    return null
  }

  private requireRun(runId: string): Run {
    const run = this.runRepo.getById(runId)
    if (!run) throw new AgentRunError('not_found', 'Agent 运行不存在')
    return run
  }

  private assistantMessageId(runId: string): string {
    return `assistant:${runId}`
  }

  private checkpointKey(runId: string): string {
    return `agent-run:${runId}`
  }

  private emitStatus(runId: string, threadId: string, status: RunStatus): void {
    this.emitEvent({
      type: 'run.status',
      runId,
      threadId,
      at: this.now().toISOString(),
      status,
    })
  }

  private emitFinished(
    runId: string,
    threadId: string,
    status: RunStatus,
    stopReason: StopReason,
    message?: string,
  ): void {
    const run = this.runRepo.getById(runId)
    this.emitEvent({
      type: 'run.finished',
      runId,
      threadId,
      at: this.now().toISOString(),
      status,
      stopReason,
      usage: run ? usageFromRun(run) : { ...EMPTY_TOKEN_USAGE },
      steps: run?.steps ?? 0,
      message,
    })
  }

  private emitEvent(event: AgentEvent): void {
    try {
      this.options.emit?.(event)
    } catch {
      // 订阅方失败不能阻断 Agent 执行。
    }
  }
}
