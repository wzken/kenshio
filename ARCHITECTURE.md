# Kenshio v2 架构总览

Kenshio 在一个 Node.js 应用进程中运行平台适配器、对话引擎、记忆服务和 Studio。外层守护进程负责拉起和重启应用；模型可以在本机或远端，沙箱任务由独立执行进程处理。一个部署可接入多个机器人账号，但仍由同一套控制台和存储管理，不是多租户托管服务。

- **第一次部署**：看[快速开始](./README.md)和[容器部署](./docs/container.md)。
- **写扩展**：从[插件指南](./docs/guide/plugin-dev.md)和 [SDK 契约](./docs/PLUGIN-CONTRACT.md)开始。产品版本为 v2，`CONTRACT_VERSION = 3` 标识插件接口，不是产品主版本。
- **改核心**：先读[工程约束](./AGENTS.md)，再按下方调用路径查[子系统卡片](./docs/subsystems/README.md)。

## 启动：谁提供哪些能力

`npm start` 运行 [boot.mjs](./boot.mjs)。它以 Node 权限参数启动 [kernel.ts](./src/kernel.ts)。内核读取配置，然后依次装配三组插件。这里的 **Profile** 是有顺序的插件清单，包括插件实现、配置、应提供的服务以及可选的配置热更新回调。

```mermaid
flowchart TD
  Boot["Boot：守护与崩溃保护"] --> Kernel["Kernel：读取配置"]
  Kernel --> Foundation["Foundation：认证、存储、模型路由、工具管线"]
  Foundation --> Memory["Memory：会话核心与可选长期记忆"]
  Memory --> Runtime["Runtime：插件管理、Studio、平台与回合服务"]
  Runtime --> Check{"已选服务和依赖是否就绪？"}
  Check -->|否| Stop["释放已挂载资源并报告启动失败"]
  Check -->|是| Load{"是否启用扩展加载器？"}
  Load -->|是| Plugins["插件管理器发现并加载本地扩展"]
  Load -->|否| Core["仅运行已装配的内置服务"]
```

[装配器](./src/plugin-profile.ts)在**各阶段**检查插件激活状态和服务归属。选中的内置服务启动失败会中止装配；单个业务扩展加载失败则可在「插件」里单独诊断。安全模式默认跳过业务扩展自动加载，不会绕过数据库或配置格式校验。

| 代码入口 | 职责与边界 |
| --- | --- |
| [Foundation](./src/foundation-profile.ts) | 生命周期、日志、审批、认证、SQLite、模型路由、内置向量服务和工具管线。Linux 本地沙箱按环境启用。 |
| [Memory](./src/memory-profile.ts) | `conversation-core` 提供账本、会话授权、人格、近期历史和工作记忆。`memory-system` 按模式增加召回、学习和索引维护。 |
| [Runtime](./src/runtime-profile.ts) | 默认先安装插件管理器，再安装 WebUI、平台、媒体、治理、回合、任务和适配器等。自定义部署可以省略 WebUI。 |
| [原生宿主](./src/host/context.ts) | `Context` 提供服务与事件；插件作用域持有注册项、订阅和清理函数。依赖消失时先清理消费者，依赖恢复后可重新激活等待中的实例。 |

## 回合：一条消息如何变成回复

1. **接收和寻址**。[平台管理器](./src/runtime/platform-manager.ts)区分传输地址 `endpoint`（从哪个适配器发）与会话键 `scopeKey`（在哪个范围读写）。例如 `qq:group:123` 和 `web:private:123` 不共用会话。附加机器人使用独立网络前缀，群内按发送者隔离时，记忆分区也可以比投递目标更细。
2. **调度和门控**。[Actor](./src/engine/actor.ts)按作用域串行执行。[状态图](./src/engine/graph.ts)依次处理入站、唤醒、治理和内容安全。未唤醒的群聊可以只旁听，遭拒的回合不能进入模型推理。斜杠直通可以跳过上下文编译与模型调用，但不跳过权限检查。
3. **编译与推理**。[回合执行器](./src/engine/turn-runner.ts)收集允许读取的上下文和工具，[推理循环](./src/engine/reason-loop.ts)通过[模型路由](./docs/subsystems/llm-router.md)选择主备候选。工具调用受作用域、管理员身份、守卫和审批约束，群管理员不自动成为 Bot 管理员。
4. **装饰与投递**。[EffectDispatcher](./src/engine/effects.ts)在发送前登记 `effect_outbox`。平台确认送达，才按快照写入应入账的助手回复；结果未知时记录 `delivery_unknown`，不盲目重发。网络投递与 SQLite 写入不是一个跨系统事务。详见[投递与恢复](./docs/subsystems/effect-delivery.md)。

排查「没回复」时，先在「记忆与媒体 → 决策链路」查本轮经过的节点，再区分是否唤醒、是否被守卫拦截、是否调用了模型、平台是否确认收到。`turn_traces` 记录执行轨迹，不能替代消息账本或投递回执。

