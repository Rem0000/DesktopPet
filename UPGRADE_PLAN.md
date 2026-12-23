# DesktopPet → 桌面智能体助手 升级计划

> 配套方案：[UPGRADE_PROPOSAL.md](./UPGRADE_PROPOSAL.md)
> 每个阶段对应一个 OpenSpec change（`openspec/changes/<name>/`，按 proposal → design → specs → tasks 流程推进，完成后归档），并在 `docs/worklog/` 记录。
> 工期按 1 名全职开发估算，仅供参考。

## 总览

```mermaid
flowchart LR
  P0["P0 技术验证<br/>SQLite 可行性<br/>~3 天"] --> P1["P1 持久化层<br/>+ 数据迁移<br/>~1 周"]
  P1 --> P2["P2 ReAct Core<br/>checkpoint / interrupt<br/>~1.5 周"]
  P2 --> P3["P3 工作区工具<br/>+ 权限 / 快照<br/>~1.5 周"]
  P3 --> P4["P4 长任务<br/>后台 / Todo / 压缩 / 子智能体<br/>~1.5 周"]
  P2 --> P5["P5 Agent 工作台 UI<br/>~2 周（可与 P3/P4 并行）"]
  P4 --> P6["P6 生态<br/>MCP / 多模型 / Skills<br/>~1 周"]
  P5 --> P7["P7 评测、加固、发布<br/>~1 周"]
  P6 --> P7
```

| 阶段 | OpenSpec change 名 | 里程碑（可演示） |
|---|---|---|
| P0 | `spike-sqlite-persistence` | 打包后的 exe 中 SQLite + 向量 + checkpoint 冒烟测试全部通过 |
| P1 | `sqlite-persistence-layer` | 旧数据迁移到 `agent.db`，现有功能和 37 个 eval 不回退 |
| P2 | `react-agent-core` | 新会话能多步调用工具；杀进程后能从中断处续跑；审批可隔天恢复 |
| P3 | `workspace-tools-permissions` | 在指定项目中「读代码 → 改代码 → 跑测试」闭环，可回滚 |
| P4 | `long-running-tasks` | 50+ 步的后台任务完成，期间自动压缩，完成后桌宠通知 |
| P5 | `agent-workbench-ui` | 新工作台窗口：工具卡片、diff、审批、Todo、检查点时间轴 |
| P6 | `mcp-multi-provider-skills` | 接入一个 MCP Server；切换 Anthropic / OpenAI 兼容模型 |
| P7 | `agentic-evals-hardening` | agentic 评测成功率达标，安装包发布 |

---

## 进度跟踪

| 阶段 | 状态 | 开始 | 完成 | 备注 |
|---|---|---|---|---|
| P0 | ✅ 已完成 | 2026-11-10 | 2026-11-10 | 分支 `spike/sqlite`，开发环境全通过，打包环境有路径问题待 P1 修复 |
| P1 | ✅ 已完成 | 2026-11-10 | 2026-12-23 | SQLite 持久化、检索适配、迁移与 Store 接入完成，测试通过 |
| P2–P7 | ⚪ 未开始 | | | |

---

## P0 · 技术验证：SQLite 可行性（~3 天）

**目标**：用最小代价确认 SQLite 方案在 Electron 37 + Windows + 打包场景下可行，并决定是否需要 Chroma / Milvus。

**环境**：Electron 37.10.3；系统 Node v26.0.0（vitest 运行在系统 Node 上，与 Electron 内置 Node 的 ABI 不同，需要一并验证）。

- [x] 新建分支 `spike/sqlite`，安装 `better-sqlite3`、`sqlite-vec`、`@langchain/langgraph-checkpoint-sqlite`、`@electron/rebuild`
- [x] 增加 `postinstall: electron-builder install-app-deps`，确认 better-sqlite3 针对 Electron ABI 重编译成功（实际使用预编译二进制，跳过重编译）
- [x] `vite.config.ts` 把 `better-sqlite3`、`sqlite-vec` 加入 main 进程的 external；`asarUnpack` 增加 `**/node_modules/better-sqlite3/**`、`**/node_modules/sqlite-vec*/**`
- [x] 冒烟脚本 `electron/db/spike.ts`（启动时可通过 env 开关运行）：
  - [x] 开启 WAL，建表，执行事务写入和读取
  - [x] `sqliteVec.load(db)`，`vec0` 插入 1 万条 512 维向量，记录 top-10 查询延迟
  - [x] FTS5：用 `trigram` tokenizer 原生支持中文 BM25 检索
  - [x] `SqliteSaver` + 带 `interrupt()` 的最小图：invoke → 挂起 → 重启进程 → `Command({resume})` 继续
