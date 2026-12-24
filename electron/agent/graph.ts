import {
  AIMessage,
  HumanMessage,
  RemoveMessage,
  SystemMessage,
  ToolMessage,
  type BaseMessage,
} from '@langchain/core/messages'
import {
  Annotation,
  Command,
  END,
  START,
  StateGraph,
  interrupt,
  messagesStateReducer,
  type BaseCheckpointSaver,
} from '@langchain/langgraph'
import type {
  AgentProfile,
  AgentEvent,
  ApprovalDecisionInput,
  ApprovalPreview,
  PermissionMode,
  StopReason,
  TodoItem,
} from '../../src/agent/contracts'
import type { AgentToolContext, ProviderRuntimeConfig } from '../../src/chat/contracts'
import { EMPTY_TOKEN_USAGE, type TokenUsage } from '../../src/trace/contracts'
import type { ApprovalRepo } from '../db/repositories/ApprovalRepo'
import type { ToolCallRepo } from '../db/repositories/ToolCallRepo'
import type { TraceRecorder } from '../trace/traceRecorder'
import type { ToolRegistry } from '../chat/toolRegistry'
import type {
  AgentModel,
  AgentModelResult,
  AgentModelToolCall,
} from './model'

export type AgentGuardOptions = {
  maxSteps: number
  tokenBudget: number
  consecutiveFailureLimit: number
  duplicateCallLimit: number
}

export type AgentGraphInput = {
  runId: string
  threadId: string
  workspaceId: string | null
  packageId: string | null
  profile: AgentProfile
  permissionMode: PermissionMode
  todos: TodoItem[]
  messages: BaseMessage[]
  guard: AgentGuardOptions
}

export type AgentGraphDependencies = {
  model: AgentModel
  toolRegistry: ToolRegistry
  providerConfig: ProviderRuntimeConfig
  signal: AbortSignal
  approvalRepo: ApprovalRepo
  toolCallRepo: ToolCallRepo
  trace?: TraceRecorder | null
  emit?: (event: AgentGraphEvent) => void
}

type PendingToolCall = AgentModelToolCall & {
  approvalId?: string
  decision?: 'approved' | 'rejected' | 'timeout'
  reason?: string
}

export type AgentGraphEvent = AgentEvent extends infer T
  ? T extends AgentEvent
    ? Omit<T, 'runId' | 'threadId' | 'at'>
    : never
  : never

const AgentState = Annotation.Root({
  messages: Annotation<BaseMessage[]>({
    reducer: messagesStateReducer,
    default: () => [],
  }),
  runId: Annotation<string>(),
  threadId: Annotation<string>(),
  workspaceId: Annotation<string | null>(),
  packageId: Annotation<string | null>(),
  profile: Annotation<AgentProfile>(),
  permissionMode: Annotation<PermissionMode>(),
  todos: Annotation<TodoItem[]>(),
  step: Annotation<number>(),
  usage: Annotation<TokenUsage>(),
  stopReason: Annotation<StopReason | null>(),
  pendingToolCalls: Annotation<PendingToolCall[]>(),
  failureCount: Annotation<number>(),
  callHistory: Annotation<string[]>(),
  compactedSummary: Annotation<string>(),
  guardConfig: Annotation<AgentGuardOptions>(),
})

type AgentStateValue = typeof AgentState.State
type AgentStateUpdate = typeof AgentState.Update

const DEFAULT_TOOL_ERROR_MAX_CHARS = 20_000
const CONTEXT_COMPACT_CHARS = 120_000
const COMPACT_KEEP_MESSAGES = 16

export function sumUsage(left: TokenUsage, right: TokenUsage): TokenUsage {
  return {
    inputTokens: left.inputTokens + right.inputTokens,
    outputTokens: left.outputTokens + right.outputTokens,
    cacheReadTokens: left.cacheReadTokens + right.cacheReadTokens,
    cacheWriteTokens: left.cacheWriteTokens + right.cacheWriteTokens,
    reasoningTokens: left.reasoningTokens + right.reasoningTokens,
    estimated: Boolean(left.estimated || right.estimated),
  }
}

export function usedTokens(usage: TokenUsage): number {
  return usage.inputTokens + usage.outputTokens
}

