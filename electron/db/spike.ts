/**
 * P0 冒烟测试脚本：验证 SQLite + sqlite-vec + FTS5 + LangGraph checkpoint 在 Electron 37 + 打包环境下可行
 *
 * 运行方式：
 *   开发环境：SPIKE_SQLITE=1 npm run dev
 *   打包验证：在 release/win-unpacked/*.exe 启动前设置 SPIKE_SQLITE=1
 */

import Database from 'better-sqlite3';
import * as sqliteVec from 'sqlite-vec';
import { SqliteSaver } from '@langchain/langgraph-checkpoint-sqlite';
import { StateGraph, Annotation } from '@langchain/langgraph';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';

interface SpikeResult {
  step: string;
  success: boolean;
  duration: number;
  message: string;
  details?: any;
}

const results: SpikeResult[] = [];

function logResult(step: string, success: boolean, duration: number, message: string, details?: any) {
  results.push({ step, success, duration, message, details });
  const status = success ? '✅' : '❌';
  console.log(`${status} [${step}] ${message} (${duration}ms)`);
  if (details) {
    console.log('   详情:', JSON.stringify(details, null, 2));
  }
}

/**
 * 1. 基础 SQLite 操作：WAL、事务、读写
 */
async function testBasicSqlite(dbPath: string): Promise<void> {
  const start = Date.now();
  try {
    const db = new Database(dbPath);

    // 开启 WAL 模式
    db.pragma('journal_mode = WAL');
    const journalMode = db.pragma('journal_mode', { simple: true });

    // 创建测试表
    db.exec(`
      CREATE TABLE IF NOT EXISTS spike_test (
        id INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        value REAL,
        created_at INTEGER NOT NULL
      );
    `);

    // 事务写入
    const insert = db.prepare('INSERT INTO spike_test (name, value, created_at) VALUES (?, ?, ?)');
    const insertMany = db.transaction((records: Array<[string, number, number]>) => {
      for (const record of records) {
        insert.run(...record);
      }
    });

    const testRecords: Array<[string, number, number]> = [];
    for (let i = 0; i < 1000; i++) {
      testRecords.push([`item_${i}`, Math.random() * 100, Date.now()]);
    }
    insertMany(testRecords);

    // 读取验证
    const count = db.prepare('SELECT COUNT(*) as cnt FROM spike_test').get() as { cnt: number };

    db.close();

    logResult('基础SQLite', true, Date.now() - start, `WAL=${journalMode}, 写入并读取 ${count.cnt} 条记录`, { journalMode, recordCount: count.cnt });
  } catch (error) {
    logResult('基础SQLite', false, Date.now() - start, `失败: ${error instanceof Error ? error.message : String(error)}`);
    throw error;
  }
}

/**
 * 2. sqlite-vec：向量插入与检索
 */
async function testSqliteVec(dbPath: string): Promise<void> {
  const start = Date.now();
  try {
    const db = new Database(dbPath);

    // 加载 sqlite-vec 扩展
    sqliteVec.load(db);

    // 创建向量表（512 维）
    db.exec(`
      CREATE VIRTUAL TABLE IF NOT EXISTS vec_spike USING vec0(
        embedding FLOAT[512]
      );
    `);

    // 插入 10,000 条 512 维向量
    const insertVec = db.prepare('INSERT INTO vec_spike (embedding) VALUES (?)');
    const insertStart = Date.now();

    for (let i = 0; i < 10000; i++) {
      const vec = new Float32Array(512);
      for (let j = 0; j < 512; j++) {
        vec[j] = Math.random();
      }
      insertVec.run(Buffer.from(vec.buffer));
    }
    const insertDuration = Date.now() - insertStart;

    // 执行 top-10 检索（10 次取平均）
    const queryVec = new Float32Array(512);
    for (let j = 0; j < 512; j++) {
      queryVec[j] = Math.random();
    }

    const queryStmt = db.prepare(`
      SELECT rowid, distance
      FROM vec_spike
      WHERE embedding MATCH ?
      ORDER BY distance
      LIMIT 10
    `);

    const latencies: number[] = [];
    for (let i = 0; i < 10; i++) {
      const qStart = Date.now();
      queryStmt.all(Buffer.from(queryVec.buffer)); // 执行查询，不需要使用结果
      latencies.push(Date.now() - qStart);
    }

    latencies.sort((a, b) => a - b);
    const p50 = latencies[Math.floor(latencies.length * 0.5)];
    const p95 = latencies[Math.floor(latencies.length * 0.95)];

    db.close();

    logResult('sqlite-vec', true, Date.now() - start, `插入 10k 向量，top-10 查询 P50=${p50}ms P95=${p95}ms`, {
      insertDuration,
      queryLatencies: { p50, p95, samples: latencies.length }
    });
  } catch (error) {
    logResult('sqlite-vec', false, Date.now() - start, `失败: ${error instanceof Error ? error.message : String(error)}`);
    throw error;
  }
}

/**
 * 3. FTS5：中文分词与 BM25 检索
 */