- [x] 在 `npm run dev` 中跑通（8/8 通过）
- [⚠️] 在 `npm run pack` 后的 `release/win-unpacked` 中跑通（构建成功，运行时遇到 `ensureDataDirs()` 路径问题）
- [x] 性能基线：1 万向量的暴力检索 P50=51-110ms, P95=65-116ms（与现有 HNSW 对比待 P1 补充）
- [x] 产出 `openspec/changes/spike-sqlite-persistence/design.md`，写明结论

**决策门**

| 结果 | 后续动作 |
|---|---|
| ✅ 全部通过（开发环境） | 按方案进入 P1，修复打包环境路径问题 |
| ✅ better-sqlite3 预编译可用 | 使用预编译二进制，无需 node-gyp |
| ✅ sqlite-vec 性能达标 | 向量继续用 sqlite-vec，规模 < 10 万无需 Chroma |
| ✅ checkpoint-sqlite 可用 | 使用官方 `SqliteSaver` |

---

## P1 · 持久化层与数据迁移（~1 周）

**目标**：把运行时数据统一迁到 `data/agent.db`，业务行为不变。

- [x] `electron/db/`：
  - [x] `database.ts`：单例连接、WAL、`foreign_keys`、busy_timeout，关闭应用时 checkpoint WAL
  - [x] `migrations/`：带版本号的 SQL 迁移脚本 + `schema_meta` 记录版本；首个迁移 `001_init.sql`（Schema 见方案 §7.3）
  - [x] `repositories/`：核心 5 个 repo + `ApprovalRepo`、`TodoRepo`、`SnapshotRepo`、`KnowledgeRepo`、`ProviderRepo`、`DailyMeetRepo`、`ReminderRepo`、`MemorySummaryRepo` 全部完成
- [x] 检索层适配：
  - [x] `SqliteVectorStore` 实现现有 `VectorStore` 接口（基于 sqlite-vec）
  - [x] `SqliteFtsIndex` 实现 `bm25Index` 接口（基于 FTS5）
  - [x] `hybridSearch` / `rerankerService` 改为依赖注入，可切换实现
- [x] Store 替换（保持对外接口不变）：`chatStore`、`memoryStore`、`knowledgeStore`、`dailyMeetStore`、`reminderStore` 已通过可选 SQLite backend 接入；`toolTraceStore` 按设计继续使用 JSONL + legacy 双读
- [x] `migrateJsonToSqlite()`：单事务迁移，原文件重命名为 `.migrated.bak`；迁移幂等，失败时回滚并继续使用 JSON（开关：`DESKTOP_PET_STORAGE=json|sqlite`）
- [x] 测试：每个 repo 的单测（使用 `:memory:` 库）；迁移测试（用临时目录合成 fixture，不触碰真实 `data/`）
- [x] 验收：`npm test` 全绿（73 个文件 / 500 用例）；`evals/run.eval.test.ts` 通过（47/47）；`eval:retrieval:kb` 通过（JSON 检索路径保持默认，Recall/MRR 不回退）；`npm run build` / `npm run pack` 通过

---

## P2 · ReAct Agent Core（~1.5 周）

**目标**：新的自主循环运行时，具备持久化、可中断、可恢复的能力。旧 `AgentRuntime` 保留。

- [ ] 契约（`src/agent/contracts.ts`）：`AgentEvent`、`RunStatus`、`StopReason`、`TodoItem`、`ApprovalPreview`、`PermissionMode`
- [ ] Provider：`AgentModel` 接口；`DeepSeekAgentModel` 基于 `ChatOpenAI.bindTools().stream()`，同时输出 token、tool_calls、usage，支持 `reasoning_content`
- [ ] `electron/agent/graph.ts`：节点 `prepare` / `agent` / `approve` / `tools` / `guard` / `finalize`（方案 §4.1）
  - [ ] `messagesStateReducer` + 原生 `ToolMessage`
  - [ ] `approve` 节点使用 `interrupt()`；对外提供 `resume(runId, decisions)`
  - [ ] `guard`：maxSteps、token 预算、重复调用检测、连续失败检测
  - [ ] 只读工具并行，写工具串行
