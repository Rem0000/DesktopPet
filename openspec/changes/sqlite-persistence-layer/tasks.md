# Tasks

- [x] 1.1 补齐 002 增量迁移与迁移系统可测试化
- [x] 1.2 完成核心与扩展 Repositories，并导出统一类型
- [x] 1.3 实现 `SqliteVectorStore`、`SqliteFtsIndex`
- [x] 1.4 为 `hybridSearch` 增加可选稀疏检索注入，为知识库重排增加依赖注入
- [x] 2.1 为 Chat/Memory/Knowledge/DailyMeet/Reminder Store 增加可选 SQLite backend
- [x] 2.2 实现 SQLite backend，保持 Store API 与 JSON 默认行为兼容
- [x] 2.3 在 SQLite 模式共享主进程单例数据库，并保留 ToolTraceStore JSONL 链路
- [x] 3.1 实现 `migrateJsonToSqlite()`：单事务、幂等、回滚、备份
- [x] 3.2 保持知识库源文档与不迁移配置/小说边界
- [x] 3.3 增加 `DESKTOP_PET_STORAGE=json|sqlite` 开关与迁移失败回退
- [x] 4.1 补充 Repositories、检索适配器、SQLite Store、迁移和模式测试
- [x] 4.2 运行类型检查、全量测试、eval、知识库检索、生产构建与打包验收
