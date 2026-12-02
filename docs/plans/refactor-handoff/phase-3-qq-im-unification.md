# Phase 3：QQ 生态全链路打通与 IM 调度/多模态收敛

> **前置依赖**：Phase 1 + Phase 2（尤其是 P2.1 `timeout.ts` 与 P2.2/P2.3 推理循环）  
> **并行策略**：**P3.1** 先落地（解锁 `adapter-onebot` 白名单与事件归一化），随后 **P3.2**（`ext-qq-actions`）与 **P3.3**（`ext-qq-sense`）并行；**P3.4**（IM 调度与多模态入站）可与 P3.1–P3.3 并行推进。  
> **验收门禁**：QQ 动作端到端集成单测 + 分段/防抖/`steer` 单测 + `npm run check` 全绿。

---

## P3.1 打通 `adapter-onebot` 动作白名单、协议归一化与分段回复修复

### 1. 核验到的真实缺陷
1. **【P0 阻断】50/65 个 QQ 动作必然报 `ACTION_UNSUPPORTED`**：`src/runtime/platform-manager.ts:709-713` 强制检查 `adapter.capabilities.actions.includes(action)`，而 `src/plugins/adapter-onebot/index.ts:496-501` 仅声明了 **15 个动作**，导致 `qq_interact` / `qq_group` / `qq_files` / `qq_account` / 群历史 / 合并转发 / 好友点赞等 50 个动作在运行时 100% 失败。
2. **协议归一化丢信息（`src/plugins/adapter-onebot/normalize.ts`）**：
   - `normalize.ts:130-188` 完全忽略 `type === 'at'`，丢弃对其他人的 `@` 提及文本；
   - `normalize.ts:408-460` 从未给 `mentionsAll` 赋值，导致 `src/engine/nodes/wake-gate.ts:51` 的「忽略 `@全体成员`」形同虚设；
   - `normalize.ts:570-589` 把除 `poke` 外的全部 `notify/*`（`group_name`、`title`、`profile_like`、`input_status`、`gray_tip`）统统压成 `kind = 'notify'`，且 `profile_like` 读 `raw.user_id` 而非 `raw.operator_id`（`userId` 变成 `undefined` → `private:system`），SnowLuma 私聊戳一戳漏读 `raw.sender_id`。
3. **OneBot 分段回复（`segmentedReply`）静默失效且吃掉标点**：
   - `src/engine/nodes/decorate-effects.ts:64-67` 用 `content.split(/[。！？!?]/)` 吃掉全部句末标点且切碎代码块；
   - `src/engine/turn-runner.ts:758-762` 丢弃 `decorated.delaysMs`；
   - `src/plugins/adapter-onebot/send.ts:203-253` 从未读取 `obj.segments`，始终只发单条 `obj.text`。

### 2. 目标文件
- `src/plugins/adapter-onebot/{index,normalize,send}.ts`
- `src/engine/nodes/decorate-effects.ts`
- `src/engine/turn-runner.ts`
- `src/contracts.ts`（`OutboundMessage.segmentDelaysMs?: readonly number[]`）
- `tests/adapters/onebot-*.test.ts`、`tests/engine/decorate-effects.test.ts`

### 3. 详细改造方案
1. **同步 `adapter-onebot` `capabilities.actions` 完整白名单**：
   - 将 `adapter-onebot/index.ts:496-501` 的 `actions` 扩充覆盖全部受支持的标准 OneBot v11 + NapCat/SnowLuma 动作（对齐 P3.2 `ext-qq-actions/defs.ts` 全部合法动作 + `fetch_ptt_text` + 群文件目录动作，仍坚决排除凭据/重启/QQ 空间/私有流式等危险动作）。
