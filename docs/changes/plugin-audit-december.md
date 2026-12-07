# 插件审查修复记录

| 入口 | 原先的失败行为 | 当前行为与验证 |
| --- | --- | --- |
| governance 启动 | 读取错误会清空规则和陌生会话计数 | 已有文件无法读取或结构损坏时中止启动。新安装允许没有文件。见 `tests/governance.test.ts`。 |
| 普通聊天和斜杠命令 | 会话规则异常可能跳过限制 | 规则异常和超时均终止该次请求。见 `tests/engine/live-turn.test.ts`。 |
| 插件配置 | 损坏的配置可能重新启用扩展，后续保存还可能覆盖原文件 | 管理器保留已生效的配置。既有文件消失或损坏时，单插件保存与 Studio 整表保存均拒绝写入。见 `tests/plugin-manager-config-integrity.test.ts` 和 `tests/webui.test.ts`。 |
| 工具策略 | 重载损坏的策略文件后工具可能恢复可用 | 工具策略无法确认时暂停执行工具，管理员修复文件后可重新加载。见 `tests/plugins/ext-command-mgr.test.ts`。 |
| QQ 操作与申请 | 卸载后可能派发迟到的审批。处理申请时可能覆盖并发到达的申请 | 卸载取消审批，执行前检查实例状态。平台应答后按申请 ID 更新最新状态。见 `tests/plugins/ext-qq-actions-v2110.test.ts` 和 `tests/plugins/ext-qq-notify.test.ts`。 |
| 定时任务 | 已认领的一次性任务可能在排队期间随重载丢失 | 等待实际派发的任务仍然到期，排队时拒绝修改已认领任务。测试使用 SQLite、Actor 和可控制应答时机的适配器。见 [定时任务卡片](../subsystems/cron.md)。 |
| 人格提案回滚 | 回滚旧提案会覆盖更新后的整篇正文 | 只允许回滚提案生效的那个修订，并核对生效正文。后续人工编辑、批准其他提案或改回相同正文均返回 HTTP 409。成功回滚生成新修订。见 `tests/plugins/ext-v215-batch2.test.ts`。 |
| QQ 撤回缓存 | 适配器内的相同消息 ID 可能命中另一会话的原文 | 按适配器、会话与消息 ID 查找原文。测试使用生产事件归一化代码与本地同号样本，线上同号的发生情况尚待验证。见 `tests/plugins/ext-qq-sense.test.ts`。 |

本次改动沿用既有数据库与 JSON 文件格式。回合和插件装配的失败行为详见[回合编排](../subsystems/runtime-turns.md)和[启动与 Profile 装配](../subsystems/profiles.md)。
