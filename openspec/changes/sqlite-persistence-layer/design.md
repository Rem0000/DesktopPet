## Context

P0 已确认 SQLite、sqlite-vec 和 FTS5 可用，并确定了 512 维向量表与 contentless FTS5 方案。P1 需要在不破坏现有桌面宠物 JSON 存储兼容性的前提下，把数据库核心、仓储、检索与迁移接起来。

## Decisions

### 1. 默认 JSON，显式启用 SQLite

`DESKTOP_PET_STORAGE` 只有值为 `sqlite` 时才启用 SQLite；缺失、`json` 或非法值均回退 JSON。Store 构造器不直接连接全局数据库，而是接受可选 backend，由主进程在 SQLite 模式下注入共享单例连接。

### 2. 字符串 ID 与 SQLite 虚拟表 rowid 解耦

sqlite-vec / FTS5 使用整型 rowid，业务 ID 为字符串。`memory_vec_map`、`kb_vec_map`、`memory_fts_map`、`kb_fts_map` 保存映射与索引元数据；upstream 删除/更新时先清理旧 rowid 和旧 token，再写入新值。

### 3. 512 维向量约束

向量虚拟表在迁移中固定为 `FLOAT[512]`（对应 bge-small-zh-v1.5）。映射表的 `dimension` 记录实际维度；适配器在写入前校验维度，查询结果按现有余弦相似度重算并排序。若未来更换模型，必须通过新的 Schema 迁移处理虚拟表维度。

### 4. SQLite FTS5 检索

`memory_fts` / `kb_fts` 为 contentless FTS5，写入前使用 `tokenizeForBm25` 生成中文 2/3 字 n-gram token 文本；删除时必须使用映射表中保存的旧 token。`hybridSearch` 新增可选 `searchSparse`，SQLite 模式使用 FTS5，JSON 模式继续使用内存 BM25。

### 5. 迁移事务与回滚

`migrateJsonToSqlite()` 预读取全部 JSON，在单个 better-sqlite3 事务中完成所有数据库写入；任一文件格式错误或写入失败都会回滚且不重命名文件。成功后原文件复制为 `*.migrated.bak` 并删除原文件。所有主键写入使用幂等策略，重复运行不产生重复记录。

### 6. 安全边界

Provider 配置只持久化 `encrypted_api_key`。加密可用时只写密文；不可用时的 API Key 只存在进程内存。迁移即使遇到旧 JSON 中意外的 `apiKey` 明文字段也忽略，并在聊天 JSON 备份中移除该字段，不写入数据库、日志或 JSON 备份。

## Risks / Trade-offs

- 固定 512 维与当前模型绑定；换模型需要迁移虚拟表。
- sqlite-vec 查询在候选集上重算余弦，候选范围受向量距离排序限制；当前 embedding 已归一化，L2 与余弦排序一致。
- SQLite 与 JSON 双路径需要持续测试；本阶段通过 backend 注入把差异集中在适配层，JSON 默认路径保持原实现。