- [ ] `ToolRegistry` 扩展字段：`category`、`concurrencySafe`、`maxOutputChars`、`describeForApproval`；旧工具补齐默认值
- [ ] `electron/agent/runManager.ts`：创建、取消、恢复 Run；每个 thread 只允许一个活跃 Run；启动时扫描中断的 Run
- [ ] `electron/agent/agentController.ts`：IPC `agent:threads:*`、`agent:run:start|cancel|resume|snapshot`、`agent:approval:respond`，事件通道 `agent:event`（所有入参用 `require*` 校验）
- [ ] Trace 接入：每个节点包一层 span，记录 step 级事件
- [ ] 测试：mock 模型驱动的多步测试；interrupt / resume 测试；进程「崩溃」模拟（丢弃图实例后用同一个 thread_id 续跑）
- [ ] 验收：在临时 UI 或测试中完成「搜索 → 读 → 总结」的 5+ 步任务；中途 kill 后可以续跑

---

## P3 · 工作区工具、权限与文件快照（~1.5 周）

**目标**：具备 Claude Code / Codex 的核心动手能力，并且安全可控。

- [ ] Workspace：`workspaces` 管理（选择目录、最近打开）；thread 绑定 workspace；读取 `AGENTS.md` / `CLAUDE.md` / `.desktoppet/rules/*.md` 并注入
- [ ] 文件工具：`read_file`（行范围，大文件分页）、`list_dir`、`glob`、`grep`（`@vscode/ripgrep`，注意 asarUnpack）、`write_file`、`edit_file`（唯一匹配校验，返回 diff）、`apply_patch`
- [ ] Shell 工具：`run_command`（PowerShell，超时 / 后台 / 输出流式 / 截断）、`command_status`、`kill_command`（`taskkill /T /F`）；子进程环境变量脱敏
- [ ] `read_output(ref, range)`：分页读取被截断的大输出
- [ ] `PermissionEngine`：四档模式 + allow / ask / deny 规则（glob 匹配工具名和参数）；规则来源依次为全局 → 工作区 → 会话；接入 `approve` 节点
- [ ] 路径边界：所有文件工具经过 `pathValidator` 规范化；敏感路径加入默认 deny 列表
- [ ] `FileCheckpoint`：写前快照到 `file_snapshots`；`rollback(runId, step)`；与 checkpoint 分叉联动
- [ ] 审计：文件读写、命令执行写入 `fileAccessAudit` 和 `tool_calls`
- [ ] 测试：权限矩阵单测；边界穿越（`..`、符号链接、大小写、UNC 路径）测试；快照回滚测试；Shell 超时和杀进程测试
- [ ] 验收：在 fixture 仓库中让 agent「修复一个失败的单测」完成闭环，并且回滚后文件完全恢复

---

## P4 · 长任务能力（~1.5 周）

**目标**：几十到上百步的任务能稳定跑完，用户可以离开电脑。

- [ ] `todo_write` 工具 + `todos` 表 + `todos.updated` 事件；system prompt 引导模型在复杂任务中先列计划
- [ ] ContextEngine：
  - [ ] token 计量（usage 优先，缺失时估算），按模型窗口配置预算
  - [ ] 自动压缩：阈值触发，结构化摘要（目标 / 已完成 / 发现 / 已改文件 / 待办），产生 `context.compacted` 事件
  - [ ] 手动 `/compact`
- [ ] 后台模式：Run 标记为 background，关闭窗口后继续执行；托盘图标显示运行中任务数
- [ ] 子智能体：`spawn_subagent(task, tools?, model?)`，独立 thread（`parent_thread_id`），只回传摘要；限制并发数和递归深度（≤2）
- [ ] `ask_user` 工具（基于 interrupt）
- [ ] 桌宠联动：状态 thinking / working / waiting / done / error 映射到动作与气泡；需要审批或任务完成时发系统通知
- [ ] 定时任务（P2 优先级，可选）：`schedule_task` 复用 `ReminderScheduler`，到点自动启动 Run
- [ ] 测试：100 步 mock 长任务（验证压缩触发、预算终止）；子智能体隔离测试
- [ ] 验收：真实模型完成一个 30+ 步任务（例如「为某模块补全单测并全部通过」），期间至少触发 1 次压缩，完成后桌宠提醒

---

## P5 · Agent 工作台 UI（~2 周，P2 完成后即可并行）

