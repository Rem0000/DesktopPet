/**
 * Repository 集成测试
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { resetDatabaseForTest } from '../database';
import { ThreadRepo, MessageRepo, RunRepo, ToolCallRepo, MemoryRepo } from './index';
import type Database from 'better-sqlite3';

describe('Repositories integration', () => {
  let db: Database.Database;
  let threadRepo: ThreadRepo;
  let messageRepo: MessageRepo;
  let runRepo: RunRepo;
  let toolCallRepo: ToolCallRepo;
  let memoryRepo: MemoryRepo;

  beforeEach(() => {
    db = resetDatabaseForTest();
    threadRepo = new ThreadRepo(db);
    messageRepo = new MessageRepo(db);
    runRepo = new RunRepo(db);
    toolCallRepo = new ToolCallRepo(db);
    memoryRepo = new MemoryRepo(db);
  });

  describe('ThreadRepo', () => {
    it('should create and retrieve thread', () => {
      const thread = threadRepo.create({
        id: 'thread-1',
        profile: 'assistant',
        title: 'Test Thread'
      });

      expect(thread.id).toBe('thread-1');
      expect(thread.profile).toBe('assistant');
      expect(thread.title).toBe('Test Thread');
      expect(thread.archived).toBe(0);

      const retrieved = threadRepo.getById('thread-1');
      expect(retrieved).toEqual(thread);
    });

    it('should list threads with filters', () => {
      threadRepo.create({ id: 'thread-1', profile: 'assistant' });
      threadRepo.create({ id: 'thread-2', profile: 'companion' });

      // workspace_id 需要先创建 workspace（外键约束）
      // 暂时不传 workspace_id 进行测试
      threadRepo.create({ id: 'thread-3', profile: 'assistant' });

      const all = threadRepo.list();
      expect(all).toHaveLength(3);

      const assistants = threadRepo.list({ profile: 'assistant' });
      expect(assistants).toHaveLength(2);
    });

    it('should archive and unarchive thread', () => {
      threadRepo.create({ id: 'thread-1', profile: 'assistant' });

      threadRepo.archive('thread-1');
      const archived = threadRepo.getById('thread-1');
      expect(archived?.archived).toBe(1);

      threadRepo.unarchive('thread-1');
      const unarchived = threadRepo.getById('thread-1');
      expect(unarchived?.archived).toBe(0);
    });
  });

  describe('MessageRepo', () => {
    beforeEach(() => {
      threadRepo.create({ id: 'thread-1', profile: 'assistant' });
    });

    it('should create and retrieve message', () => {
      const message = messageRepo.create({
        id: 'msg-1',
        thread_id: 'thread-1',
        role: 'user',
        content: 'Hello'
      });

      expect(message.id).toBe('msg-1');
      expect(message.thread_id).toBe('thread-1');
      expect(message.role).toBe('user');
      expect(message.content).toBe('Hello');
    });

    it('should get messages by thread', () => {
      messageRepo.create({ id: 'msg-1', thread_id: 'thread-1', role: 'user', content: 'Hello' });
      messageRepo.create({ id: 'msg-2', thread_id: 'thread-1', role: 'assistant', content: 'Hi' });

      const messages = messageRepo.getByThreadId('thread-1');
      expect(messages).toHaveLength(2);
    });

    it('should cascade delete messages when thread is deleted', () => {
      messageRepo.create({ id: 'msg-1', thread_id: 'thread-1', role: 'user', content: 'Hello' });

      threadRepo.delete('thread-1');

      const message = messageRepo.getById('msg-1');
      expect(message).toBeUndefined();
    });
  });

  describe('RunRepo', () => {
    beforeEach(() => {
      threadRepo.create({ id: 'thread-1', profile: 'assistant' });
    });

    it('should create and retrieve run', () => {
      const run = runRepo.create({
        id: 'run-1',
        thread_id: 'thread-1',
        mode: 'foreground'
      });

      expect(run.id).toBe('run-1');
      expect(run.thread_id).toBe('thread-1');
      expect(run.status).toBe('running');
      expect(run.steps).toBe(0);
    });

    it('should increment stats', () => {
      runRepo.create({ id: 'run-1', thread_id: 'thread-1' });

      runRepo.incrementStats('run-1', 100, 50, 1);

      const run = runRepo.getById('run-1');
      expect(run?.input_tokens).toBe(100);
      expect(run?.output_tokens).toBe(50);
      expect(run?.steps).toBe(1);
    });

    it('should complete run', () => {
      runRepo.create({ id: 'run-1', thread_id: 'thread-1' });

      runRepo.complete('run-1', 'max_steps');

      const run = runRepo.getById('run-1');
      expect(run?.status).toBe('completed');
      expect(run?.stop_reason).toBe('max_steps');
      expect(run?.ended_at).toBeDefined();
    });

    it('should get running runs', () => {
      runRepo.create({ id: 'run-1', thread_id: 'thread-1', status: 'running' });
      runRepo.create({ id: 'run-2', thread_id: 'thread-1', status: 'running' });
      runRepo.create({ id: 'run-3', thread_id: 'thread-1', status: 'completed' });

      const running = runRepo.getRunning();
      expect(running).toHaveLength(2);
    });
  });

  describe('ToolCallRepo', () => {
    beforeEach(() => {
      threadRepo.create({ id: 'thread-1', profile: 'assistant' });
      runRepo.create({ id: 'run-1', thread_id: 'thread-1' });
    });

    it('should create and retrieve tool call', () => {
      const toolCall = toolCallRepo.create({
        id: 'tc-1',
        run_id: 'run-1',
        step: 1,
        name: 'search_knowledge',
        input_json: JSON.stringify({ query: 'test' }),
        ok: true,
        latency_ms: 100
      });

      expect(toolCall.id).toBe('tc-1');
      expect(toolCall.name).toBe('search_knowledge');
      expect(toolCall.ok).toBe(1);
    });

    it('should store and retrieve large output', () => {
      const largeOutput = 'A'.repeat(10000);
      const ref = 'output-1';

      toolCallRepo.storeOutput(ref, largeOutput);

      const retrieved = toolCallRepo.getOutput(ref);
      expect(retrieved?.toString('utf-8')).toBe(largeOutput);
    });

    it('should get tool usage stats', () => {
      toolCallRepo.create({ id: 'tc-1', run_id: 'run-1', step: 1, name: 'tool_a', input_json: '{}', ok: true });
      toolCallRepo.create({ id: 'tc-2', run_id: 'run-1', step: 2, name: 'tool_a', input_json: '{}', ok: true });
      toolCallRepo.create({ id: 'tc-3', run_id: 'run-1', step: 3, name: 'tool_b', input_json: '{}', ok: false });

      const stats = toolCallRepo.getToolUsageStats({ run_id: 'run-1' });

      expect(stats).toHaveLength(2);
      expect(stats[0].name).toBe('tool_a');
      expect(stats[0].count).toBe(2);
      expect(stats[0].success_rate).toBe(1);

      expect(stats[1].name).toBe('tool_b');
      expect(stats[1].count).toBe(1);
      expect(stats[1].success_rate).toBe(0);
    });
  });

  describe('MemoryRepo', () => {
    it('should create and retrieve memory', () => {
      const memory = memoryRepo.create({
        id: 'mem-1',
        type: 'profile',
        content: 'User likes cats',
        importance: 8
      });

      expect(memory.id).toBe('mem-1');
      expect(memory.type).toBe('profile');
      expect(memory.content).toBe('User likes cats');
      expect(memory.importance).toBe(8);
    });

    it('should list memories by type', () => {
      memoryRepo.create({ id: 'mem-1', type: 'profile', content: 'A' });
      memoryRepo.create({ id: 'mem-2', type: 'fact', content: 'B' });
      memoryRepo.create({ id: 'mem-3', type: 'fact', content: 'C' });

      const facts = memoryRepo.list({ type: 'fact' });
      expect(facts).toHaveLength(2);
    });

    it('should find by content for deduplication', () => {
      memoryRepo.create({ id: 'mem-1', type: 'fact', content: 'Duplicate content' });

      const found = memoryRepo.findByContent('Duplicate content', 'fact');
      expect(found?.id).toBe('mem-1');

      const notFound = memoryRepo.findByContent('Other content');
      expect(notFound).toBeUndefined();
    });

    it('should get global profile', () => {
      memoryRepo.create({ id: 'mem-1', type: 'profile', content: 'Global', scope: 'global' });
      memoryRepo.create({ id: 'mem-2', type: 'profile', content: 'Workspace', scope: 'workspace:ws-1' });
      memoryRepo.create({ id: 'mem-3', type: 'fact', content: 'Fact', scope: 'global' });

      const profiles = memoryRepo.getGlobalProfile();
      expect(profiles).toHaveLength(1);
      expect(profiles[0].id).toBe('mem-1');
    });
  });
});
