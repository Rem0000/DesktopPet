import type { TokenUsage } from '../trace/contracts'

/** 新 Agent Core 的运行状态；与 SQLite runs.status 保持结构兼容。 */
export type RunStatus =
  | 'running'
  | 'waiting_approval'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'interrupted'

export type StopReason =
  | 'completed'
  | 'max_steps'
  | 'token_budget'
  | 'duplicate_tool_call'
  | 'consecutive_failures'
  | 'cancelled'
  | 'error'

export type PermissionMode =
  | 'plan'
  | 'default'
  | 'accept_edits'
  | 'bypass_permissions'

export type TodoStatus = 'pending' | 'in_progress' | 'completed' | 'cancelled'

export type TodoItem = {
  id: string
  threadId: string
  content: string
  status: TodoStatus
  order: number
  updatedAt: string
}

export type ApprovalPreview = {
  approvalId: string
  runId: string
  toolCallId: string
  toolName: string
  category: 'read' | 'search' | 'write' | 'execute' | 'memory' | 'other'
  riskLevel: 'safe' | 'confirm'
  summary: string
  input: unknown
  requestedAt: string
}

export type ApprovalDecisionInput = {
  approvalId: string
  toolCallId?: string
  decision: 'approved' | 'rejected' | 'timeout'
  scope?: 'once' | 'session' | 'always'
  reason?: string
}

export type AgentProfile = 'assistant' | 'companion' | 'subagent'

export type AgentThread = {
  id: string
  workspaceId: string | null
  profile: AgentProfile
  packageId: string | null
  parentThreadId: string | null
  title: string | null
  permissionMode: PermissionMode
  model: string | null
  createdAt: string
  updatedAt: string
  archived: boolean
}

export type CreateAgentThreadInput = {
  id?: string
  workspaceId?: string | null
  profile?: AgentProfile
  packageId?: string | null
  parentThreadId?: string | null
  title?: string | null
  permissionMode?: PermissionMode
  model?: string | null
}

export type UpdateAgentThreadInput = {
  title?: string | null
  permissionMode?: PermissionMode
  model?: string | null
  archived?: boolean
}

export type AgentStartInput = {
  threadId: string
  text: string
  permissionMode?: PermissionMode
  maxSteps?: number
  tokenBudget?: number
}

export type AgentResumeInput = {
  runId: string
  decisions: ApprovalDecisionInput[]
}

export type AgentApprovalResponseInput = {
  runId?: string
  decision: ApprovalDecisionInput
}

export type AgentStartResult = {
  runId: string
  threadId: string
  status: RunStatus
}

export type AgentMessage = {
  id: string
  threadId: string
  runId: string | null
  role: 'user' | 'assistant' | 'tool' | 'system'
  content: string
  createdAt: string
  status: string | null
}

export type AgentRunSnapshot = {
  runId: string
  threadId: string
  status: RunStatus
  stopReason: StopReason | null
  steps: number
  usage: TokenUsage
  startedAt: string
  endedAt: string | null
  error: string | null
  pendingApprovals: ApprovalPreview[]
  todos: TodoItem[]
  messages: AgentMessage[]
}

export type AgentGuardConfig = {
  maxSteps: number
  tokenBudget: number
  consecutiveFailureLimit: number
  duplicateCallLimit: number
}

export type AgentEventBase = {
  runId: string
  threadId: string
  at: string
}

export type AgentEvent = AgentEventBase &
  (
    | { type: 'run.started'; status: RunStatus; step: number }
    | { type: 'run.status'; status: RunStatus }
    | { type: 'run.resumed'; status: RunStatus }
    | { type: 'message.delta'; messageId: string; delta: string }
    | { type: 'reasoning.delta'; messageId: string; delta: string }
    | {
        type: 'tool.started'
        callId: string
        name: string
        category: ApprovalPreview['category']
        input: unknown
      }
    | {
        type: 'tool.output'
        callId: string
        name: string
        output: string
      }
    | {
        type: 'tool.finished'
        callId: string
        name: string
        ok: boolean
        latencyMs: number
        error?: string
      }
    | { type: 'approval.required'; approvals: ApprovalPreview[] }
    | { type: 'todos.updated'; todos: TodoItem[] }
    | { type: 'context.compacted'; summary: string }
    | { type: 'usage'; usage: TokenUsage; step: number }
    | {
        type: 'run.finished'
        status: RunStatus
        stopReason: StopReason
        usage: TokenUsage
        steps: number
        message?: string
      }
  )