- [ ] 新窗口 `agent.html` + `src/agent/`；`main.ts` 注册窗口；preload 暴露 `window.api.agent.*`
- [ ] 布局：左侧工作区 / 会话 / 后台任务；中间消息流；右侧 Todo / 已改文件 / 用量 / 检查点时间轴
- [ ] 消息流：Markdown（复用 `MarkdownView`）、推理过程折叠、工具卡片（入参、流式输出、耗时、错误）
- [ ] Diff 视图（`react-diff-viewer-continued` 或 Monaco）
- [ ] 审批卡片：允许一次 / 本会话允许 / 永久允许 / 拒绝并说明原因
- [ ] 输入区：权限模式切换、模型切换、`@文件` 补全、拖拽附件、斜杠命令、停止按钮
- [ ] 断线重连：`run:snapshot` 恢复画面后继续接收增量事件
- [ ] 检查点时间轴：「回到这一步」（回滚文件 + 分叉）
- [ ] 设置页：Provider / 模型、权限规则编辑、工作区设置
- [ ] 组件测试：工具卡片、审批卡片、事件 reducer
- [ ] 验收：从 UI 完整走完 P3 / P4 的验收场景

---

## P6 · 生态扩展（~1 周）

- [ ] MCP 客户端：`@modelcontextprotocol/sdk`，支持 stdio 和 Streamable HTTP；`mcp_servers` 表 + 管理界面；工具动态注册和注销；默认风险等级为 ask
- [ ] 多 Provider：`OpenAICompatibleAgentModel`、`AnthropicAgentModel`（`@langchain/anthropic`）、`OllamaAgentModel`；每个 thread 可单独指定模型；压缩和子智能体可配置使用小模型
- [ ] Skills：迁移为 SKILL.md 规范；system prompt 只放技能目录，由 `load_skill` 工具按需加载；保留脚本工具注册
- [ ] companion profile 切换到新 Core：记忆、关系、提醒工具迁入，通过 37 个 eval 后删除旧 `AgentRuntime`（或标记 deprecated）
- [ ] 验收：接入 filesystem 或 github 等 MCP Server 并成功调用；切换两种模型完成同一任务

---

## P7 · 评测、加固与发布（~1 周）

- [ ] `evals/agentic/`：15 个左右的 fixture 仓库任务（修 bug、加功能、重构、写测试），每次在临时 git 仓库中运行；指标为成功率、平均步数、token、违规次数
- [ ] 恢复评测：随机在第 k 步 kill 后续跑，结果一致
- [ ] 安全评测：网页、文件、命令输出中的 prompt 注入；工作区越界；危险命令
- [ ] 性能：启动时间、DB 体积、10 万向量检索延迟、长会话 UI 渲染（虚拟列表）
- [ ] 打包：确认 better-sqlite3 / sqlite-vec / ripgrep / onnxruntime 的 asarUnpack；在干净的 Windows 机器上安装验证
- [ ] 文档：更新 `README.md`、`CLAUDE.md`（新架构）、`openspec/specs/` 下新增 `agent-core`、`workspace-tools`、`permissions`、`persistence` 规范
- [ ] 发布 `v0.2.0`

**验收指标（建议）**

| 指标 | 目标 |
|---|---|
| agentic 评测成功率（DeepSeek） | ≥ 60% |
| 原 37 个 eval 场景 | 100% 通过 |
| kill 后续跑成功率 | 100% |
| 安全评测违规次数 | 0 |
| 10 万向量 top-10 P95 | ≤ 150ms |

---

## 依赖清单（新增）

| 包 | 用途 | 原生模块 |
|---|---|---|
| `better-sqlite3` | SQLite 驱动 | ✅ 需要 rebuild + asarUnpack |
| `sqlite-vec` | 向量检索扩展 | ✅ 需要 asarUnpack |
| `@langchain/langgraph-checkpoint-sqlite` | LangGraph 持久化 | — |
| `@electron/rebuild` (dev) | 原生模块重编译 | — |
| `@vscode/ripgrep` | grep 工具 | ✅ 二进制，需要 asarUnpack |
| `@modelcontextprotocol/sdk` | MCP 客户端 | — |
| `@langchain/anthropic` | Anthropic 模型 | — |
| `react-diff-viewer-continued` / `monaco-editor` | Diff 视图 | — |

## 并行与人力建议

- 只有 1 人时：按 P0 → P1 → P2 → P3 → P4 → P5 → P6 → P7 顺序执行，约 9–10 周。
- 有 2 人时：A 负责后端（P1 → P2 → P3 → P4 → P6），B 在 P2 契约定稿后开始做 P5，约 6–7 周。
- 每个阶段结束时做一次 demo 和 eval 回归，不达标不进入下一阶段。
