/**
 * SQLite 数据库单例连接与生命周期管理
 *
 * - WAL 模式
 * - foreign_keys 强制约束
 * - busy_timeout 防止锁竞争
 * - 应用关闭时 checkpoint
 */

import Database from 'better-sqlite3';
import * as sqliteVec from 'sqlite-vec';
import fs from 'node:fs';
import path from 'node:path';
import { resolveDataRoot } from '../projectPaths';
import { runMigrations } from './migrations';

let dbInstance: Database.Database | null = null;

/**
 * 获取或创建数据库单例
 */
export function getDatabase(): Database.Database {
  if (dbInstance) {
    return dbInstance;
  }

  const dbPath = path.join(resolveDataRoot(), 'agent.db');
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });

  dbInstance = new Database(dbPath);

  // 加载 sqlite-vec 扩展（必须在创建虚拟表前加载）
  sqliteVec.load(dbInstance);

  // 开启 WAL 模式（write-ahead log）：读写并发性能更好
  dbInstance.pragma('journal_mode = WAL');

  // 强制外键约束
  dbInstance.pragma('foreign_keys = ON');

  // 等待锁超时 5 秒（防止多进程冲突）
  dbInstance.pragma('busy_timeout = 5000');

  // 运行迁移脚本
  runMigrations(dbInstance);

  console.log(`[Database] Connected to ${dbPath}, WAL mode enabled`);

  return dbInstance;
}

/**
 * 关闭数据库连接（应用退出时调用）
 */
export function closeDatabase(): void {
  if (dbInstance) {
    try {
      // Checkpoint WAL：将 WAL 文件合并回主数据库
      dbInstance.pragma('wal_checkpoint(TRUNCATE)');
      dbInstance.close();
      console.log('[Database] Closed with WAL checkpoint');
    } catch (error) {
      console.error('[Database] Error during close:', error);
    } finally {
      dbInstance = null;
    }
  }
}

/**
 * 执行事务（自动 rollback on error）
 */
export function transaction<T>(fn: (db: Database.Database) => T): T {
  const db = getDatabase();
  const txn = db.transaction(fn);
  return txn(db);
}

/**
 * 测试辅助：重置为内存数据库（仅用于单元测试）
 */
export function resetDatabaseForTest(): Database.Database {
  if (dbInstance) {
    dbInstance.close();
  }
  dbInstance = new Database(':memory:');

  // 加载 sqlite-vec 扩展
  sqliteVec.load(dbInstance);

  dbInstance.pragma('foreign_keys = ON');
  runMigrations(dbInstance);
  return dbInstance;
}
