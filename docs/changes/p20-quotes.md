# P20 · 助手引用否决查找

## 行为与状态

在[回合入口](../../src/engine/turn-runner.ts)检查引用时，[withheldMessage](../../src/ledger/turn-continuity.ts)先用入站唯一索引；即使命中的是未受限原话，也不改查同号助手消息。入站未命中才查助手。此前每次编译，助手路径可能检查同群大量历史行；现在按数据库连接分别复用两条语句，不缓存判定结果。仅判断是否否决，不取正文、不从 outbox 推断。命中后仍只保留引用事实，不能把被引用内容当直接同意。

作用域、适配器和平台消息号必须一致；换人格不能绕过撤回或编辑。助手只看无作者的 `reply.send` 原话，保留 `modelUse` 字面预筛和键存在性判断（含 JSON null），不把数字消息号转为字符串。入站元数据损坏仍否决，损坏助手行不构成命中。更新 `meta` 即由 SQLite 同步维护索引；查询异常不回退放行。无 API、事件或原话序列化变更。参见[回合](../subsystems/runtime-turns.md)、[账本](../subsystems/ledger-privacy-recall.md)、[回复失效](../subsystems/effect-delivery.md)。

[会话插件](../../src/plugins/memory-ledger.ts)在同一事务内判断主库先前是否已有 `atoms`、调用原格式校验/初始化、仅为新建的空表建立[非唯一局部表达式索引](../../src/ledger/quote-index.ts) `idx_atoms_quote_veto`。格式仍是 10，不改必需布局；旧库即使是空表也不自动添加、不扫描原话、不重写。没有索引的查询使用相同 SQL，仍可能较慢。缺少必需结构或版本错误仍拒绝启动。

## 可选离线维护

不要求已有部署执行。先停机并停止其他数据库访问，完成一致性备份且验证可回读；确认目标路径和可用空间，先在隔离副本测量。由维护者用项目支持的 SQLite 驱动单独打开**已存在的目标库**（例如 `better-sqlite3` 的 `fileMustExist: true`），不要传服务正在使用的连接。在 `try/finally` 中调用 `buildQuoteIndexOffline(db)` 并关闭连接。该内部入口不暴露给插件、Web 或启动流程。独占事务先校验当前完整布局，再建索引；会扫描表，在 WAL 模式下排斥写者不等于排斥读者。失败回滚，不自动重试。目录错误、空间不足、非当前格式或同名对象冲突时停止核查，不自动替换对象。

建前后检查 `main.sqlite_schema` 的定义和 `PRAGMA integrity_check`。已存在且定义一致时无需重复创建；离线重建可在核对定义后用 `REINDEX main.idx_atoms_quote_veto`。需要退回无索引路径时，仅在已备份且核实确为本索引的离线副本上执行 `DROP INDEX main.idx_atoms_quote_veto`，验证布局与引用后再切换。不要删除账本数据或改版本标记。

## 验证

[隔离回归](../../tests/ledger/quote-index.test.ts) 10 项通过，覆盖真实会话插件装配与重装、只读旧库、格式拒绝、损坏 JSON、新旧路径与撤回/编辑、同号多条、跨连接复用隔离。定向 ESLint 通过。复现（去掉环境变量即为常规小样本）：

```sh
KENSHIO_QUOTE_BENCH=1 node_modules/.bin/vitest run tests/ledger/quote-index.test.ts --maxWorkers=1 --no-cache
```

[探针](../../tests/ledger/quote-index-probe.ts)：Node 24.22.3、SQLite 3.54.1，双驱动内存库，格式 10，单群交替问答 50,000 行，每千行 1 条受限回复。未建时计划为 `idx_atoms_kind_time (kind=?)`；建后在 `ANALYZE` 前后均为 `SEARCH atoms USING INDEX idx_atoms_quote_veto (scope_key=? AND adapter_id=? AND <expr>=?)`。下表为未做 `ANALYZE` 的七组中位数，毫秒；查找含入站未命中和助手判断，索引组每组查 1,000 次取均值；写入和更新含事务回滚，离线建索引包含格式核验、不计删除。

| 驱动 | 未否决（无 → 有） | 旧撤回命中 | 追加 5,000 行 | 1,000 条助手标为编辑 | 离线建索引 |
| --- | ---: | ---: | ---: | ---: | ---: |
| better-sqlite3 | 15.896 → 0.00346 | 15.962 → 0.00397 | 127.75 → 129.97 | 10.01 → 11.30 | 9.20 |
| node:sqlite | 17.148 → 0.00270 | 17.099 → 0.00460 | 158.28 → 161.79 | 11.62 → 14.37 | 10.03 |

限制：变更限制标记有额外维护成本；表内分布、磁盘、并发和 WAL 均会改变结果，不能外推生产延迟或维护时窗。本项仅做定向检查，未操作真实库、未部署；完整门禁由集成阶段负责。
