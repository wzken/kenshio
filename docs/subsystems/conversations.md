# Studio · 数据与日志 → 对话

## 行为与边界

此前 Studio 没有按真实会话浏览入账原话的只读入口。现在登录后进入 `#observability/conversations`，先显示筛选与对话列表，选择后才请求并展示历史。手机上筛选、列表、预览可来回切换。分组只折叠展示层级（按当前页完整 `scopeKey` 排列），不会把不同人格或适配器的消息拼接成同一条历史。

- 只读活跃 `utterance`：真人入站、带作者的旧入站记录及 `reply.send` 已投递回复。排除合成输入、工具写入、Claim、Directive、格式损坏的元数据及不可见记录。`sessionOnly` 原话在关闭长期学习时仍可查看。没有入账的消息不会补造，空列表与读取失败分开呈现。
- `observed` 为真表示旁听。没有该标记也不表示一定调用或收到了模型回复。原话来自 `content`，不是模型请求、工作记忆、富化正文或审计轨迹。只显示已保存的 `sender_role`，绝不据此授权。网页试聊只认 `web` 网络中 `webchat` 适配器的入账消息，不读取插件私有文件或演练数据。
- `meta.replyToMessageId` 在同一分区对照入站 `message_id` 或机器人 `platformMessageId`。仅展示唯一、较早且可读的原文前 240 字；缺失、重号、跨区或未知适配器时显示不可用。旧消息缺少引用字段时不猜测，不使用任意引用快照、URL 或元数据。回复的 `impulseId` 只用于核验来源，不代表平台引用。

## 接口、权限与状态

另有[消息统计](./observability-usage.md) `GET /api/cognitive/message-stats`：按当前分区分别组装隐私墙，只统计 `origin=inbound`、有作者、无合成来源的活跃原话。返回获准的时间桶和适配器实例计数，不返回用户、会话、人格标识、消息内容或模型请求。不可用时返回 503，不读取插件私有聊天文件兜底。

[WebUI 载体](../../src/plugins/webui/index.ts)执行来源、扩展范围、主会话鉴权和无鉴权模式限制后，[路由](../../src/plugins/webui/api-routes.ts)调用[查询器](../../src/studio/conversations.ts)。只提供 `GET /api/conversations`，响应禁止缓存；没有编辑、删除、导出、迁移、回填或访问计数副作用。每次读取在同一 SQLite 只读查询事务中完成。

- 列表接受 `q`（最多 100 字符，匹配原话、发言人、会话键、人格、适配器、实例）、`bot`（列表返回的选项键）、`type=group|private`、`source=platform|web|unknown`、`sort=newest|oldest|count`、`page`（从 1 起）。返回 `items/total/pageSize/bots`，每页 30 条，不返回原话正文。
- 详情用 `id`（列表中的可见原子序号）和可选 `before`（上页最早 `seq`，不含）。每次重新校验锚点，以入账序号选最近 50 条，按正序返回 `messages/hasEarlier`。序号不是权限凭证。未知、重复、越界参数返回 400；不可见锚点与不存在均返回 404；非 GET 返回 405；服务缺失或查询失败返回 503，允许刷新重试。
- 只枚举候选分区键，随后以 [PrivacyWall](../../src/ledger/privacy.ts) 的同会话 viewer 和精确 `persona_id` 约束列表统计、搜索、详情、来源关联与引用。显式限制完整 `scope_key`，保留 `uniqueSession` 后缀；区分 `adapter_id` 和显式 `meta.instanceId`，缺值不匹配已知实例。缺适配器的旧回复只允许经同分区可见入站 `impulseId` 关联，否则单列“来源不明”。不读取成员跨群授权作为扩大范围的依据。

## 列表索引与失效（语义审查）

- **触发与状态**：此前启动会补列，并从历史原话回填分区。现在只有空账本才由[账本初始化](../../src/ledger/schema.ts)在同一事务中创建当前表、[会话表达式索引与触发器](../../src/ledger/conversation-index.ts)。存储通用表和无关表不影响判定。已有账本只读校验 `ledger_meta.schema_version` 为 `9` 且结构完整；缺少标记、列、约束、索引或触发器时拒绝启动，不补建、不删除、不回填。独立的运行时崩溃恢复不属于结构初始化。
- **失效**：原话插入及 `meta`、`is_active` 更新由同一 SQLite 事务中的触发器递增 `conversation_revisions` 对应分区修订号，包括其他连接提交的修改。分区键可在全部消息失活后保留，不表示仍有可读消息。
- **此前与现在**：原先每页都全量枚举原话、联表、解析来源并聚合。现在每次请求只枚举分区键和修订号，在同一个读快照中重新取得实际隐私墙对原话和入站父消息的条件。仅当 SQL 和绑定值均与账本标准墙完全一致时，才按数据库连接和分区复用未变化的统计及最近一个关键词的命中来源集合。自定义条件和嵌套事务不复用或发布缓存；详情仍直接读取原话。查询失败不返回旧结果，沿用 503 和重试路径。
- **契约**：返回结构、排序、总数、每页 30 条与全局可选机器人不变；`qq-work` / `onebot-work` 等独立网络和适配器不折叠。先判断类型、来源、机器人和分区信息，再在必要分区内按原有 `instr(lower(...))` 搜索可见原话与发言人，包括 `sessionOnly`。只搜索命中，不截断会话计数。非法 JSON 不入索引；非字符串、非空值的实例标识不参与展示，结构化引用号或父消息 ID 不再隐式转换成文本关联。

## 验证

`npx vitest run tests/studio/conversations.test.ts` 使用临时 WebUI 和内存数据库，覆盖登录门禁、服务缺失、关闭长期记忆、非空列表与详情、只读分页、畸形元数据、重复引用号、角色与旁听、同群不同发送者和网页试聊。真实回合测试只替换模型和外部网络，不连接运行中的数据。关联：[账本隐私墙](./ledger-privacy-recall.md)、[回合编排](./runtime-turns.md)、[投递](./effect-delivery.md)、[前端视图](../../web/src/views/ConversationView.tsx)。

索引回归另覆盖当前库只读重开、拒绝不完整结构且原库字节不变、权限变化、跨连接提交、回滚和来源失活。配合 `tests/ledger/schema.test.ts`、`tests/ledger/schema-migrations.test.ts` 定向运行通过；相关文件 ESLint 通过，按分工未运行全量检查和构建。

`node tests/studio/conversations.bench.ts` 使用两个独立内存库、各 1000 分区，报告冷列表、翻页、新词、重复搜索、新连接冷搜索和追加后重读；不计建库和生成样本时间。一次 Node 24 本地对比中，10 万条冷列表从 467 ms 降至 95 ms，第二页从 449 ms 降至 9 ms，列表后的首次关键词从 553 ms 降至 102 ms。此为合成数据观测，不作延迟保证；新关键词仍可能扫描全部匹配分区的原话。