2. **修复 `normalize.ts` 入站归一化**：
   - `at` 段：`qq === 'all'` 时设置 `mentionsAll = true`；普通 `@` 保留为可读文本（如 `@<name|qq>`）；
   - `normalizeOneBotNotice` 保留细分子类型：`group_name`、`title`、`profile_like`、`input_status`、`gray_tip`、`group_ban`、`group_admin`、`group_upload`、`online_file_receive`、`online_file_send`、`bot_offline`；`profile_like` 优先取 `raw.operator_id ?? raw.user_id`，私聊戳一戳兜底 `raw.sender_id`；
   - 解析 QQ JSON 分享卡片（`meta.detail_1` / `meta.news`）为可读摘要 `[分享卡片] 标题 | 摘要 | 链接`。
3. **接通 OneBot 分段回复**：
   - `decorate-effects.ts` 改用保留标点的切分（围栏代码块 `` ``` `` 内部永不切分）；
   - `turn-runner.ts` 透传 `segmentDelaysMs`；
   - `adapter-onebot/index.ts` + `send.ts` 遇到 `segments.length > 1`（无图片/视频/转发时）依次逐泡发送：**仅第 1 泡附带 `reply`（引用）与 `at`**，每泡间按 `clamp(delayMs, 0, 5000)` 可取消休眠，返回首泡 `message_id` 入 `sentMessageIds` LRU。

---

## P3.2 `ext-qq-actions` 全面修复与 `qq_enhance` 高价值能力对齐

### 1. 核验到的真实缺陷（对照 `astrbot_plugin_qq_enhance-main` 逐项实锤）
1. **权限倒挂与隐私泄漏（`plugins/ext-qq-actions/permissions.ts`）**：
   - `OPEN_ACTIONS`（69–72 行）错误放行 `get_friend_list`、`get_group_list`、`get_recent_contact`、`get_stranger_info`，**任意普通群友可拉出 Bot 全量好友、群与最近私聊列表**；
   - `set_qq_profile`/`set_qq_avatar`/`set_online_status`/`upload_private_file` 漏登 `ACTION_ROLE`，掉进 `group_admin` 在私聊必被“不在群聊”误杀；
   - `set_group_admin` / `set_group_special_title` 仅卡 `group_admin`（QQ 需 `group_owner`）；`set_group_leave` 给了群主（应仅 `bot_admin`）；`permissions.ts:216` 拦死了 Bot 管理员从私聊跨群管群；`permissions.ts:233` 把机器人自身权限校验封顶在 `group_admin`；缺**目标成员角色层级校验**（防群管踢/禁言同级或群主）；`send_like` 锁死 `bot_admin`。
2. **参数、Schema 与安全缺口（`defs.ts` / `params.ts` / `target.ts`）**：
   - `upload_group_file`/`upload_private_file`/`set_qq_avatar`/`set_group_portrait`/`qq_send` 透传原始 `file`/`image` 路径，**缺少 `isControlledMediaPath` 与 SSRF 校验**；
   - `qq_message` schema（`defs.ts:132`）缺 `user_id`（破坏 `get_friend_msg_history` & `send_private_forward_msg`）；
   - `set_group_sign`（`params.ts:196`）错要求 `content`（NapCat/SnowLuma 群打卡仅需 `group_id`）；缺 `friend_poke`（用了非契约 `send_poke`）；`get_friend_msg_history` 未做方言锚点适配；`get_forward_msg` 发 `{id}` 而非 `{message_id}`；`set_online_status` 无语义名映射与 `battery_status`；`defs.ts:112` 指向不存在的 `media_ocr`；
   - `target.ts:275` `verifyResultBinding` 写死 `allowCrossSession: false` 永久破坏跨群读，且对缺少 `group_id` 的正常转发节点 fail-closed 误杀；
   - `qq_send` 整包 `adminOnly: true`，普通群友无法让 Bot 在当前会话掷骰子/猜拳/发 QQ 表情/分享卡片；`qq_requests`（`ext-qq-notify.ts:231`）`resident: false` 且无 `triggers` 模型调不到；
   - `fmtRes`（`defs.ts:169-173`）粗暴 `JSON.stringify().slice(0, 2000)`，成员列表/群历史只展示 2–3 条就被腰斩。

### 2. 目标文件
- `plugins/ext-qq-actions/{defs,index,params,permissions,target,approval}.ts`
- `plugins/ext-qq-notify.ts`
- `tests/plugins/ext-qq-enhance.test.ts`（或新建对应单测）

### 3. 详细改造方案
1. **权限表全面修正（`permissions.ts`）**：
   - 将 `get_friend_list`、`get_group_list`、`get_recent_contact`、`get_stranger_info`（查非本人）从 `OPEN_ACTIONS` 移入 `ACTION_ROLE` 标为 `bot_admin`；
   - 显式补登：`set_qq_profile`/`set_qq_avatar`/`set_online_status`/`upload_private_file`/`set_group_leave` → `bot_admin`；`set_group_admin`/`set_group_special_title` → `group_owner`（同时取消第 233 行 `Math.min(..., group_admin)` 封顶，校验 Bot 自身亦为群主）；`upload_group_file`/`delete_group_file`/`set_group_portrait`/`set_group_sign` → `group_admin`；`send_like` 放宽为允许私聊本人点赞（他人仍限 `bot_admin`）；
   - 允许 Bot 管理员在 `allowCrossGroup === true` 且显式指定 `group_id` 时从私聊执行群管动作；
   - 对 `set_group_ban`/`set_group_kick`/`set_group_card`/`set_group_special_title` 增加**目标成员角色层级校验**（调用者非 `bot_admin` 时，禁止操作角色权重 ≥ 自己的成员）。
2. **协议参数与安全补齐（`defs.ts` / `params.ts` / `target.ts`）**：
   - `qq_message.props` 补 `user_id`；`set_group_sign` 移除 `content` 必填（下线非契约 `send_group_sign`）；`qq_interact` 补 `friend_poke`（兼容 `send_poke` 别名）；`get_friend_msg_history` 接入 `detectDialect()` 适配 SnowLuma `message_id`；`get_forward_msg` 发送 `{ message_id }`；`set_online_status` 增加语义枚举映射（`online`/`qme`/`leave`/`busy`/`dont_disturb`/`invisible`）+ `battery_status`；移除 `media_ocr` 假提示；
   - 给 `upload_*_file`/`set_*_avatar`/`set_group_portrait`/`qq_send` 的 `file`/`image` 强制校验受控路径（工作区/`MediaVault`）或 `net-guard` 合法公网 URL；
   - 修复 `target.ts:275` 透传 `allowCrossSession: options.allowCrossGroup === true`；对 `get_forward_msg` 的节点归属允许在调用方已持有当轮合法 `res_id` 时放行无 `group_id` 节点（仍拦截明确属于其他群/私聊的节点）；
   - 按产品策略把 `friend` 纳入 `DEFAULT_PACKS`（`file` 补齐 `create_group_file_folder`/`delete_group_folder`/`move_group_file`/`rename_group_file`，可按需启用；`account`/`media` 保持显式开启，并更新 `schema.fields.enabledPacks.help` 列出全部 10 包）；
   - `qq_requests` 补齐 `triggers`（如 `['申请', '加群', '好友申请']`）并用短数字 `request_id` 遮蔽长 `flag`；
   - **从 `qq_enhance` 吸收的 3 项高体感增强**：
     1. 对当前会话的 `qq_send` 放开普通成员发送安全结构化段（`dice`/`rps`/`face`/`share`/`music`，跨会话仍严格 `bot_admin`），发完 `dice`/`rps` 后自动调 `get_msg` 回读真实点数返回给模型；
     2. 列表/历史类结果（`get_group_member_list`/`get_group_msg_history`/`get_friend_msg_history`/`get_friend_list`/`get_group_list`）增加紧凑摘要格式化 + 游标分页（`cursor`/`page_size`），告别 2000 字截断；
     3. `qq_send` 跨会话主动发送成功后，在目标 `scopeKey` 写入一条 `<cross_session_origin>` 旁白原子（不唤醒目标 LLM），防止对端回复时失忆。

---

## P3.3 `ext-qq-sense` 感知黑洞复活与富组件解析升级

### 1. 核验到的真实缺陷
1. `ext-qq-sense/index.ts:364-367`：`mode === 'context'` 只发 `ctx.emit('bot/message-observe', syntheticEvent)`，v2 全仓无入库监听者——5 类默认感知（撤回原文、戳他人、进退群、申请、名片/群名/头衔/精华/表情回应）100% 掉黑洞。
2. `ext-qq-sense/parser.ts:3`：猜拳 `1=石头, 3=布` 写反（真实 QQ：`1=布, 2=剪刀, 3=石头`）。
3. `ext-qq-sense/parser.ts:4, 35-48`：`flash_transfer`/`online_file` 多了下划线永远不匹配；`miniapp` 读错字段（应在 `d.data` JSON 内）；缺 SnowLuma/NapCat 随机表情 `358(骰子)/359(猜拳)/114(篮球)` 的 `resultId`；缺 NapCat `walletElement` 真红包检测；仅内置 6 个系统表情名。
4. `ext-qq-sense/index.ts:381-389`：`TurnRule` 对所有 `synthetic` 通知一刀切 `allowedTools: []`，导致被戳唤醒时无法当轮回戳；防伪标签仅洗了 `event.text`，引用/转发展开后绕过清洗；缺少解释 `<qq_verified_components/>` / `<qq_message_id/>` 语义的系统说明。

### 2. 目标文件
- `plugins/ext-qq-sense/{index,parser}.ts`
- **新增** `plugins/ext-qq-sense/face-names.ts`（精简高频 ~120+ QQ 系统表情映射表 + `lookup_face` 或按需解析）
- `src/engine/turn-runner.ts`（确保引用/转发展开后的文本同样清洗伪造 `<qq_verified_components/>` / `<qq_message_id/>` 标签）

### 3. 详细改造方案
1. **彻底复活 `mode === 'context'`**：
   - 将 `index.ts:364-367` 改为经 `ingress.submit({ ...syntheticEvent, isAtBot: false, isReplyToBot: false })` 进入 `TurnRunner`（Node 1 写 `atoms`，Node 2 命中 `observe_branch` 标 `meta.observed = true` 不唤醒 LLM），使撤回原文与全部 5 类通知立即可被 `WorkingMemory` 近期现场窗读取；
   - `msgCache` 键改为 `${event.platform}:${event.messageId}` 防跨适配器碰撞。
2. **修复 `parser.ts` 全部解析 Bug**：
   - 修正 `RPS = { '1': '布', '2': '剪刀', '3': '石头' }`；
   - 修正 `case 'flashtransfer': case 'onlinefile':`（兼容带下划线写法）；
   - 正确解析 `miniapp` 的 `d.data` JSON（提取 `title`/`desc`/`url`）；
   - 解析 `face` id `358`/`359`/`114` 的 `resultId`；检测 `raw.walletElement` 真红包；提取 JSON 卡片中的 URL/BVID/联系人名片；接入高频系统表情表；
   - 补齐 `group_ban`/`group_admin`/`profile_like`/`group_name`/`group_upload`/`bot_offline`/`emoji_like` 等通知详情文案。
3. **精细化 `TurnRule` 与防伪闭环**：
   - 对 `request/*` 通知继续保持 `allowedTools: []` 防注入；对 `poke`（戳机器人唤醒）放行 `['qq_interact', 'send_meme', 'memory_recall']`，让“被戳回戳”自然工作；
   - 对 `expandMessageReferences` 产出的引用/转发文本同样剥离伪造 `<qq_verified_components/>`/`<qq_message_id/>` 标签；
   - 群聊近期现场窗中对 `@Bot` 发言加 `[向你提问]` 标记。

---

## P3.4 IM 调度收敛（防抖真合并 + 受控 `steer` + 锁外拉取 + SQLite 去重）与多模态入站升级

### 1. 核验到的真实缺陷
1. **防抖假合并**：`actor.ts:176-182` 把同人连发碎句合并进 `bucket.jobs[]`，但 `turn-runner.ts:822-829` 用 `for` 循环依然连调 N 次 LLM；且 `debounceMs` 硬编码 `150ms` 太短。
2. **缺多轮工具循环中的受控 `steer`**（注意：严禁学 AstrBot 允许跨用户群聊 `steer`）。
3. **入站媒体全有或全无降级 + 240s 富化撞墙 + 不支持通用文件**：`ingress.ts:170-174` 4 个附件坏 1 个就清空全组 `media: []`；`media-ingest.ts:357-369` 4×60s 串行打穿看门狗；`platform-manager.ts:432` 拒绝非音图文件；`reference-context.ts:70` 引用图片只输出 `[图片×N]` 不传 VLM、缺 `com.tencent.multimsg` 降级与 `fetch_ptt_text` 无 ASR 兜底；`platform-manager.ts:294` 去重仅存内存 LRU 重启即丢。

### 2. 目标文件
- `src/engine/{actor,turn-runner,reason-loop,ingress,reference-context}.ts`
- `src/runtime/{platform-manager,media-vault,media-ingest}.ts`
- `src/ledger/schema.ts`（`inbound_dedupe` 表）
- `src/engine/builtin-tools.ts`（按需工具 `read_inbound_file`）

### 3. 详细改造方案
1. **防抖真合并（`turn-runner.ts:822-829`）+ 可配防抖窗（默认 `800ms`）**：
   - 同一 `bucket.jobs` 内同 `actorUid` 的多条普通消息全部逐条写 `atoms`，然后合并正文与媒体，**仅触发 1 次 `runReasonLoop`**。
2. **受控安全边界 `steer`（融合 DSH 三态 + AstrBot 回执，封死跨人劫持）**：
   - 显式三态：`inject`（`observe_branch`）、`followup`（默认队列）、`steer`（**仅当**：目标 `scopeKey` 正处于活跃多轮 `reason-loop` + 入站为纯文本非斜杠 + **`event.senderId === activeTurn.actorUid || ctx.auth.isAdmin(event)`**）；
   - `ActorScheduler` 持有该回合的 `steerQueue`（上限 5 条）与回执 Promise；`reason-loop.ts` 在工具批次结束后安全边界抽取，先写 `atoms` 再以 `[同用户追问]`/`[管理员插话]` 注入下步并 resolve `consumed=true`；若回合已结束则 resolve `false` 自动转回 `followup` 队列，共用 `actor` 看门狗绝不死锁。
3. **持久化去重 + 锁外拉取 + 多模态升级**：
   - 新增 SQLite `inbound_dedupe(adapter_id, message_id, received_at)`（7 天 TTL 清理），重启预热 LRU；`ingress.ts` 不再静默吞掉 `runner.submit` 异常；
   - `ingress.ts` 改为**逐项过滤**不合法附件，保留其余合法项；`media-ingest.ts` 用 `createDeadline(signal, 25_000, 'MEDIA_INGEST_BUDGET')` 并行度 2 富化，无 ASR 模型时对 QQ 语音可回退调 OneBot `fetch_ptt_text`；
   - `MediaVault` 新增 `role: 'file'`（≤20MB，严守 `PrivacyWall`），入站生成 `[文件 #<assetId> <name> (<size>)]`，提供 `read_inbound_file({ assetId })`（强制过 `PrivacyWall`）；
   - `expandMessageReferences` 返回 `{ text, images }`（最多 3 张，按已探测方言单次 `get_image`），`turn-runner` 自动升级 `vision` 传给模型；`get_forward_msg` 失败时解析 `com.tencent.multimsg` JSON 卡片兜底。

---

## 本阶段随代码同 PR 同步更新的现网文档

- `docs/ONEBOT_COVERAGE.md`：同步最新动作数、能力包默认开启状态与方言差异。
- `docs/architecture/runtime.md`：更新防抖真合并、受控同人 `steer`、OneBot 分段发泡、引用图片透传 VLM 与 `inbound_dedupe`。
- `docs/architecture/memory-ops.md`：补充 `MediaVault` `role='file'` 通用文件留存。
- 运行 `npm run docs:contract` 刷新 `docs/PLUGIN-CONTRACT.md`。
