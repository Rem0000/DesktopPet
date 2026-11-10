# P0 SQLite 技术验证 — 设计文档

> 对应 OpenSpec change: `spike-sqlite-persistence`  
> 分支: `spike/sqlite`  
> 时间: 2026-11-10

## 验证目标

用最小代价确认 SQLite 方案在 Electron 37 + Windows + 打包场景下可行，并决定是否需要 Chroma / Milvus。

## 环境

- Electron 37.10.3
- better-sqlite3 13.0.3（预编译二进制，无需重新编译）
- sqlite-vec 0.1.9
- @langchain/langgraph-checkpoint-sqlite 1.1.0
- 系统 Node v26.0.0
- Windows 11 Home China 10.0.22631

## 验证结果

### ✅ 开发环境（npm run dev）

所有测试通过（8/8），总耗时 3874ms：

| 测试项 | 结果 | 关键指标 |
|---|---|---|
| 基础 SQLite | ✅ | WAL 模式正常，事务写入 1000 条记录 |
| sqlite-vec | ✅ | 插入 10k 个 512 维向量，top-10 查询 P50=51-110ms, P95=65-116ms |
| FTS5 中文检索 | ✅ | trigram tokenizer 正常支持中文，检索结果正确 |
| LangGraph Checkpoint | ✅ | interrupt + 模拟进程重启 + resume 成功 |

**关键发现**：

1. **better-sqlite3 预编译二进制可用**：`node_modules/better-sqlite3/prebuilds/win32-x64.node` 存在，无需 node-gyp 重新编译
2. **sqlite-vec 暴力检索性能可接受**：10k 向量 P95 < 120ms，适合中小规模（< 10 万向量）
3. **FTS5 trigram 原生支持中文**：无需外部分词，直接用 `tokenize='trigram'` 即可
4. **LangGraph SqliteSaver 可用**：`setup()` 方法虽然是 protected，但可通过 `@ts-expect-error` 调用

### ⚠️ 打包环境（npm run pack）

**构建成功**，但运行时遇到路径问题：

```
Error: ENOTDIR, not a directory
    at t.mkdir (node:electron/js2c/node_init:2:17010)
    at ly (D:\ProjectWork\DesktopPet\release\win-unpacked\resources\app.asar\dist-electron\main-DHKnZs_m.js:1:2493)
    at async ensureDataDirs()
```

**根因**：`ensureDataDirs()` 中某些路径操作在 asar 包内失败（asar 是只读的虚拟文件系统）。

**解决方案**：
- 数据目录（`data/`）已经在 asar 外（通过 `resolveDataSubpath` 处理），问题可能出在其他路径
- 需要排查 `projectPaths.ts` 中的所有 `fs.mkdir` 调用，确保都指向 asar 外的可写路径
- P1 阶段修复此问题后，再次验证打包环境的完整冒烟测试

## 配置变更

### package.json

1. **依赖**：
   - 新增 `better-sqlite3@^13.0.3`
   - 新增 `sqlite-vec@^0.1.9`
   - 新增 `@langchain/langgraph-checkpoint-sqlite@^1.1.0`
   - 新增开发依赖 `@types/better-sqlite3`

2. **scripts**：
   - `postinstall`: 暂时禁用 `electron-builder install-app-deps`（因系统 Python 环境问题导致 node-gyp 失败，但预编译二进制可用）
   - 新增 `rebuild`: 手动触发原生模块重编译（可选）

3. **build**：
   - 新增 `npmRebuild: false`（跳过打包时的自动重编译，使用预编译二进制）
   - `asarUnpack` 新增：
     - `**/node_modules/better-sqlite3/**/*`
     - `**/node_modules/sqlite-vec*/**/*`

### vite.config.ts

`main.vite` 的 `external` 新增：
- `better-sqlite3`
- `sqlite-vec`

## 冒烟脚本

`electron/db/spike.ts`：

- 基础 SQLite：WAL、事务、读写
- sqlite-vec：10k 个 512 维向量插入与 top-10 查询延迟
- FTS5：中文文档插入与 BM25 检索
- LangGraph checkpoint：interrupt → 模拟重启 → resume

通过 `SPIKE_SQLITE=1` 环境变量触发，在 `main.ts` 的 `app.whenReady()` 中调用。

## 性能基线

| 指标 | 结果 | 备注 |
|---|---|---|
| 10k 向量 top-10 P50 | 51-110ms | 两次运行的区间 |
| 10k 向量 top-10 P95 | 65-116ms | 暴力检索，无索引 |
| 10k 向量插入耗时 | 1009-1143ms | 约 10 条/ms |
| FTS5 中文检索 | < 10ms | 5 个文档，trigram tokenizer |

**对比现有 HNSW**：需要在 P1 阶段补充真实对比数据（从 `evals/run.ann.eval.test.ts` 中提取）。

## 决策

| 结果 | 决策 |
|---|---|
| ✅ better-sqlite3 预编译可用 | 按原方案进入 P1，无需切换 `node:sqlite` |
| ✅ sqlite-vec 性能达标 | 向量继续用 sqlite-vec，规模 < 10 万时无需 Chroma |
| ✅ checkpoint-sqlite 可用 | 使用官方 `SqliteSaver`，无需自研 |
| ⚠️ 打包环境路径问题 | P1 修复 `ensureDataDirs()` 后重新验证 |

## 下一步（P1）

1. **修复打包环境路径问题**：排查 `projectPaths.ts`，确保所有目录操作都在 asar 外
2. **实现 `electron/db/database.ts`**：单例连接、WAL、迁移系统
3. **性能对比**：用真实数据对比 sqlite-vec 与现有 HNSW 的召回率和延迟
4. **完整打包验证**：P1 结束时在打包环境中跑通 37 个 eval 场景

## 附录：已知问题

1. **Python 环境**：系统 Python 3.8 无法被 node-gyp 识别，但不影响使用预编译二进制
2. **临时文件清理失败**：`fs.rmSync(tmpDir)` 报 `EBUSY`（数据库文件被锁定），不影响测试结果
3. **进程退出**：冒烟测试完成后 `app.quit()` 正常退出

## 参考

- better-sqlite3 文档: https://github.com/WiseLibs/better-sqlite3
- sqlite-vec 文档: https://github.com/asg017/sqlite-vec
- LangGraph checkpoint 文档: https://langchain-ai.github.io/langgraphjs/how-tos/persistence/
