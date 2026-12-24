import { ipcMain } from 'electron'
import type {
  AgentApprovalResponseInput,
  AgentEvent,
  AgentResumeInput,
  AgentStartInput,
  ApprovalDecisionInput,
  CreateAgentThreadInput,
  PermissionMode,
  UpdateAgentThreadInput,
} from '../../src/agent/contracts'
import { resolveDataSubpath } from '../projectPaths'
import { loadTraceConfig } from '../trace/traceConfig'
import { TraceStore } from '../trace/traceStore'
import { resolveTracePaths } from '../projectPaths'
import {
  AgentRunManager,
  type AgentRunManagerOptions,
} from './runManager'

const MAX_ID_CHARS = 128
const MAX_TITLE_CHARS = 500
const MAX_MESSAGE_CHARS = 200_000
const MAX_MODEL_CHARS = 200
const MAX_REASON_CHARS = 4_000
const MAX_DECISIONS = 50

const PERMISSION_MODES: PermissionMode[] = [
  'plan',
  'default',
  'accept_edits',
  'bypass_permissions',
]
const PROFILES = ['assistant', 'companion', 'subagent'] as const
const DECISIONS = ['approved', 'rejected', 'timeout'] as const
const SCOPES = ['once', 'session', 'always'] as const

const THREAD_CREATE_KEYS = new Set([
  'id',
  'workspaceId',
  'profile',
  'packageId',
  'parentThreadId',
  'title',
  'permissionMode',
  'model',
])
const THREAD_UPDATE_KEYS = new Set(['title', 'permissionMode', 'model', 'archived'])
const START_KEYS = new Set([
  'threadId',
  'text',
  'permissionMode',
  'maxSteps',
  'tokenBudget',
])
const DECISION_KEYS = new Set([
  'approvalId',
  'toolCallId',
  'decision',
  'scope',
  'reason',
])
const RESUME_KEYS = new Set(['runId', 'decisions'])
const APPROVAL_RESPONSE_KEYS = new Set(['runId', 'decision'])
const THREAD_LIST_KEYS = new Set(['includeArchived'])

type UnknownRecord = Record<string, unknown>

function invalid(label: string, detail?: string): never {
  throw new Error(detail ? `${label}${detail}` : `${label}无效`)
}

function requireObject(
  value: unknown,
  label: string,
  allowedKeys: ReadonlySet<string>,
): UnknownRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    invalid(label, '格式无效')
  }
  const prototype = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null) {
    invalid(label, '格式无效')
  }
  const record = value as UnknownRecord
  for (const key of Object.keys(record)) {
    if (!allowedKeys.has(key)) invalid(label, `包含未知字段：${key}`)
  }
  return record
}

function requireString(
  value: unknown,
  label: string,
  maxChars: number,
  options: { trim?: boolean; allowEmpty?: boolean } = {},
): string {
  if (typeof value !== 'string') invalid(label, '必须是字符串')
  const result = options.trim === false ? value : value.trim()
  if (!options.allowEmpty && result.length === 0) invalid(label, '不能为空')
  if (result.length > maxChars) invalid(label, `长度不能超过 ${maxChars}`)
  return result
}

function requireId(value: unknown, label: string): string {
  return requireString(value, label, MAX_ID_CHARS)
}

function optionalNullableString(
  record: UnknownRecord,
  key: string,
  label: string,
  maxChars: number,
): string | null | undefined {
  const value = record[key]
  if (value === undefined) return undefined
  if (value === null) return null
  return requireString(value, label, maxChars)
}

function optionalString(
  record: UnknownRecord,
  key: string,
  label: string,
  maxChars: number,
): string | undefined {
  const value = record[key]
  if (value === undefined) return undefined
  return requireString(value, label, maxChars)
}

function optionalBoolean(
  record: UnknownRecord,
  key: string,
  label: string,
): boolean | undefined {
  const value = record[key]
  if (value === undefined) return undefined
  if (typeof value !== 'boolean') invalid(label, '必须是布尔值')
  return value
}

function optionalEnum<T extends string>(
  record: UnknownRecord,
  key: string,
  label: string,
  allowed: readonly T[],
): T | undefined {
  const value = record[key]
  if (value === undefined) return undefined
  if (typeof value !== 'string' || !allowed.includes(value as T)) {
    invalid(label, `必须是 ${allowed.join(' / ')} 之一`)
  }
  return value as T
}

