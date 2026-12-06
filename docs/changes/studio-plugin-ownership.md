# Studio 路由归属与发布验证

| 边界 | 变更前 | 变更后 |
| --- | --- | --- |
| 启动 | Kernel 从 WebUI 模块读取系统设置、解析插件路径，并处理旧回合开关 | 通用设置与路径规则归入 `src/runtime`。主动能力通过 Runtime Profile 装配 |
| 回合 | 回合执行器读写主动反馈与静默配置 | 主动运行时监听归一化输入，在同一事务内更新反馈和冷却期 |
| Studio | WebUI 持有认知与媒体路由白名单，账本注册 Flow Lens 和主动配置 | Profile 按方法、路径和实现授权。回合、主动运行时、账本、召回、蒸馏及媒体插件各自注册所属接口 |
| 生命周期 | WebUI 通过固定路由识别部分缺席的能力 | 功能卸载后撤销注册，端点返回 404 |

主动反馈在唤醒判断前处理。旧的 `KENSHIO_V2_TURN` 环境开关已移除，主动调度由 Profile 控制。Studio 端点沿用现有路径，统一经过会话鉴权和同源校验。普通扩展在自身的 `/api/ext/<pluginName>/` 命名空间登记路由。流式媒体上传遵循保留端点声明的 MIME 类型与容量上限。

`memory-distill` 从启动配置读取扫描间隔，默认 5 分钟。新设置重启后生效。SQLite 沿用当前表结构和持久化格式。

## 移交给功能所有者的接口与行为

| 原调用 | 现归属 | 验证 |
| --- | --- | --- |
| WebUI 直接挂载 Telegram 状态与连接测试 | `adapter-lifecycle` | 会话鉴权、停用状态和连接测试响应脱敏 |
| WebUI 直接分发模型、审批与任务路由 | `llm-router`、`approval`、`jobs` | 模型配置与向量重建、审批与取消任务、卸载后路由撤销 |
| `turn-runtime` 从 `platform-runtime` 引用 OneBot 语音转写解析 | OneBot 适配器实现 `fetchVoiceTranscript` | WebSocket 动作协议、无适配器时返回空、传递取消信号 |
| 回合内维护备用治理计数 | 治理服务 | 使用单一计数，缺失或无效的计数会阻止回合 |

入口保留 Foundation、Memory 和 Runtime 的必需服务检查。每轮获取召回服务快照，以支持可选服务的启停。

## 验证

- `npm run check` 覆盖装配、卸载、路由授权、上传限制、80 个评测场景和 WebUI 构建。
- `node scripts/smoke/webchat-memory.mjs` 验证自动蒸馏、原文证据、核心块、近期窗口、Segment 3、跨作用域隔离及同卷重建。GitHub Actions 的 `docker-webchat-memory` 作业执行同一脚本。
- 脚本已在 Linux Docker 上实跑通过。每次运行使用新卷，验证结束后清理测试容器和数据卷。
- 真实模型首轮、超时降级、恢复和首字延迟见 [真实模型启动测试](./model-cold-start.md)。
