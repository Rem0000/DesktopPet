## ADDED Requirements

### Requirement: SQLite 持久化与仓储
系统 SHALL 提供版本化 SQLite 迁移和 Repository，覆盖会话、消息、运行、工具调用、审批、待办、文件快照、记忆、知识库、Provider、每日首见与提醒数据。每个 Repository MUST 接受可选 Database 实例以便使用 `:memory:` 测试，并在未注入时使用主进程单例连接。

#### Scenario: 迁移失败回滚
- **WHEN** 某个迁移脚本执行失败
- **THEN** 当前迁移的事务全部回滚，`schema_meta.db_version` 不推进到失败版本

### Requirement: SQLite 检索适配
向量检索 SHALL 基于 sqlite-vec 的固定 512 维表，通过字符串 ID 映射表完成 `get`、`has`、`upsert`、批量写入、删除、清空和 top-k 搜索，且查询结果使用余弦相似度分数排序。全文检索 SHALL 基于 contentless FTS5 完成中文 n-gram BM25 查询、更新和删除。Hybrid 检索 MUST 支持注入稀疏、向量与重排实现，缺省路径保持既有内存实现。

#### Scenario: 更新后无陈旧索引
- **WHEN** 记忆或知识库条目的正文被更新
- **THEN** 旧向量/FTS rowid 与 token 被替换，新查询不会命中已删除的旧内容

#### Scenario: JSON 模式检索不变
- **WHEN** 未显式开启 SQLite
- **THEN** `hybridSearch` 继续使用内存 `Bm25Index`、HNSW/现有向量存储与默认 reranker

### Requirement: Store SQLite Backend 注入
Chat、Memory、Knowledge、DailyMeet、Reminder Store SHALL 支持可选 SQLite backend，对外方法与返回类型保持兼容；未注入 backend 时 MUST 继续读写原有 JSON 文件。SQLite 模式 MUST 共享主进程单例数据库连接。

#### Scenario: 默认 JSON 兼容
- **WHEN** 应用以默认配置启动
- **THEN** Store 不访问 `agent.db`，继续使用现有 JSON 路径和行为

### Requirement: JSON 数据迁移
`migrateJsonToSqlite()` SHALL 将聊天、记忆、知识库、每日首见和提醒 JSON 迁入 SQLite，并在单个事务中完成数据库写入。迁移 MUST 幂等；失败时 MUST 回滚数据库并保留原 JSON；成功后 MUST 生成 `*.migrated.bak` 备份并移除原 JSON。知识库 `documents/` 源文件 MUST 保留，小说与配置文件 MUST NOT 迁移。

#### Scenario: 迁移失败回退 JSON
- **WHEN** SQLite 迁移解析或写入失败
- **THEN** 数据库不包含半迁移数据，原 JSON 文件不变，应用继续以 JSON 模式运行

#### Scenario: 迁移成功保留源文档
- **WHEN** 知识库索引与向量迁移成功
- **THEN** `knowledge/index.json` 与 `vectors.json` 被备份，`knowledge/documents/` 中的源文档仍在原位

### Requirement: API Key 安全语义
Provider 配置 MUST 只在可加密时持久化 `encrypted_api_key`；不可加密时 API Key MUST 仅保存在进程内存。明文 API Key MUST NOT 写入 SQLite、JSON 迁移结果、备份或日志。

#### Scenario: 不可加密时仅内存保存
- **WHEN** 系统加密能力不可用且用户设置 API Key
- **THEN** `provider_config.encrypted_api_key` 为空，运行时配置可读取 API Key，应用重启后需重新输入