function optionalInteger(
  record: UnknownRecord,
  key: string,
  label: string,
  min: number,
  max: number,
): number | undefined {
  const value = record[key]
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    invalid(label, `必须是 ${min}-${max} 的整数`)
  }
  return value
}

export function requireAgentThreadList(value: unknown): boolean {
  if (value === undefined) return false
  const record = requireObject(value, '会话列表请求', THREAD_LIST_KEYS)
  return optionalBoolean(record, 'includeArchived', 'whether includeArchived') ?? false
}

export function requireCreateAgentThreadInput(value: unknown): CreateAgentThreadInput {
  const record = requireObject(value ?? {}, '创建 Agent 会话请求', THREAD_CREATE_KEYS)
  return {
    id: optionalString(record, 'id', '会话标识', MAX_ID_CHARS),
    workspaceId: optionalNullableString(record, 'workspaceId', 'workspace 标识', MAX_ID_CHARS),
    profile: optionalEnum(record, 'profile', 'Agent profile', PROFILES),
    packageId: optionalNullableString(record, 'packageId', '模型包标识', MAX_ID_CHARS),
    parentThreadId: optionalNullableString(
      record,
      'parentThreadId',
      '父会话标识',
      MAX_ID_CHARS,
    ),
    title: optionalNullableString(record, 'title', '会话标题', MAX_TITLE_CHARS),
    permissionMode: optionalEnum(
      record,
      'permissionMode',
      '权限模式',
      PERMISSION_MODES,
    ),
    model: optionalNullableString(record, 'model', '模型名称', MAX_MODEL_CHARS),
  }
}

export function requireUpdateAgentThreadInput(value: unknown): UpdateAgentThreadInput {
  const record = requireObject(value, '更新 Agent 会话请求', THREAD_UPDATE_KEYS)
  const result: UpdateAgentThreadInput = {
    title: optionalNullableString(record, 'title', '会话标题', MAX_TITLE_CHARS),
    permissionMode: optionalEnum(
      record,
      'permissionMode',
      '权限模式',
      PERMISSION_MODES,
    ),
    model: optionalNullableString(record, 'model', '模型名称', MAX_MODEL_CHARS),
    archived: optionalBoolean(record, 'archived', '归档状态'),
  }
  if (Object.values(result).every((item) => item === undefined)) {
    invalid('更新 Agent 会话请求', '至少需要一个可更新字段')
  }
  return result
}

export function requireAgentStartInput(value: unknown): AgentStartInput {
  const record = requireObject(value, '启动 Agent 请求', START_KEYS)
  return {
    threadId: requireId(record.threadId, '会话标识'),
    text: requireString(record.text, '消息内容', MAX_MESSAGE_CHARS),
    permissionMode: optionalEnum(
      record,
      'permissionMode',
      '权限模式',
      PERMISSION_MODES,
    ),
    maxSteps: optionalInteger(record, 'maxSteps', 'maxSteps', 1, 100),
    tokenBudget: optionalInteger(
      record,
      'tokenBudget',
      'tokenBudget',
      1,
      2_000_000,
    ),
  }
}

export function requireApprovalDecisionInput(value: unknown): ApprovalDecisionInput {
  const record = requireObject(value, '审批决定', DECISION_KEYS)
  const decision = optionalEnum(record, 'decision', '审批结果', DECISIONS)
  if (!decision) invalid('审批结果', '不能为空')
  return {
    approvalId: requireId(record.approvalId, '审批标识'),
    toolCallId:
      record.toolCallId === undefined
        ? undefined
        : requireId(record.toolCallId, '工具调用标识'),
    decision,
    scope: optionalEnum(record, 'scope', '审批范围', SCOPES),
    reason:
      record.reason === undefined
        ? undefined
        : requireString(record.reason, '审批说明', MAX_REASON_CHARS, {
            trim: false,
            allowEmpty: true,
          }),
  }
}