## 记忆：写入与读取是两条路径

能看到近期聊天，不代表这些话进入了长期记忆。反过来，切换为仅读取也不会抹去已有事实。下图只画与会话记忆有关的路径，后台学习不阻塞当前回复。

```mermaid
flowchart TD
  Input["允许入账的会话原话"] --> History["会话账本：utterance"]
  History --> Recent["近期窗口"]
  History --> Learn{"允许学习且来源合格？"}
  Learn -->|否| Skip["不进入后台学习"]
  Learn -->|是| Distill["按会话、可见性和人格分区蒸馏"]
  Distill --> Facts["事实与来源证据，冲突按策略待审"]
  Query["本轮查询与访问者身份"] --> Wall{"会话与人格上下文有效？"}
  Wall -->|否| Deny["拒绝读取，不退回公开查询"]
  Wall -->|是| Filter["按可见性、作用域和人格分区检索"]
  Facts --> Filter
  Filter --> Hits["排除失效事实，按预算选取结果"]
  Hits --> Frame["组装四段工作记忆"]
  Recent --> Frame
  Frame --> Model["模型请求"]
```

- **访问范围**：[隐私墙](./src/ledger/privacy.ts)同时核对网络、会话类型和作用域。有效群聊可读公开及本群共享内容；私聊可读公开、本人私聊，以及同一网络中成员授权仍有效的群共享内容。群授权默认 30 天，收到退群通知即撤销相应授权。共享记忆与独立人格分区另行过滤。
- **事实更正**：[账本](./src/ledger/schema.ts)保护原话和事实正文。`DERIVED_FROM` 指向证据，`SUPERSEDES` 从新事实指向旧事实；旧事实退出活跃检索，原记录仍可核对。核心块仅通过显式编辑或批准草稿更新。
- **模式**：「记忆与媒体 → 记忆设置」保存并重启后生效。读写与学习允许后台蒸馏；仅读取可召回已有记忆；仅会话历史不注入长期记忆。后两种模式下入账的原话标为 `sessionOnly`，恢复学习后也不补学。详见[模式与授权](./docs/subsystems/ledger-privacy-recall.md)。
- **上下文预算**：[四段工作记忆](./docs/subsystems/working-memory.md)依次是稳定前缀、近期窗口、动态召回和当前消息。时间、检索结果等变化内容放在后段。实际缓存命中由上游模型服务报告，不承诺固定比率。

## 数据与信任边界

| 位置 | 保存什么 | 运维注意事项 |
| --- | --- | --- |
| `data/memory.db` | SQLite 账本、关系、人格、审核、媒体元数据、索引、执行轨迹和投递状态 | 使用一致性备份。已有库结构不符时停止，不能靠删除数据库解决。 |
| `data/media/blobs/`、`data/workspaces/` | 媒体原件、按会话分区的文件 | 文件不在数据库里。Compose 使用单独的工作区卷，备份时也要覆盖它。 |
| `data/plugin-data/`、`data/plugin-history/` | 插件持久数据（包括 WebChat 消息文件）、插件代码快照 | WebChat 界面历史与会话账本不是同一份数据。卸载时核对[清理范围](./docs/changes/plugin-removal.md)。 |
| `data/` 下的配置、`plugins/`、`core/` | 配置与凭据、扩展源码、守护状态 | 保护密钥；维护备份不涵盖整套部署，恢复要求应用版本完全一致。见[存储与运维](./docs/architecture/memory-ops.md)。 |

**业务插件是受信代码。** 安装预审不执行插件，但启用后插件和内核同进程运行。`#kenshio/sdk`、静态检查、Node 权限参数与扩展页 iframe 各自约束不同环节，都不是插件源码的进程隔离。只安装已核实来源的插件。脚本沙箱也不用于隔离插件本身。

## 按问题查源码

| 问题 | 代码 | 分册 |
| --- | --- | --- |
| 增删服务、排查启动失败 | [src/host](./src/host)、[src/plugins](./src/plugins) | [装配与 SDK](./docs/architecture/foundation.md) |
| 消息路由、上下文、工具与模型 | [src/runtime](./src/runtime)、[src/engine](./src/engine) | [回合与运行时](./docs/architecture/runtime.md) |
| 事实更替、媒体资产、备份恢复 | [src/ledger](./src/ledger)、[维护插件](./plugins/ext-maintenance.ts) | [记忆与运维](./docs/architecture/memory-ops.md) |
| 控制台路由、扩展页与审批 | [src/studio](./src/studio)、[WebUI 服务](./src/plugins/webui)、[前端](./web/src) | [Studio 与验证](./docs/architecture/webui.md) |
| 验证场景、回归与隔离 | [src/eval](./src/eval)、[测试](./tests) | [评估体系](./docs/architecture/EVAL-SYSTEM.md) · [多账号与租户边界](./docs/architecture/TENANT-SEAMS.md) |
