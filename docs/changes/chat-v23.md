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

工作区下载按[交付时的文件版本](workspace-access.md#交付版本与继续编辑)核实；工具输出与受控语音按本会话的助手发布记录复核，不再限定最近 100 条。[语音播放](../../web/src/views/webchat/MessageAttachments.tsx)按需携带鉴权和 `cursor` 读取，缺位置或指向其他消息时拒绝，不倒查全会话。

[产物抽屉](../../web/src/components/ArtifactDrawer.tsx)以前在新消息到达、列表重建时会重新加载同一份预览，图片闪烁并恢复原缩放。现在按会话、路径、消息游标、完整摘要和预览类型区分来源，同一版保持预览和缩放。切换版本、会话或关闭预览会取消[读取请求](../../web/src/views/webchat/deliveries.ts)并释放本地图片地址，迟到的结果或错误不会覆盖新预览或弹出提示。当前版本核验失败仍明确报错，不回退到同名文件。无接口或持久状态变更。

## 消息已收到与重试

此前网页一发出请求就清空输入，断线时无法区分“没发出去”和“已保存但没等到回复”。现在[发送入口](../../web/src/views/WebChatView.tsx)为每次发送生成独立的 `requestId`，短时间发两条相同的文字仍是两条消息。区分以下状态：

| 状态 | 网页怎么处理 |
| --- | --- |
| 尚未发出或保存前明确拒绝 | 保留正文、附件和引用，允许修正后再发。切换对话会先确认是否丢弃。 |
| 编码后请求过大 | 直传附件的 24 MiB 合计限额不含 Base64 开销。发送前按完整 JSON 的 UTF-8 字节数检查 32 MiB 上限。超限不建会话、不锁定草稿，提示分批上传或缩短正文。若收到 HTTP 413，仍先只读对账；明确未收才恢复编辑，核对失败则保留原编号。 |
| 正在确认或网络中断 | 只在本页内存中保留完整请求，不把草稿、文件或引用写入浏览器持久存储。锁定原输入，防止切换会话、重新生成、卡片发送或迟到的响应覆盖草稿；离开页面使用现有未保存提示，主动离开不保证找回。 |
| 已收到 | 仅表示服务器保存了这条用户消息。只有同会话、同请求号、有真实消息锚点的用户行才能清除草稿；POST 回执、SSE `message_saved`、历史与对账接口都按此确认。回复可能仍在生成、被阻止、已中止或执行失败。 |
| 等待回执 | 若 SSE 已确认保存且生成已结束，但 `/send` 的 HTTP 响应尚未返回，可以先写下一条。发送按钮显示「等待回执」且暂不可用；回车会提示草稿未发送。回执结束后手动发送，不自动排队，不清除下一稿，也不解除其他会话的发送锁。 |
| 无法确认 | 回包异常先自动只读对账。点「核对并重试」再次查询，仅明确查无原行时以原编号和原内容提交；查询失败不会重发。若明确放弃核对，原消息仍可能已经收到，重新编辑发送会产生新编号。 |

[服务端](../../plugins/ext-webchat/index.ts) `POST /send` 接受 `requestId`（1–96 个英文字母、数字、`_` 或 `-`）。已有调用方不传时仍走独立发送，不保证网络重试去重。带编号时，以 `[sessionId, requestId]` 派生稳定的入站 `messageId`，等于用户行 `atomId`；在 `ingress.submit` 之前同步核对并追加。新会话先原子保存索引，失败不执行。正文、附件、引用等请求字段摘要仅存于用户行，历史、SSE 和回执不下发摘要；斜杠命令仍只展示命令名。同号不同内容返回冲突；同号同内容只返回原用户行和 `received: true, duplicate: true`，不再次调用工具、不重放助手输出或原命令。失败和取消也不自动重放。

`GET /sessions/:id/requests/:requestId` 在登录门禁内只读核对，禁止缓存。返回 `sessionId/requestId/received`，命中时带原用户 `message`；损坏、无索引的孤立历史等错误返回 `ok: false`，不是“没收到”。[历史读取器](../../plugins/ext-webchat/history.ts)按需从 JSONL 重建编号到字节位置的索引，不保留正文；重启和最近一页之外的请求也可核对。幂等范围为单宿主中仍保留的原会话历史；删除历史也删除这些凭据。不新增数据库或迁移；落盘后、执行前若中断，不能凭保存行推断任务执行过，更不会自动补执行。

[网页对账](../../web/src/views/webchat/receipts.ts)不以 `done`、助手回复或 `tool_end` 确认接收。工具结束只显示「调用结束」，重连快照相同；不根据耗时、沙箱关键词或工具清单宣称业务成功。实际操作以相应业务回执为准，未改变[回合编排](../subsystems/runtime-turns.md)或[回复投递](../subsystems/effect-delivery.md)契约。

新会话第一次连接超时（2.5 秒内未收到 SSE `ready`）时不提交消息；保留草稿，重连只刷新列表，直到服务器确认建档才请求该会话历史，避免把尚未创建的会话报为历史损坏。[文件卡片](../../web/src/views/webchat/MessageAttachments.tsx)按会话、消息游标、路径和完整摘要分别显示下载状态。等待下载期间仍显示版本短摘要，只锁定对应版本，不影响同名的其他版本。

建分支期间仍可起草消息。分支创建成功时重新检查当前输入；若有新稿、附件、引用、读取中的文件、录音、转写或待确认请求，只刷新列表，不自动切换或清空输入。分支已创建，可稍后从列表打开。以上不改变服务端接口、历史格式或执行行为。

## 验证与审查

- **软链根交付与预览：** `node_modules/.bin/vitest run --maxWorkers=1 --silent=true tests/plugins/ext-webchat.test.ts tests/plugins/ext-webchat-preview.test.ts tests/plugins/ext-workspace.test.ts tests/engine/tool-spill.test.ts` 共 128 项通过，相关五个源码和测试文件 ESLint 通过。[交付测试](../../tests/plugins/ext-webchat.test.ts)覆盖配置根及上层软链、原会话和版本校验；[预览测试](../../tests/plugins/ext-webchat-preview.test.ts)在 Node 渲染抽屉，捕获 effect 比对依赖并用替身验证中止、迟到响应和图片地址释放。断网、临时目录验证，未接触真实数据；本轮定向验证不含浏览器、构建或全库检查。

- **请求体与分支复核：** `node_modules/.bin/vitest run --maxWorkers=1 --silent=true tests/plugins/ext-webchat.test.ts tests/plugins/ext-knowledge-base.test.ts` 中网页试聊 106 项通过；相关 ESLint 通过。新增检查覆盖两份 12 MiB 附件编码后超过上限的字节计算、发送前拦截、413 对账和分支回包的静态接线。本次未实测浏览器交互或构建。

- **浏览器问题修正：** 针对回包延迟时发送按钮看似可点、首次重连误报历史失败、同名文件共享下载提示三种现象，更新前端与接线断言。`npx vitest run --maxWorkers=2 --silent=true tests/plugins/ext-webchat.test.ts` 单文件 104 项通过；相关 ESLint 和独立目录 Vite 生产构建通过。接线断言不替代浏览器交互复测。

- **接收对账与版本交付：** `npx vitest run --maxWorkers=2 --silent=true tests/plugins/ext-webchat.test.ts tests/webchat-approval-integration.test.ts`，两文件共 104 项通过。[定向回归](../../tests/plugins/ext-webchat.test.ts)覆盖并发同号、同号冲突、重启、跨页、存储失败、不确定回执、斜杠参数、工作区交付和前端接线；[临时 WebUI 审批](../../tests/webchat-approval-integration.test.ts)覆盖鉴权、等待审批期间读回执与重复审批不重放。核对路径：页面提交 → 用户行与索引 → 入站调度 → SSE / HTTP / 历史对账；收件与业务结果分开。
- 上述变更的定向 ESLint、隔离输出的 Vite 生产构建通过。未连接实际账号或现有数据、未实测浏览器断网场景，按分工未执行全库检查。以下为原历史、检索与分支交付时的验证记录：

- `npx vitest run --silent=true tests/plugins/ext-webchat.test.ts tests/plugins/ext-tts.test.ts tests/webchat-approval-integration.test.ts tests/webui-authdisabled-v2110.test.ts`：126 项通过。`npx vitest run --silent=true tests/engine/live-turn.test.ts -t 'LIVE-01[bc]'`：两个 WebChat 真实回合通过。临时目录覆盖元数据零正文读取、跨块中文与表情、游标续读、检索范围、分支失败回滚与双会话 SSE、语音和工具交稿；反向验证内嵌消息、无 ID、残行、空文件、缺失或无索引的历史不被接管或改写，以及缺会话 ID 和缺语音位置时拒绝请求。
- `npx eslint plugins/ext-webchat web/src/views/WebChatView.tsx web/src/views/webchat tests/plugins/ext-webchat.test.ts tests/plugins/ext-tts.test.ts tests/engine/live-turn.test.ts` 和定向 `git diff --check` 通过。核对 [试聊入口](../../web/src/views/WebChatView.tsx) → [历史状态](../../web/src/views/webchat/history.ts) / [检索](../../web/src/views/webchat/HistorySearch.tsx) → 扩展路由 → JSONL。前端验证含静态接线，不代替浏览器交互验证。
- 按分工未运行全量检查、构建或真实服务；未接触运行中数据。