export function requireAgentResumeInput(value: unknown): AgentResumeInput {
  const record = requireObject(value, '恢复 Agent 请求', RESUME_KEYS)
  if (!Array.isArray(record.decisions)) invalid('审批决定列表', '必须是数组')
  if (record.decisions.length === 0) invalid('审批决定列表', '不能为空')
  if (record.decisions.length > MAX_DECISIONS) {
    invalid('审批决定列表', `最多包含 ${MAX_DECISIONS} 项`)
  }
  const decisions = record.decisions.map(requireApprovalDecisionInput)
  const approvalIds = new Set<string>()
  for (const decision of decisions) {
    if (approvalIds.has(decision.approvalId)) {
      invalid('审批决定列表', `包含重复审批标识：${decision.approvalId}`)
    }
    approvalIds.add(decision.approvalId)
  }
  return {
    runId: requireId(record.runId, '运行标识'),
    decisions,
  }
}

export function requireAgentApprovalResponseInput(
  value: unknown,
): AgentApprovalResponseInput {
  const record = requireObject(value, '审批响应', APPROVAL_RESPONSE_KEYS)
  return {
    runId:
      record.runId === undefined ? undefined : requireId(record.runId, '运行标识'),
    decision: requireApprovalDecisionInput(record.decision),
  }
}

export type AgentControllerOptions = AgentRunManagerOptions & {
  /** 主进程事件广播；通常发送到所有存活的 BrowserWindow。 */
  broadcast?: (event: AgentEvent) => void
}

export type AgentControllerHandle = {
  runManager: AgentRunManager
  dispose: () => void
}

async function createDefaultTraceStore(): Promise<TraceStore> {
  const config = await loadTraceConfig(resolveDataSubpath('config'))
  return new TraceStore(resolveTracePaths(), config)
}

export async function initializeAgentController(
  options: AgentControllerOptions,
): Promise<AgentControllerHandle> {
  const traceStore =
    options.traceStore === undefined ? await createDefaultTraceStore() : options.traceStore
  const runManager = new AgentRunManager({
    ...options,
    traceStore,
    emit: (event) => {
      options.emit?.(event)
      options.broadcast?.(event)
    },
  })

  ipcMain.handle('agent:threads:list', (_event, raw: unknown) =>
    runManager.listThreads(requireAgentThreadList(raw)),
  )
  ipcMain.handle('agent:threads:create', (_event, raw: unknown) =>
    runManager.createThread(requireCreateAgentThreadInput(raw)),
  )
  ipcMain.handle('agent:threads:get', (_event, raw: unknown) =>
    runManager.getThread(requireId(raw, '会话标识')),
  )
  ipcMain.handle('agent:threads:update', (_event, rawId: unknown, raw: unknown) =>
    runManager.updateThread(
      requireId(rawId, '会话标识'),
      requireUpdateAgentThreadInput(raw),
    ),
  )
  ipcMain.handle('agent:threads:delete', (_event, raw: unknown) =>
    runManager.deleteThread(requireId(raw, '会话标识')),
  )
  ipcMain.handle('agent:run:start', (_event, raw: unknown) =>
    runManager.start(requireAgentStartInput(raw)),
  )
  ipcMain.handle('agent:run:cancel', (_event, raw: unknown) =>
    runManager.cancel(requireId(raw, '运行标识')),
  )
  ipcMain.handle('agent:run:resume', (_event, raw: unknown) =>
    runManager.resume(requireAgentResumeInput(raw)),
  )
  ipcMain.handle('agent:run:snapshot', (_event, raw: unknown) =>
    runManager.snapshot(requireId(raw, '运行标识')),
  )
  ipcMain.handle('agent:approval:respond', (_event, raw: unknown) =>
    runManager.respondApproval(requireAgentApprovalResponseInput(raw)),
  )

  let disposed = false
  return {
    runManager,
    dispose: () => {
      if (disposed) return
      disposed = true
      runManager.dispose()
      for (const channel of [
        'agent:threads:list',
        'agent:threads:create',
        'agent:threads:get',
        'agent:threads:update',
        'agent:threads:delete',
        'agent:run:start',
        'agent:run:cancel',
        'agent:run:resume',
        'agent:run:snapshot',
        'agent:approval:respond',
      ]) {
        ipcMain.removeHandler(channel)
      }
    },
  }
}
