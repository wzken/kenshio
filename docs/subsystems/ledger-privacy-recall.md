# 隐私墙与认知账本

## 职责与边界

Ledger 持有认知原子、关系边、核心记忆块和检索索引。隐私策略由 `PrivacyWall` 统一决定可见范围；召回服务组合本地检索通道并剔除失效事实。业务插件经 `ctx.cognitive` 使用受限契约，不能直查核心账本表。

## 主运行路径

`src/ledger/service.ts` 提供 append、查询和事实更替操作；`src/ledger/privacy.ts` 为查询生成范围条件并执行逐原子 `canRead` 判定；`src/ledger/recall.ts` 通过 FTS、向量、关系图和别名通道召回；`src/ledger/supersede.ts` 将新事实与旧事实关联。SQLite schema 与触发器由 `src/ledger/schema.ts` 和索引初始化负责。

默认 Profile 通过 `src/memory-profile.ts` 装配四个记忆插件。账本与近期历史是必选服务，召回与蒸馏可选。召回拥有工具与向量回填，蒸馏拥有调度与原文索引清理。两者卸载时取消并结算尚在执行的任务。核心块由显式编辑及草稿审核批准发布。

## 状态与契约

- `atoms`、`links` 是核心事实来源。Atom 正文只增不改，更正通过 `SUPERSEDES` 表达。
- 每次全库检索必须按 `visibility` 与 `scope_key` 施加隐私条件。无法验证的 viewer 或不合法 scope 失败关闭。
- `parseScopeKey` 校验会话作用域的网络、类型和目标。类型只取第二段，完整保留目标中的冒号。账本、媒体可见性和 Studio 默认值共用此解析规则。自动公开仅适用于通过审核的有效群聊来源媒体。
- 私聊跨群召回依赖 `member_aliases` 授权与 TTL。收到退群通知后即时撤销对应授权。
- 有效 `SUPERSEDES` 边会从活跃检索中排除旧事实，但保留证据链。显式更替目标缺失或已失活时拒绝整个操作。
- 蒸馏提示提供同作用域、可见性及 persona 分区的相关活跃 Claim（FTS，最多 20 条，每条最多 800 字符）。批次内引用及证据在写入时校验，证据只来自本批输入原话。
- `memory_recall` 返回可用于 `memory_evidence` 的原子 ID。证据工具仅读取可见的活跃 Claim 与直接来源原话，最多 5 条，每条最多 500 字符。两工具共享每轮 4 次、15 秒执行时间、8000 字符记忆结果预算。