export function canonicalToolInput(input: unknown): string {
  if (input === null || typeof input !== 'object') return JSON.stringify(input)
  if (Array.isArray(input)) return `[${input.map(canonicalToolInput).join(',')}]`
  const entries = Object.entries(input as Record<string, unknown>).sort(([a], [b]) =>
    a.localeCompare(b),
  )
  return `{${entries
    .map(([key, value]) => `${JSON.stringify(key)}:${canonicalToolInput(value)}`)
    .join(',')}}`
}

function toolSignature(call: Pick<AgentModelToolCall, 'name' | 'input'>): string {
  return `${call.name}:${canonicalToolInput(call.input)}`
}

function textFromMessage(message: BaseMessage): string {
  if (typeof message.content === 'string') return message.content
  if (!Array.isArray(message.content)) return ''
  return message.content
    .map((part) => {
      if (typeof part === 'string') return part
      if (part && typeof part === 'object' && 'text' in part) {
        return typeof part.text === 'string' ? part.text : ''
      }
      return ''
    })
    .join('')
}

function summarizeMessage(message: BaseMessage): string {
  const role = message.type === 'human' ? '用户' : message.type === 'ai' ? '助手' : '工具'
  return `${role}：${textFromMessage(message).replace(/\s+/g, ' ').slice(0, 800)}`
}

function buildSystemPrompt(state: Pick<AgentStateValue, 'profile' | 'packageId' | 'workspaceId'>): string {
  const profileHint =
    state.profile === 'companion'
      ? '你是一个桌面伴侣，同时也能完成用户明确交给你的任务。'
      : state.profile === 'subagent'
        ? '你是一个专注执行被委派任务的子智能体。'
        : '你是一个可靠、简洁的桌面智能助手。'
  return [
    profileHint,
    '严格按 ReAct 方式工作：先理解目标，再调用必要工具，最后基于真实工具结果给出中文答复。',
    '不得声称执行过未实际执行的工具或系统操作；工具失败时如实说明并给出可执行建议。',
    '只调用已提供的工具，参数必须符合工具定义。任务完成后停止调用工具并给出最终答复。',
    state.workspaceId ? `当前 workspace: ${state.workspaceId}` : '当前没有绑定 workspace。',
    state.packageId ? `当前桌宠资源包: ${state.packageId}` : '',
  ]
    .filter(Boolean)
    .join('\n')
}