async function testFts5(dbPath: string): Promise<void> {
  const start = Date.now();
  try {
    const db = new Database(dbPath);

    // 使用 trigram tokenizer（SQLite 内置，适合 CJK）
    db.exec(`
      CREATE VIRTUAL TABLE IF NOT EXISTS fts_spike USING fts5(
        title,
        content,
        tokenize='trigram'
      );
    `);

    // 插入中文测试文档
    const insert = db.prepare('INSERT INTO fts_spike (title, content) VALUES (?, ?)');
    const docs = [
      ['桌面宠物开发', '使用 Electron 和 React 开发 Windows 桌面宠物应用，支持 Live2D 模型渲染'],
      ['SQLite 数据库', 'SQLite 是轻量级嵌入式数据库，支持 WAL 模式和全文检索'],
      ['向量检索技术', '向量数据库用于语义检索，常见的算法包括 HNSW 和 IVF'],
      ['LangGraph 框架', 'LangGraph 是 LangChain 的图执行引擎，支持状态持久化和中断恢复'],
      ['自然语言处理', 'NLP 技术包括分词、词性标注、命名实体识别等基础任务']
    ];

    for (const [title, content] of docs) {
      insert.run(title, content);
    }

    // BM25 检索
    const query = db.prepare(`
      SELECT title, content, rank
      FROM fts_spike
      WHERE fts_spike MATCH ?
      ORDER BY rank
      LIMIT 3
    `);

    const searchResults = query.all('数据库 检索') as Array<{ title: string; content: string; rank: number }>;

    db.close();

    logResult('FTS5中文检索', true, Date.now() - start, `插入 ${docs.length} 个中文文档，检索到 ${searchResults.length} 条结果`, {
      searchQuery: '数据库 检索',
      topResults: searchResults.map(r => r.title)
    });
  } catch (error) {
    logResult('FTS5中文检索', false, Date.now() - start, `失败: ${error instanceof Error ? error.message : String(error)}`);
    throw error;
  }
}

/**
 * 4. LangGraph checkpoint：interrupt + resume
 */
async function testLangGraphCheckpoint(dbPath: string): Promise<void> {
  const start = Date.now();
  try {
    // 创建 checkpoint saver
    const checkpointer = SqliteSaver.fromConnString(dbPath);
    // @ts-expect-error setup() is protected but required for initialization
    await checkpointer.setup();

    // 定义状态
    const GraphState = Annotation.Root({
      count: Annotation<number>,
      steps: Annotation<string[]>({
        reducer: (current, update) => [...current, ...update]
      })
    });

    // 构建图
    const graph = new StateGraph(GraphState)
      .addNode('step1', (state) => {
        return { count: state.count + 1, steps: ['step1'] };
      })
      .addNode('step2', (state) => {
        return { count: state.count + 10, steps: ['step2'] };
      })
      .addNode('step3', (state) => {
        return { count: state.count + 100, steps: ['step3'] };
      })
      .addEdge('__start__', 'step1')
      .addEdge('step1', 'step2')
      .addEdge('step2', 'step3')
      .addEdge('step3', '__end__');

    const compiledGraph = graph.compile({
      checkpointer,
      interruptBefore: ['step2'] // 在 step2 前中断
    });

    // 第一次运行：应该在 step2 前停止
    const threadId = 'spike-test-thread';
    const config = { configurable: { thread_id: threadId } };

    let result = await compiledGraph.invoke({ count: 0, steps: [] }, config);

    if (result.steps.length !== 1 || result.steps[0] !== 'step1') {
      throw new Error(`第一次运行应在 step1 后中断，实际: ${JSON.stringify(result)}`);
    }

    // 模拟进程重启：重新创建 checkpointer 和图
    const checkpointer2 = SqliteSaver.fromConnString(dbPath);
    const compiledGraph2 = graph.compile({ checkpointer: checkpointer2 });

    // 恢复运行
    result = await compiledGraph2.invoke(null, config);

    if (result.steps.length !== 3 || result.count !== 111) {
      throw new Error(`恢复后应执行完所有步骤，实际: ${JSON.stringify(result)}`);
    }

    logResult('LangGraph Checkpoint', true, Date.now() - start, 'interrupt + 模拟重启 + resume 成功', {
      firstRun: { count: 1, steps: ['step1'] },
      resumedRun: { count: 111, steps: ['step1', 'step2', 'step3'] }
    });
  } catch (error) {
    logResult('LangGraph Checkpoint', false, Date.now() - start, `失败: ${error instanceof Error ? error.message : String(error)}`);
    throw error;
  }
}

/**
 * 主入口
 */
export async function runSpike(): Promise<void> {
  console.log('\n========================================');
  console.log('P0 SQLite 冒烟测试开始');
  console.log('========================================\n');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spike-sqlite-'));
  const dbPath = path.join(tmpDir, 'spike.db');

  console.log(`测试数据库路径: ${dbPath}\n`);

  try {
    await testBasicSqlite(dbPath);
    await testSqliteVec(dbPath);
    await testFts5(dbPath);
    await testLangGraphCheckpoint(dbPath);

    console.log('\n========================================');
    console.log('测试总结');
    console.log('========================================\n');

    const totalTests = results.length;
    const passedTests = results.filter(r => r.success).length;
    const totalDuration = results.reduce((sum, r) => sum + r.duration, 0);

    results.forEach(r => {
      const status = r.success ? '✅' : '❌';
      console.log(`${status} ${r.step}: ${r.message}`);
    });

    console.log(`\n通过: ${passedTests}/${totalTests}, 总耗时: ${totalDuration}ms`);

    if (passedTests === totalTests) {
      console.log('\n🎉 所有测试通过！SQLite 方案可行。');
    } else {
      console.error('\n⚠️  部分测试失败，需要调整方案。');
      process.exit(1);
    }
  } catch (error) {
    console.error('\n❌ 冒烟测试失败:', error);
    process.exit(1);
  } finally {
    // 清理测试数据库
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      console.log(`\n已清理测试数据: ${tmpDir}`);
    } catch (err) {
      console.warn(`清理失败: ${err}`);
    }
  }
}

// 如果设置了环境变量则自动运行
if (process.env.SPIKE_SQLITE === '1') {
  runSpike().catch(err => {
    console.error('Spike 运行失败:', err);
    process.exit(1);
  });
}