- Schema v9 提供审核队列及防重索引。人类入站必有 `origin`，信源由后端从证据来源和群 uid 归因赋值。Studio 人工写入及审核批准使用 `admin_explicit`。
- 同分区同键低信源冲突先入审，待审、驳回与失效提案的原话不参与自动召回。审批校验目标活跃、证据分区及直接原话边，已裁剪原话仍可核验。跨键边只能由匹配的待审跨键提案产生，整批撤销由账本拒绝拆分及后继冲突。
- 蒸馏可关联有 `DERIVED_FROM` 的同作用域、已批准且经隐私墙授权的媒体。召回渲染其摘要，星图用带作用域的资源请求显示缩略图。
- Claim 具有不可变 `expires_at` 与访问统计。到期的临时事实退出当前召回及证据深读，原始记录继续保留。更替要求新旧事实有效期一致。
- 蒸馏为每条原文标记当地证据日期，保留原文并提供常见相对日期、数字天数与周几的换算。仍需换算的蒸馏草稿须有明确的单日证据。
- 自动召回排除当前批次原话，剔除通用疑问词并过滤余弦低于 0.35 的向量候选，从而能在缺少有效命中时弃权。
- FTS、热向量和冷向量各取前两条作为图种子，按可见活跃边度衰减；召回上限至少为六时给高分图独有候选保留一席。多因子重排将原子类型、冷热层、可见性、年龄、访问量和置信度的合并倍率限制在 0.75 到 1.35。
- 五路召回增加受隐私墙约束的加权双跳关系扩展与 MMR 多样性排序。显式访问统计每 30 秒批量结算，长期事实闲置 14 天后迁入冷向量表，显式访问重新提升到热表。
- 向量回填在未配置文本向量模型时待机。运行时更换模型或 `hotDim` 后，回填等待 Studio 重建。重建串行取消并结算在途批次，校验当前档位后重新创建热表和冷表，清除同模型同维度的向量归档，并立即恢复回填。跨重建的查询向量降级为文本和关系检索。
- 事实回滚仅在归档向量的模型、维度和编码匹配在线索引时恢复向量。失配时恢复事实及其 FTS 索引，由回填补齐向量。
- Studio 向量覆盖率仅统计当前分区内非空、活跃且未过期的 Claim。热表和冷表都计入已覆盖数量。
- Recall 插件支持通过 Profile 配置 `rerankEnabled`、`rerankBaseUrl`、`rerankApiKey`、`rerankModel` 启用远程精排。默认关闭，启用后发送最多 20 条已授权候选，每条及查询最多 800 字符，限时 2 秒。响应后重新校验候选，失败时使用本地排序。
- Distill 插件每 6 小时执行有界离线协调，每轮最多 4 次模型调用，共享蒸馏日预算。候选按同分区选择。同主题、信源允许且证据支持的结果以追加更替事务写入。异主题近邻需要足够相似、同一主体和同一事实维度，且原话支持，才会形成待审提案。
- 自动蒸馏扫描默认每 5 分钟运行。`memory-distill` 的 `distillIntervalMs` 支持 1,000 至 3,600,000 毫秒，重启后生效。
- 已蒸馏原文的近期条数上限按会话和人格独立计算，共享记忆有自己的分区。超过时间或条数窗口的原文会退出长期检索。含至少四条真实人类原话的自然日内连续窗口先合成情景摘要并保留证据边；时间区间召回独立查询同隐私墙内的匹配事实。

## 失败行为

权限信息无效、授权状态不可判定或 scope 无效时，查询不返回受限结果。向量索引不可用时可使用设计规定的 FTS 降级路径，但不得绕过隐私墙。数据库 schema 版本高于当前版本时，启动写入前必须拒绝。

## Studio 星图

`GET /api/cognitive/graph` 在作用域、隐私墙与回溯约束之内应用情景、承诺状态、信源和访问计数筛选，再按节点上限返回结果。节点详情显示对应字段。真实审核候选的误报率口径与观察计划见 [P4 语义记录](../changes/memory-v4-p4.md)。

## 源码与验证

- 实现：[privacy.ts](../../src/ledger/privacy.ts)、[recall.ts](../../src/ledger/recall.ts)、[service.ts](../../src/ledger/service.ts)、[supersede.ts](../../src/ledger/supersede.ts)、[schema.ts](../../src/ledger/schema.ts)
- 测试：[privacy.test.ts](../../tests/ledger/privacy.test.ts)、[recall.test.ts](../../tests/ledger/recall.test.ts)、[supersede.test.ts](../../tests/ledger/supersede.test.ts)、[dag-invariant.test.ts](../../tests/ledger/dag-invariant.test.ts)
- 命令：`npx vitest run tests/ledger/privacy.test.ts tests/ledger/recall.test.ts tests/ledger/supersede.test.ts tests/ledger/dag-invariant.test.ts`

## 自动访问与过期清扫

自动召回在本回合首次提交聊天请求时按最终命中计次。显式工具查询单独计次。访问计数在无向量扩展时也能提交。临时事实到期后立即从召回排除，后台分批清理 FTS 与冷热向量索引，分别记录完成状态。降级连接只清理可用索引，下次正常连接继续处理。`memory_save` 生成的事实和原话带有 `tool_memory_save` 来源标记。