function approvalDecisionFor(
 toolName: string,
 input: unknown,
 ctx: AgentToolContext,
 mode: PermissionMode,
 registry: ToolRegistry,
): 'allow' | 'reject' | 'approval' {
 const tool = registry.get(toolName)
 if (!tool || !registry.isEnabled(toolName)) return 'reject'
 const policy = registry.getExecutionPolicy(toolName, input, ctx)
 if (!policy) return 'reject'
 if (mode === 'bypass_permissions') return 'allow'
 if (mode === 'plan' && (policy.category === 'write' || policy.category === 'execute')) {
   return 'reject'
 }
 if (mode === 'accept_edits') {
   if (policy.category === 'write') return 'allow'
   if (policy.category === 'execute') return 'approval'
 }
 return policy.riskLevel === 'confirm' ? 'approval' : 'allow'
}
function createApprovalPreview(
 runId: string,
 call: PendingToolCall,
 input: unknown,
 registry: ToolRegistry,
 ctx: AgentToolContext,
): ApprovalPreview {
 const tool = registry.get(call.name)
 const policy = registry.getExecutionPolicy(call.name, input, ctx)
 let summary = tool?.description ?? call.name
 try {
   summary = tool?.describeForApproval?.(input, ctx) ?? summary
 } catch {
   // 自定义审批文案失败时回退到工具描述。
 }
 return {
   approvalId: `appr:${runId}:${call.id}`,
   runId,
   toolCallId: call.id,
   toolName: call.name,
   category: policy?.category ?? 'other',
   riskLevel: policy?.riskLevel ?? 'confirm',
   summary,
   input,
   requestedAt: new Date().toISOString(),
 }
}
function truncateOutput(text: string, maxChars: number): string {
 if (text.length <= maxChars) return text
 return `${text.slice(0, maxChars)}\n...[输出已截断，原始长度 ${text.length} 字符]`
}
function renderToolOutput(output: unknown, renderer?: (value: never) => string): string {
 if (typeof renderer === 'function') {
   try {
     const rendered = renderer(output as never)
     if (typeof rendered === 'string') return rendered
   } catch {
     // 渲染器失败时回退到 JSON/string 表示，避免阻断工具结果回传。
   }
 }
 if (typeof output === 'string') return output
 try {
   return JSON.stringify(output, null, 2)
 } catch {
   return String(output)
 }
}
export function createAgentGraph(
 dependencies: AgentGraphDependencies,
 checkpointer?: BaseCheckpointSaver,
) {
 const { model, toolRegistry, providerConfig, signal, approvalRepo, toolCallRepo, trace } =
   dependencies
  const toolContextFor = (state: AgentStateValue): AgentToolContext => ({ packageId: state.packageId ?? 'desktop-pet' })
 const emit = (event: AgentGraphEvent): void => {
   try {
     dependencies.emit?.(event)
   } catch {
     // 事件订阅方失败不得影响 Agent 执行。
   }
 }
 const span = async <T>(
   node: Parameters<TraceRecorder['span']>[0],
   state: AgentStateValue,
   fn: () => Promise<T> | T,
 ): Promise<T> => {
   const round = state.step > 0 ? state.step : undefined
   return trace ? trace.span(node, async () => fn(), { round }) : Promise.resolve(fn())
 }
 const prepare = async (state: AgentStateValue): Promise<AgentStateUpdate> =>
   span('prepare', state, () => {
     const fullText = state.messages.map(textFromMessage).join('\n')
     if (fullText.length <= CONTEXT_COMPACT_CHARS) {
       return { pendingToolCalls: [], stopReason: null }
     }
     let latestHuman = -1
    for (let index = state.messages.length - 1; index >= 0; index -= 1) {
      if (HumanMessage.isInstance(state.messages[index])) {
        latestHuman = index
        break
      }
    }
     const start = Math.max(
       0,
       latestHuman >= 0
         ? latestHuman
         : Math.max(0, state.messages.length - COMPACT_KEEP_MESSAGES),
     )
     const oldMessages = state.messages.slice(0, start)
     const keptMessages = state.messages.slice(start)
     if (oldMessages.length === 0) return {}
     const oldSummary = oldMessages.map(summarizeMessage).join('\n')
     const summary = [state.compactedSummary, oldSummary].filter(Boolean).join('\n')
     const removals = oldMessages
       .filter((message) => Boolean(message.id))
       .map((message) => new RemoveMessage({ id: message.id! }))
     const summaryMessage = new SystemMessage({
       id: `context-summary:${state.threadId}`,
       content: `此前上下文摘要（仅作背景，不得替代工具事实）：\n${summary.slice(-30_000)}`,
     })
     emit({ type: 'context.compacted', summary })
     return {
       messages: [...removals, summaryMessage, ...keptMessages],
       compactedSummary: summary,
       pendingToolCalls: [],
       stopReason: null,
     }
   })
 const guard = async (state: AgentStateValue): Promise<AgentStateUpdate> =>
   span('guard', state, () => {
     if (signal.aborted) return { stopReason: 'cancelled', pendingToolCalls: [] }
     if (state.stopReason) return {}
     if (state.step >= state.guardConfig.maxSteps) {
       return { stopReason: 'max_steps', pendingToolCalls: [] }
     }
     if (usedTokens(state.usage) >= state.guardConfig.tokenBudget) {
       return { stopReason: 'token_budget', pendingToolCalls: [] }
     }
     return {}
   })
 const agent = async (state: AgentStateValue): Promise<AgentStateUpdate> =>
   span('agent', state, async () => {
     if (signal.aborted) return { stopReason: 'cancelled' as const }
     const nextStep = state.step + 1
     const messageId = `assistant:${state.runId}:${nextStep}`
     let result: AgentModelResult
     try {
       trace?.modelCall({
         kind: 'reply',
         providerKind: providerConfig.providerKind ?? 'deepseek',
         model: providerConfig.model,
         streaming: true,
       })
       const started = Date.now()
       result = await model.stream({
         messages: state.messages,
         tools: toolRegistry.listForPlanning(),
         systemPrompt: buildSystemPrompt(state),
         config: providerConfig,
         signal,
         onTextDelta: (delta) => emit({ type: 'message.delta', messageId, delta }),
         onReasoningDelta: (delta) =>
           emit({ type: 'reasoning.delta', messageId, delta }),
       })
       trace?.modelResult({
         kind: 'reply',
         model: providerConfig.model,
         ok: true,
         latencyMs: Date.now() - started,
         finishReason: result.finishReason,
         usage: result.usage,
         characters: result.text.length,
       })
     } catch (error) {
       trace?.modelResult({
         kind: 'reply',
         model: providerConfig.model,
         ok: false,
         latencyMs: 0,
         errorCode: signal.aborted ? 'cancelled' : 'model_error',
         message: error instanceof Error ? error.message : String(error),
       })
       throw error
     }
     const usage = sumUsage(state.usage, result.usage)
     const signatures = result.toolCalls.map(toolSignature)
     const priorCounts = new Map<string, number>()
     for (const signature of state.callHistory) {
       priorCounts.set(signature, (priorCounts.get(signature) ?? 0) + 1)
     }
     const duplicate = signatures.find(
       (signature) =>
         (priorCounts.get(signature) ?? 0) >= state.guardConfig.duplicateCallLimit,
     )
     const pendingToolCalls: PendingToolCall[] = duplicate
       ? []
       : result.toolCalls.map((call) => ({
           id: call.id,
           name: call.name,
           input: call.input,
         }))
     const aiMessage = new AIMessage({
       id: messageId,
       content: result.text,
       tool_calls: pendingToolCalls.map((call) => ({
         id: call.id,
         name: call.name,
         args:
           call.input && typeof call.input === 'object' && !Array.isArray(call.input)
             ? (call.input as Record<string, unknown>)
             : {},
       })),
     })
     emit({
       type: 'usage',
       usage,
       step: nextStep,
     })
     return {
       messages: [aiMessage],
       step: nextStep,
       usage,
       callHistory: [...state.callHistory, ...signatures],
       pendingToolCalls,
       stopReason: duplicate
         ? 'duplicate_tool_call'
         : pendingToolCalls.length === 0
           ? 'completed'
           : null,
     }
   })
 const approve = async (state: AgentStateValue): Promise<AgentStateUpdate> =>
  span('approve', state, () => {
    if (state.pendingToolCalls.length === 0) return {}
    const pending: PendingToolCall[] = []
    const approvals: ApprovalPreview[] = []
    for (const call of state.pendingToolCalls) {
      const decision = approvalDecisionFor(
        call.name,
        call.input,
        toolContextFor(state),
        state.permissionMode,
        toolRegistry,
      )
      if (decision === 'allow') {
        pending.push({ ...call, decision: 'approved' })
        continue
      }
      if (decision === 'reject') {
        pending.push({
          ...call,
          decision: 'rejected',
          reason:
            state.permissionMode === 'plan'
              ? 'plan 模式不允许执行写入或系统命令'
              : '工具未启用或不存在',
        })
        continue
      }
      const preview = createApprovalPreview(
        state.runId,
        call,
        call.input,
        toolRegistry,
        toolContextFor(state),
      )
      const existing = approvalRepo.getById(preview.approvalId)
      if (existing?.decision) {
        pending.push({
          ...call,
          approvalId: preview.approvalId,
          decision: existing.decision,
          reason: existing.reason ?? undefined,
        })
        continue
      }
      if (!existing) {
        approvalRepo.create({
          id: preview.approvalId,
          run_id: state.runId,
          tool_call_id: call.id,
          preview_json: JSON.stringify(preview),
        })
      }
      pending.push({ ...call, approvalId: preview.approvalId })
      approvals.push(preview)
    }

    // Only suspend when at least one approval is still undecided. On resume,
    // persisted decisions are read above so the graph can continue directly.
    if (approvals.length === 0) return { pendingToolCalls: pending }

    emit({ type: 'approval.required', approvals })
    const resume = interrupt<
      { approvals: ApprovalPreview[] },
      { decisions?: ApprovalDecisionInput[] }
    >({ approvals })
    const byId = new Map(
      (resume.decisions ?? []).map((item) => [item.approvalId, item]),
    )
    const decided = pending.map((call) => {
      if (!call.approvalId) return call
      const resumed = byId.get(call.approvalId)
      if (!resumed) {
        return {
          ...call,
          decision: 'timeout' as const,
          reason: '审批超时或未返回决定',
        }
      }
      return {
        ...call,
        decision: resumed.decision,
        reason: resumed.reason,
      }
    })
    return { pendingToolCalls: decided }
  })
const executeOne = async (
   state: AgentStateValue,
   call: PendingToolCall,
 ): Promise<{ message: ToolMessage; ok: boolean; countedFailure: boolean }> => {
   const started = Date.now()
   const toolRecordId = `tool:${state.runId}:${call.id}`
   const tool = toolRegistry.get(call.name)
   const policy = toolRegistry.getExecutionPolicy(call.name, call.input, toolContextFor(state))
   const maxOutputChars = policy?.maxOutputChars ?? DEFAULT_TOOL_ERROR_MAX_CHARS
   const ensureRecord = (): void => {
     if (toolCallRepo.getById(toolRecordId)) return
     toolCallRepo.create({
       id: toolRecordId,
       run_id: state.runId,
       step: state.step,
       name: call.name,
       input_json: JSON.stringify(call.input),
       ok: false,
     })
   }
   const fail = (
     errorCode: string,
     message: string,
     countedFailure = true,
   ): { message: ToolMessage; ok: false; countedFailure: boolean } => {
     ensureRecord()
     toolCallRepo.update(toolRecordId, {
       ok: false,
       error_code: errorCode,
       output_preview: truncateOutput(message, maxOutputChars),
       latency_ms: Date.now() - started,
     })
     emit({
       type: 'tool.finished',
       callId: call.id,
       name: call.name,
       ok: false,
       latencyMs: Date.now() - started,
       error: message,
     })
     return {
       message: new ToolMessage({
         id: `tool-message:${state.runId}:${call.id}`,
         tool_call_id: call.id,
         content: `工具执行失败：${message}`,
         status: 'error',
       }),
       ok: false,
       countedFailure,
     }
   }
   if (call.decision === 'rejected' || call.decision === 'timeout') {
     return fail(
       call.decision,
       call.reason ?? (call.decision === 'rejected' ? '用户拒绝了此操作' : '审批超时'),
       false,
     )
   }
   if (!tool) return fail('not_found', `未注册工具：${call.name}`)
   if (!toolRegistry.isEnabled(call.name)) {
     return fail('disabled', `工具已停用：${call.name}`)
   }
   let input: unknown
   try {
     input = tool.validate(call.input)
   } catch (error) {
     return fail('validation', error instanceof Error ? error.message : String(error))
   }
   ensureRecord()
   emit({
     type: 'tool.started',
     callId: call.id,
     name: call.name,
     category: policy?.category ?? 'other',
     input,
   })
   trace?.toolCall({
     callId: call.id,
     name: call.name,
     riskLevel: policy?.riskLevel ?? 'safe',
     args: input,
   })
   try {
     const output = await tool.execute(input, signal, toolContextFor(state))
     const rendered = truncateOutput(
       renderToolOutput(output, tool.renderForModel as ((value: never) => string) | undefined),
       maxOutputChars,
     )
     let outputRef: string | undefined
     if (rendered.length >= maxOutputChars) {
       outputRef = `tool-output:${state.runId}:${call.id}`
       toolCallRepo.storeOutput(outputRef, rendered)
     }
     toolCallRepo.update(toolRecordId, {
       ok: true,
       output_preview: rendered,
       output_ref: outputRef,
       latency_ms: Date.now() - started,
     })
     trace?.toolResult({
       callId: call.id,
       name: call.name,
       ok: true,
       latencyMs: Date.now() - started,
       output,
     })
     emit({ type: 'tool.output', callId: call.id, name: call.name, output: rendered })
     emit({
       type: 'tool.finished',
       callId: call.id,
       name: call.name,
       ok: true,
       latencyMs: Date.now() - started,
     })
     return {
       message: new ToolMessage({
         id: `tool-message:${state.runId}:${call.id}`,
         tool_call_id: call.id,
         content: rendered,
         status: 'success',
       }),
       ok: true,
       countedFailure: false,
     }
   } catch (error) {
     const message = signal.aborted
       ? '操作已取消'
       : error instanceof Error
         ? error.message
         : String(error)
     trace?.toolResult({
       callId: call.id,
       name: call.name,
       ok: false,
       latencyMs: Date.now() - started,
       errorCode: signal.aborted ? 'cancelled' : 'execution_error',
       message,
     })
     return fail(signal.aborted ? 'cancelled' : 'execution', message)
   }
 }
 const runBatch = async (
   state: AgentStateValue,
   calls: PendingToolCall[],
 ): Promise<Array<{ message: ToolMessage; ok: boolean; countedFailure: boolean }>> => {
   const results: Array<{ message: ToolMessage; ok: boolean; countedFailure: boolean }> = []
   let index = 0
   while (index < calls.length) {
     const call = calls[index]
     const policy = toolRegistry.getExecutionPolicy(call.name, call.input, toolContextFor(state))
     if (!policy?.concurrencySafe) {
       results.push(await executeOne(state, call))
       index += 1
       continue
     }
     const batch: PendingToolCall[] = []
     while (index < calls.length) {
       const candidate = calls[index]
       const candidatePolicy = toolRegistry.getExecutionPolicy(
         candidate.name,
         candidate.input,
         toolContextFor(state),
       )
       if (!candidatePolicy?.concurrencySafe) break
       batch.push(candidate)
       index += 1
     }
     results.push(...(await Promise.all(batch.map((item) => executeOne(state, item)))))
   }
   return results
 }
 const tools = async (state: AgentStateValue): Promise<AgentStateUpdate> =>
   span('tools', state, async () => {
     const results = await runBatch(state, state.pendingToolCalls)
     let failureCount = state.failureCount
     let stopReason = state.stopReason
     for (const result of results) {
       if (!result.countedFailure) continue
       failureCount = result.ok ? 0 : failureCount + 1
       if (failureCount >= state.guardConfig.consecutiveFailureLimit) {
         stopReason = 'consecutive_failures'
       }
     }
     return {
       messages: results.map((result) => result.message),
       pendingToolCalls: [],
       failureCount,
       stopReason,
     }
   })
 const finalize = async (state: AgentStateValue): Promise<AgentStateUpdate> =>
   span('finalize', state, () => ({
     pendingToolCalls: [],
     stopReason: state.stopReason ?? 'completed',
   }))
 return new StateGraph(AgentState)
   .addNode('prepare', prepare)
   .addNode('guard', guard)
   .addNode('agent', agent)
   .addNode('approve', approve)
   .addNode('tools', tools)
   .addNode('finalize', finalize)
   .addEdge(START, 'prepare')
   .addEdge('prepare', 'guard')
   .addConditionalEdges('guard', (state) =>
     state.stopReason ? 'finalize' : 'agent',
   )
   .addEdge('agent', 'approve')
   .addConditionalEdges('approve', (state) =>
     state.pendingToolCalls.length > 0 ? 'tools' : 'finalize',
   )
   .addEdge('tools', 'guard')
   .addEdge('finalize', END)
   .compile({ checkpointer })
}
export function createResumeCommand(decisions: ApprovalDecisionInput[]): Command {
 return new Command({ resume: { decisions } })
}
export function initialAgentState(input: AgentGraphInput): typeof AgentState.State {
 return {
   messages: input.messages,
   runId: input.runId,
   threadId: input.threadId,
   workspaceId: input.workspaceId,
   packageId: input.packageId,
   profile: input.profile,
   permissionMode: input.permissionMode,
   todos: input.todos,
   step: 0,
   usage: { ...EMPTY_TOKEN_USAGE },
   stopReason: null,
   pendingToolCalls: [],
   failureCount: 0,
   callHistory: [],
   compactedSummary: '',
   guardConfig: input.guard,
 }
}
