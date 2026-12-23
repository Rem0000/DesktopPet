# SQLite 持久化层与 JSON 迁移（P1）

## 背景

当前运行时业务数据分散在多个 JSON 文件中，更新与查询缺少统一事务和跨文件一致性。P0 已验证 SQLite + sqlite-vec + FTS5 在当前 Electron/Windows 环境可行，本变更将 P1 的数据库、仓储、检索适配、Store 注入和迁移流程落地，同时保持默认 JSON 行为不变。

## 变更范围

- 补齐 P1 Schema 迁移与 Repositories。
- 新增基于 sqlite-vec 和 FTS5 的检索适配器，并允许 `hybridSearch` 注入稀疏/向量/重排实现。
- 为现有 Store 增加可选 SQLite backend，默认仍走 JSON。
- 新增单事务、幂等、可回滚的 JSON → SQLite 迁移。
- 新增 `DESKTOP_PET_STORAGE=json|sqlite` 模式开关；默认 `json`。
- 不迁移小说数据、工具配置、guard/context/trace 等文件；知识库源文档保留原位。

## 非目标

- 不替换 `ToolTraceStore` 的 JSONL 写入与实时事件链路。
- 不引入 Chroma、Milvus 等外部向量库。
- 不改变现有 Store 对外 API 与 JSON 模式行为。
- 不操作真实 `data/` 目录进行迁移测试。
