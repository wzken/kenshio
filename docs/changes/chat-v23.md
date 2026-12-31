# 网页试聊：历史、检索与分支

**当前契约：只接受元数据索引与逐会话 JSONL，不迁移或回填。** 列表不含正文；发送必须显式传入会话 ID；受控语音播放必须带已发布消息的游标。

## 触发和可观察行为

这是 `ext-webchat` 的插件私有历史，不是[数据与日志中的已保存对话](../subsystems/conversations.md)。沿用 WebUI 扩展路由的来源与登录门禁；不查账本，也不改变[隐私墙](../subsystems/ledger-privacy-recall.md)或[回合编排](../subsystems/runtime-turns.md)契约。

| 操作 | 之前 | 现在 |
| --- | --- | --- |
| 打开试聊、刷新列表 | 每个会话都带最近消息，最多 100 个会话 | [会话列表](../../web/src/views/webchat/SessionList.tsx)只请求元数据，支持标题 / ID 过滤、加载更多。新对话首次发送生成独立目标 ID，不再复用相同的模拟群号或用户 ID；发送人身份与鉴权仍由服务端决定。 |
| 阅读长对话 | 冷读整文件；内存超过 200 条时把磁盘也截到最近 100 条 | 只追加、不再滚动截断；每次倒读一页，向前加载保持阅读位置。已被旧版本截掉的消息无法恢复。 |
| 查找正文 | 仅能筛选当前列表 | 在会话标题栏点「查找消息」，输入关键词，选择命中记录跳到当时的上下文。查看命中时另行接收当前会话实时消息，点「返回最新消息」或发送后回到实时区。 |
| 从消息继续 | 重生成会在本会话发送 | 「建分支」新建同类型会话，保留截至选中消息的最近 50 条文本快照，每条最多 8000 个 UTF-16 单元。原会话及后续消息不变，两个会话可独立删除。 |

## 接口、存储与失败处理

[路由](../../plugins/ext-webchat/index.ts)相对于 `/api/ext/ext-webchat`。列表以外的新接口失败返回 `ok: false` 和通用错误；游标不是授权凭据。未知会话、非法位置、检索期间删除会话或卸载插件不返回历史内容。

- `GET /sessions?limit=100&offset=0&q=…`：只读元数据索引，无参数时也只返回元信息页。`POST /send` 必须提供与类型一致的字符串 `sessionId`，新会话由前端生成随机目标，并共用于 SSE 与发送。缺失或非法 ID 在写入和调度之前拒绝，不从发送人、群号或配置推导。
- `GET /sessions/:id/messages?before=…&limit=50`：最多 100 条，按文件顺序返回。无游标从末尾开始；`before` 是下一页要包含的最后一条消息的字节位置，耗尽则省略。消息 `cursor` 与 SSE、发送回执一致。历史与回执按当前 `displayReasoningText` 过滤，读取配置失败时不展示思考。
- `POST /sessions/:id/search`：请求体 `{ q, before? }`，关键词 1–100 个 UTF-16 单元，只做当前会话 `text` 的不区分大小写子串匹配。每页至多 20 个新到旧的短摘录，不搜索思考、附件、路径或遥测。用命中 `cursor` 作 `messages` 的 `before`，并核对 `atomId`。关键词不放入 URL，不新建全文副本。稀疏命中可能扫描整个会话；分块让出事件循环。
- `POST /sessions/:id/branch`：仅用 `{ cursor, atomId }` 核对原行，拒绝无效或过期锚点，不采用客户端正文。独占创建新文件，索引立即原子落盘；索引失败撤销新会话并清理新文件。重复成功调用创建独立分支。快照只保留角色、时间和正文，另发新 ID，标记 `snapshot`。没有工作区、投递附件、语音、思考、遥测、工具状态、未决审批或账本继承；正文原有的可见文字按纯文本展示，不激活卡片、不自动重发、不作为模型历史或真人命令重放。需主动引用后再发送才能将所选快照文本作为引用带入新回合。删除原会话不会撤销已有副本。

启动仅载入含 `id/chatType/title/updatedAt` 的元数据；内嵌 `messages`（包括空数组）、重复键或格式错误令插件加载失败，保留原文件。[倒读器](../../plugins/ext-webchat/history.ts)按 64 KiB 倒读，组装完整行再解码；读取遇到损坏行、空文件、缺少 `atomId` 或末尾 LF 时失败，不跳过、补 ID 或补换行。新会话独占建档，首次续写、删除或文件外部变更后先逐块校验既有历史，未通过不变更文件。连续追加不重复扫描。历史不再自动裁剪，应监测磁盘占用。

工作区下载仍校验作用域和真实文件路径；工具输出与受控语音按本会话的助手发布记录复核，不再限定最近 100 条。[语音播放](../../web/src/views/webchat/MessageAttachments.tsx)按需携带鉴权和 `cursor` 读取，缺位置或指向其他消息时拒绝，不倒查全会话。

## 验证与审查

- `npx vitest run --silent=true tests/plugins/ext-webchat.test.ts tests/plugins/ext-tts.test.ts tests/webchat-approval-integration.test.ts tests/webui-authdisabled-v2110.test.ts`：126 项通过。`npx vitest run --silent=true tests/engine/live-turn.test.ts -t 'LIVE-01[bc]'`：两个 WebChat 真实回合通过。临时目录覆盖元数据零正文读取、跨块中文与表情、游标续读、检索范围、分支失败回滚与双会话 SSE、语音和工具交稿；反向验证内嵌消息、无 ID、残行、空文件、缺失或无索引的历史不被接管或改写，以及缺会话 ID 和缺语音位置时拒绝请求。
- `npx eslint plugins/ext-webchat web/src/views/WebChatView.tsx web/src/views/webchat tests/plugins/ext-webchat.test.ts tests/plugins/ext-tts.test.ts tests/engine/live-turn.test.ts` 和定向 `git diff --check` 通过。核对 [试聊入口](../../web/src/views/WebChatView.tsx) → [历史状态](../../web/src/views/webchat/history.ts) / [检索](../../web/src/views/webchat/HistorySearch.tsx) → 扩展路由 → JSONL。前端验证含静态接线，不代替浏览器交互验证。
- 按分工未运行全量检查、构建或真实服务；未接触运行中数据。
