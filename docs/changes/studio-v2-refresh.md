# Studio v2：接入、配置、会话记录与记忆拆分

## 变更与可观察行为

| 触发条件 | 原行为 | 当前行为 |
| --- | --- | --- |
| 登录并配置机器人 | 接入参数混在配置中心，需要逐层定位 | 机器人列表与连接表单同屏。新建先选 QQ / Telegram，已有配置直接编辑。运行状态取自适配器，不用表单草稿推测已连接。 |
| 打开配置或已撤销的书签 | 文件编辑书签曾指向可视化设置 | 配置页展示分类表单；未知工作台或无效分区返回总览，动作卡含无效路径时整块显示为普通代码。保存、热应用失败和刷新失败分别反馈。 |
| 服务响应缺少统计或拓扑字段 | 用当前页资产估算全局统计，或以空数据代替缺失字段 | 媒体、工作记忆和决策链路报告响应错误。子代理后台任务请求失败可重试；任务服务未运行仍通过 `jobsAvailable` 表示。 |
| 查看平台对话 | 网页试聊不等同于已投递的聊天记录 | 数据与日志 → 对话默认显示筛选和列表，选中后才请求该分区原话和回复。空数据、无匹配和读取失败分别显示。 |
| 卸载长期记忆 | 会话服务与长期能力属于同一插件 | 账本、授权、人格、历史与工作记忆仍可用。长期写句柄失效，取消召回及后台任务，撤销学习工具和采样监听。重新装配不重建会话。 |
| 记忆设为仅读取或仅会话历史 | 运行能力与配置容易混淆 | 前者可召回但不学习，后者也不召回。界面区分实际模式与下次启动配置。两者都保留按原规则入账的历史，不在恢复后补学。 |

## 接口、状态与兼容

- 登录态 `GET /api/status` 增加 `memoryMode`。`GET /api/adapters/onebot/status` 只返回连接模式和状态。`GET /api/conversations` 的筛选、分页和异常语义见[对话卡片](../subsystems/conversations.md)。读取服务缺失时拒绝查询，不能回退到无权限过滤的 SQL。
- `conversation-core` 与 `memory-system` 分别拥有会话和长期路由。配置继续读取 `longTermEnabled` / `learningEnabled`，未设置时保持读写。切换模式需保存并重启，运行时可独立装卸长期提供者。只增账本无破坏性迁移；新记录使用现有列和元数据保存角色、适配器、引用编号与 `sessionOnly`。缺失的旧引用不猜测、不回填。平台角色不参与管理员授权。
- 保留文件和模型的受保护接口、密钥占位符及逐字段校验；不新增匿名接口。平台仍各一套。需要回退时先备份运行数据，恢复配套的后端和静态产物，不回写历史、不删除账本；不支持 `sessionOnly` 的旧版不可用作停学保证。

## 调用链与审查

- `App` → [工作台路由](../../web/src/navigation.ts) → `BotsView` / `ConfigCenterView`。独立插件书签按注册页打开，不迁移书签或本地状态。动作卡在[服务端](../../src/engine/action-card.ts)和[前端](../../web/src/components/ActionCardBlock.tsx)分别校验。`ConversationView` → WebUI 登录门禁 → `readConversations` → `PrivacyWall`。关联[回合编排](../subsystems/runtime-turns.md)与[投递](../subsystems/effect-delivery.md)。
- `createKernel` → [装配](../subsystems/profiles.md) → [账本与长期检索](../subsystems/ledger-privacy-recall.md) → [工作记忆](../subsystems/working-memory.md)。长期能力不再是平台和媒体的启动前提。采样和演化随可写提供者装卸，不通过群角色或 UI 状态授权。

## 验证证据

- `tests/optional-features.test.ts`、`tests/memory-profile.test.ts`、`tests/runtime-profile.test.ts` 验证在途卸载、禁写、原会话存续、只读切换、采样撤销与重装。`tests/studio/conversations.test.ts` 检查分区、引用、鉴权、只读及分页；`tests/adapter-hot-reload.test.ts` 检查连接、重载和恢复。
- `npm run check:plugins` 验证 7 个包、63 个工具、独立开关及冷启动。`npm run check` 全部 12 步通过（238 个测试文件、2484 项测试），包括前后端与文档类型、语义基线、契约、接线和正式构建。
- 此前临时内核和 Chromium 实测 12 个模拟群的列表与预览、桌面及手机布局、取消放弃草稿、OneBot 反向监听和保存记忆模式后运行态不变。未使用外部 QQ / Telegram 凭据测试真实收发，也未向运行中的会话库写入样本。
- 本次路由和响应契约收紧：`node_modules/.bin/vitest run tests/studio/{frontend-slimming,config-center-l3,plugin-config-save,response-contract}.test.ts tests/engine/action-card.test.ts tests/ui-copy-console.test.ts` 共 56 项通过；定向 ESLint 通过。本次未运行全量检查、构建、浏览器或真实服务测试。
