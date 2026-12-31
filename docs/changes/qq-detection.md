# QQ 社交与感知 · OneBot 能力检测

## 变更与触发条件

[平台装配](../subsystems/profiles.md)与[回复投递](../subsystems/effect-delivery.md)的边界保持不变。启用 `ext-qq-notify` 并挂载其 WebUI 页面后，打开「QQ 社交与感知 → 能力检测」或点击「只读刷新」时查询一次；不轮询，不随聊天回合触发。原有申请、感知、审计入口不变。

| 情况 | 原行为 | 现行为 |
| --- | --- | --- |
| 查看可用性 | 可查看动作包和连接，但无法逐个核实媒体声明 | 同屏列出实例、连接、实现、版本与图片/语音声明，选中查看账号、运行状态和查询问题 |
| 停用或断线 | 无逐实例诊断 | 已知未连接、未注册或本地未允许的查询不执行；中途断线单独标明，不切换账号 |
| 缺字段、异常或超时 | 无逐项结果 | 不猜测支持；保留其他查询结果，允许手动重试。平台未装配和未发现实例分别提示 |

## 接口、来源和判读

- [QQ 页面](../../web/src/views/extensions/QqSocialView.tsx)挂载[检测组件](../../web/src/views/extensions/QqDiagnostics.tsx)，通过已有鉴权扩展路由 `GET /api/ext/ext-qq-notify/diagnostics` 调用 [inspectQQ](../../plugins/ext-qq-notify.ts)。响应为 `ok, checkedAt, platformAvailable, tools, actions, instances`。无新增配置、写入、持久化或迁移。
- 将 [fleet.connections](../../src/plugins/bots/fleet.ts) 与 [PlatformManager.listAdapters](../../src/runtime/platform-manager.ts) 按适配器 ID 合并。仅向匹配 `onebot` / `qq` 或 `onebot-<id>` / `qq-<id>` 的注册实例发起查询。连接为 WebSocket 状态，`online` 为 QQ 在线状态；“可访问”指至少一项返回非空数据且未报告断开，不代表账号在线。未装配生命周期时保留已注册实例，连接状态可能未知。
- 「工具 / 操作」来自 `pipeline.listTools()` 中 `ext-qq-actions` 注册的工具数（含管理工具）与 `action` 枚举去重数。注册、权限、适配器白名单和协议端支持是不同概念。未启动动作插件时为 0，不阻断协议检测。
- 按 [OneBot v11 公开 API](https://github.com/botuniverse/onebot-11/blob/master/api/public.md) 仅并行调用 `get_version_info`、`get_login_info`、`get_status`、`can_send_image`、`can_send_record`，参数均为空，不接受用户指定动作。[原生适配器](../../src/plugins/adapter-onebot/index.ts)仅解包成功回执，未连接与超时错误分别附 `ADAPTER_DISCONNECTED`、`ACTION_TIMEOUT`。`callRawAction` 单项等待上限 2500 ms；并发刷新共用在途请求，卸载时取消等待，迟到结果不更新页面。仅选取展示字段，不返回原始错误、连接凭据或整个协议响应。
- 媒体仅认 `yes` 的布尔值；两项均为真且未报告断线、离线或运行异常才计入“两项支持”。明确否定单列受限，其余待确认。**未试发图片或语音**，不验证编解码、权限、文件、群管、戳一戳或历史消息。感知事件也不代表操作可执行。
- [参考插件的适配选择](https://github.com/rytte/astrbot_plugin_qq_enhance/blob/b9fc009024b337debd7e3e5c70074cadd523a637/providers/__init__.py)只接受 NapCat 和 SnowLuma。[项目说明](https://github.com/rytte/astrbot_plugin_qq_enhance/blob/b9fc009024b337debd7e3e5c70074cadd523a637/README.md)列出 NapCat ≥ 4.18.19、SnowLuma ≥ 1.14.22。这不是 OneBot 统一门槛。Kenshio 的[历史消息参数选择](../../plugins/ext-qq-actions/params.ts)按实例识别实现方言，不是版本认证；诊断不按品牌推断能力。
- [NeroNet 2.3.3 部署说明第 8 节](https://github.com/RinkaSK/NeroNet/blob/v2.3.3/docs/DEPLOY.md#8-接入-onebot-客户端)区分动作权限与协议实现。群管理、申请处理等有单独权限。适配器仅对 `1404` 且具有明确标记的失败区分 `NERONET_ACTION_DISABLED` 与 `NERONET_ACTION_NOT_SUPPORTED`；查询未实现不等于实际发图或发语音失败。没有真实 QQ 账号实测这些版本，不能据此保证某项群管可执行。

## 验证与审查

- `node_modules/.bin/vitest run tests/plugins/ext-qq-instances.test.ts tests/plugins/ext-qq-social.test.ts tests/plugins/ext-qq-notify.test.ts`：3 个文件、9 项通过。使用临时目录、模拟实例、假时钟及停用的原生适配器，覆盖实例隔离、固定查询集合、无发送、并发去重、未知实现、隐私字段过滤、超时、热移除和刷新。
- 对上述实现文件及多实例测试定向 ESLint 通过。未连接真实服务或读取真实数据，未在此子任务启动全量构建、全量 `npm run check` 或实机浏览器验证。
- 审查结论：调用链只读，不新增发送或审批路径。实际可用性仍依赖协议端答复真实性和运行时权限，页面不会给出全功能兼容结论。
