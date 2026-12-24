import { SqliteSaver } from '@langchain/langgraph-checkpoint-sqlite'
import type Database from 'better-sqlite3'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const ipcMainMock = vi.hoisted(() => ({
  handle: vi.fn(),
  removeHandler: vi.fn(),
}))

vi.mock('electron', () => ({
  app: {},
  ipcMain: ipcMainMock,
}))

import { resetDatabaseForTest } from '../db/database'
import {
  initializeAgentController,
  requireAgentApprovalResponseInput,
  requireAgentResumeInput,
  requireAgentStartInput,
  requireAgentThreadList,
  requireApprovalDecisionInput,
  requireCreateAgentThreadInput,
  requireUpdateAgentThreadInput,
} from './agentController'

describe('agentController validation', () => {
  let db: Database.Database

  beforeEach(() => {
    db = resetDatabaseForTest()
    ipcMainMock.handle.mockClear()
    ipcMainMock.removeHandler.mockClear()
  })

  it('normalizes valid thread creation input', () => {
    expect(
      requireCreateAgentThreadInput({
        id: ' thread-1 ',
        workspaceId: ' workspace-1 ',
        profile: 'assistant',
        packageId: null,
        parentThreadId: null,
        title: ' 新会话 ',
        permissionMode: 'accept_edits',
        model: ' deepseek-chat ',
      }),
    ).toEqual({
      id: 'thread-1',
      workspaceId: 'workspace-1',
      profile: 'assistant',
      packageId: null,
      parentThreadId: null,
      title: '新会话',
      permissionMode: 'accept_edits',
      model: 'deepseek-chat',
    })
  })

  it('rejects malformed thread creation input', () => {
    expect(() => requireCreateAgentThreadInput(null)).not.toThrow()
    expect(() => requireCreateAgentThreadInput([])).toThrow('格式无效')
    expect(() => requireCreateAgentThreadInput({ unexpected: true })).toThrow(
      '未知字段',
    )
    expect(() => requireCreateAgentThreadInput({ profile: 'unknown' })).toThrow(
      'Agent profile',
    )
    expect(() => requireCreateAgentThreadInput({ id: 'x'.repeat(129) })).toThrow(
      '长度不能超过 128',
    )
    expect(() => requireCreateAgentThreadInput({ title: '   ' })).toThrow(
      '不能为空',
    )
    expect(() =>
      requireCreateAgentThreadInput(Object.assign(new Date(), {})),
    ).toThrow('格式无效')
  })

  it('validates thread list and requires a real update field', () => {
    expect(requireAgentThreadList(undefined)).toBe(false)
    expect(requireAgentThreadList({ includeArchived: true })).toBe(true)
    expect(() => requireAgentThreadList('yes')).toThrow('格式无效')
    expect(() => requireAgentThreadList({ includeArchived: 1 })).toThrow(
      '必须是布尔值',
    )

    expect(
      requireUpdateAgentThreadInput({
        title: null,
        permissionMode: 'plan',
        model: 'model-1',
        archived: true,
      }),
    ).toEqual({
      title: null,
      permissionMode: 'plan',
      model: 'model-1',
      archived: true,
    })
    expect(() => requireUpdateAgentThreadInput({})).toThrow(
      '至少需要一个可更新字段',
    )
    expect(() =>
      requireUpdateAgentThreadInput({ archived: 'true' }),
    ).toThrow('必须是布尔值')
  })

  it('normalizes valid run start input', () => {
    expect(
      requireAgentStartInput({
        threadId: ' thread-1 ',
        text: ' 请执行任务 ',
        permissionMode: 'bypass_permissions',
        maxSteps: 100,
        tokenBudget: 2_000_000,
      }),
    ).toEqual({
      threadId: 'thread-1',
      text: '请执行任务',
      permissionMode: 'bypass_permissions',
      maxSteps: 100,
      tokenBudget: 2_000_000,
    })
  })

  it('rejects invalid run text and numeric limits', () => {
    expect(() =>
      requireAgentStartInput({ threadId: 'thread-1', text: '   ' }),
    ).toThrow('不能为空')
    expect(() =>
      requireAgentStartInput({ threadId: 'thread-1', text: 'x'.repeat(200_001) }),
    ).toThrow('长度不能超过 200000')
    expect(() =>
      requireAgentStartInput({ threadId: 'thread-1', text: 'task', maxSteps: 0 }),
    ).toThrow('必须是 1-100 的整数')
    expect(() =>
      requireAgentStartInput({ threadId: 'thread-1', text: 'task', maxSteps: 1.5 }),
    ).toThrow('必须是 1-100 的整数')
    expect(() =>
      requireAgentStartInput({
        threadId: 'thread-1',
        text: 'task',
        tokenBudget: 2_000_001,
      }),
    ).toThrow('必须是 1-2000000 的整数')
    expect(() =>
      requireAgentStartInput({
        threadId: 'thread-1',
        text: 'task',
        permissionMode: 'root',
      }),
    ).toThrow('权限模式')
  })

  it('validates approval decisions and preserves reason whitespace', () => {
    expect(
      requireApprovalDecisionInput({
        approvalId: ' approval-1 ',
        toolCallId: ' call-1 ',
        decision: 'approved',
        scope: 'session',
        reason: ' 用户确认\n',
      }),
    ).toEqual({
      approvalId: 'approval-1',
      toolCallId: 'call-1',
      decision: 'approved',
      scope: 'session',
      reason: ' 用户确认\n',
    })
    expect(() =>
      requireApprovalDecisionInput({ approvalId: 'approval-1' }),
    ).toThrow('审批结果')
    expect(() =>
      requireApprovalDecisionInput({
        approvalId: 'approval-1',
        decision: 'approved',
        reason: 'x'.repeat(4_001),
      }),
    ).toThrow('长度不能超过 4000')
  })

  it('rejects oversized and duplicate resume decisions', () => {
    const decision = (index: number) => ({
      approvalId: `approval-${index}`,
      decision: 'approved',
    })
    expect(() =>
      requireAgentResumeInput({
        runId: 'run-1',
        decisions: Array.from({ length: 51 }, (_, index) => decision(index)),
      }),
    ).toThrow('最多包含 50 项')
    expect(() =>
      requireAgentResumeInput({
        runId: 'run-1',
        decisions: [decision(1), decision(1)],
      }),
    ).toThrow('包含重复审批标识')
    expect(() =>
      requireAgentResumeInput({ runId: 'run-1', decisions: [] }),
    ).toThrow('不能为空')
  })

  it('validates approval response envelopes and rejects unknown fields', () => {
    expect(
      requireAgentApprovalResponseInput({
        runId: 'run-1',
        decision: { approvalId: 'approval-1', decision: 'rejected' },
      }),
    ).toEqual({
      runId: 'run-1',
      decision: { approvalId: 'approval-1', decision: 'rejected' },
    })
    expect(() =>
      requireAgentApprovalResponseInput({
        decision: { approvalId: 'approval-1', decision: 'rejected' },
        extra: true,
      }),
    ).toThrow('未知字段')
  })

  it('registers all IPC handlers and removes them on dispose', async () => {
    const controller = await initializeAgentController({
      db,
      checkpointer: new SqliteSaver(db),
      traceStore: null,
      getProviderConfig: () => null,
    })

    const expectedChannels = [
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
    ]
    expect(ipcMainMock.handle.mock.calls.map(([channel]) => channel)).toEqual(
      expectedChannels,
    )

    controller.dispose()
    controller.dispose()
    expect(ipcMainMock.removeHandler.mock.calls.map(([channel]) => channel)).toEqual(
      expectedChannels,
    )
  })
})
