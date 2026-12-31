# QQ 与 Telegram 多实例传输

## 变更摘要

运行时在同一宿主内挂载多个 OneBot 或 Telegram 时，各实例按自己的平台 ID 收发、按自己的网络建立会话。未指定 `instanceId` 的旧入口沿用默认值。涉及[装配](../subsystems/profiles.md)、[回合入口](../subsystems/runtime-turns.md)和[回复投递](../subsystems/effect-delivery.md)。

## 可观察行为

| 情况 | 改动前 | 改动后 |
| --- | --- | --- |
| 默认 QQ 与 Telegram | `onebot` → `qq`；`telegram` → `telegram` | 不变。默认 QQ 事件仍用 `group:42` 一类的两段会话键，默认 Telegram 仍用 `telegram:private:42`。 |
| 另挂 `work` | 同名服务或适配器冲突 | `onebot-work` → `qq-work`，`telegram-work` → `telegram-work`。`event.platform` 为左侧 ID，附加实例的 `sessionId` 与 `scopeKey` 都带右侧网络前缀。 |
| 同群、同用户、同消息号 | 没有并行同协议实例 | 去重、引用、预回应、命令回复和通知按实例区分；未指定适配器的出站仍按网络选择。 |
| 同一宿主重复使用 Telegram 令牌 | 若多个轮询者同时启动，可能争用更新游标 | 启用后按去除首尾空白的令牌排他；重复者不启动，状态报错，要求首连成功时抛错，不回显令牌。 |
| 卸载、替换 | 迟到的注销回调可移除同 ID 新注册项 | 只移除原注册对象；媒体校验中已更换适配器的入站不派发、不记去重。 |

## 接口与状态

- `instanceId` 首字符为小写英文字母，其余为小写英文字母、数字或下划线，最长 24 个字符；非法值在启动连接前拒绝。`OneBotAdapterService` / `TelegramAdapterService` 均暴露 `status()` 和 `updateConfig()`。默认实例提供原全局服务；附加实例仅通过挂载参数 `onInstanceReady(service)` 返回句柄，这个回调不代表首连已成功。策略更新不会重命名实例。
- 原有消息去重表已有 `adapter_id`，无需迁移。QQ 申请仍保存在原列表，默认 OneBot 的申请 ID 保持不变，附加实例的申请 ID 加平台前缀。同一实例 ID 是持续身份，换账号不要复用仍有历史、授权或待处理申请的 ID。
- 每个 OneBot 连接拥有独立的动作回执表、发送取消源和群名/消息缓存；卸载会取消本实例入站。每个 Telegram 传输对象拥有自己的轮询游标和取消信号；临时图片仍每次创建私有随机目录，消费结束清理。令牌占用在轮询结束或插件释放时撤销，保护仅限本宿主，不协调其他进程。异常退避和重启后的协议游标策略不变。

## QQ 扩展边界

- [动作](../../plugins/ext-qq-actions/index.ts)在成员身份检查和协议探测前核对事件平台、会话与已注册网络。附加 QQ 仅开放权限表普通成员级、非高危的动作，仍受原目标绑定与发送权限限制。群管、账号管理、高危动作和 `/qq` 默认审批、审计命令不对附加实例开放。非 QQ 来源、缺少事件、实例离线或网络不符时拒绝，不借用默认号执行。默认审批只向申请时的适配器重放。
- [感知](../../plugins/ext-qq-sense/index.ts)按来源区分机器人身份、撤回缓存、合成事件和响应冷却；附加实例不走旧 `qq` 网络的 OneBot/Milky 兼容投递。聊天工具只能查看或清理本账号事件，多账号时全局配置由控制台管理。感知规则、忽略群列表和控制台时间线仍是插件级配置及视图。
- [申请通知](../../plugins/ext-qq-notify.ts)按来源去重并将决定交给原适配器。附加实例只通知本平台登记且通过 `ctx.auth.isAdmin` 复核的管理员；聊天只列本平台申请，已鉴权控制台保留汇总视图。没有为附加实例复制默认管理员。

## 实现与审查

[路由派生](../../src/engine/scope.ts) → [OneBot](../../src/plugins/adapter-onebot/index.ts) / [Telegram](../../src/plugins/adapter-telegram/index.ts) → 各自归一化、`ingress.submit` 与[平台枢纽](../../src/runtime/platform-manager.ts)。核对了消息与通知两条入站、命令回复、平台动作、回合反应以及插件卸载；没有更改 outbox 幂等协议。管理层配置保存及回滚由适配器生命周期负责。

## 验证证据

- `npx vitest run tests/adapter-instances.test.ts tests/adapter-onebot*.test.ts tests/adapter-telegram*.test.ts tests/adapters/onebot-p31.test.ts tests/runtime/platform-manager.test.ts`：10 个文件、151 项通过。新测使用两个本地反向 WebSocket、模拟 Bot API 和独立临时图片；覆盖同号消息、回执、热更新、令牌占用与释放、旧实例迟到清理。
- `npx vitest run tests/plugins/ext-qq*.test.ts tests/plugins/ext-v215-batch2.test.ts`：9 个文件、105 项通过；包括同号申请、离线拒绝、方言、撤回、戳一戳和管理员隔离。
- 变更文件定向 ESLint 和 `git diff --check` 通过。未连接真实账号或使用真实用户数据。无全量构建；仓库级检查由集成阶段统一执行。
