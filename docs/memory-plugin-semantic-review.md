# 记忆插件装配语义变更记录

## 统一插件后的行为修复

| 触发条件 | 原行为 | 修复后 |
| --- | --- | --- |
| 超过 20 个会话参与蒸馏 | 已处理的活跃会话反复占用扫描名额 | 扫描按最早待处理原话选择可运行的会话和人格分区，复用现有游标及退避时间 |
| 画像模型收到的事实在批准前失效 | 草稿未明确引用的输入可以逃过有效期与可信度复核 | 批准时逐一复核完整输入清单，失败时将草稿标为失效，保留当前核心块 |
| 在 Studio 设置扫描间隔 | 越界值或小数可保存，重启时调度器改用 5 分钟 | 保存前拒绝非法值，接受 1,000 至 3,600,000 毫秒的整数，重启后按所存值调度 |
| 从工作记忆打开星图中的原子 | 切换透镜丢失手选会话与目标 | 透镜共享会话选择，星图按目标 ID 定位 |
| 启动时只存在旧记忆插件配置 | 读取旧条目后改写插件配置文件 | 仅使用 `memory-system` 的设置，缺省时采用 5 分钟 |

调度和审批共用现有账本结构。复核入口见[账本与召回](subsystems/ledger-privacy-recall.md)和[启动装配](subsystems/profiles.md)。定向测试分别覆盖多轮定时扫描、未引用事实失效、配置写入与重启读取。整体验证命令为 `npm run check`。

## 变更摘要

P0 + P1 将记忆能力迁入 Cordis 插件，由声明式 Profile 选择实现。涉及账本、近期窗口、召回、蒸馏、回合引擎和 Studio。

## 可观察行为

| 情况 | 改动前 | 改动后 |
| :--- | :--- | :--- |
| 默认装配 | Kernel 构造并持有记忆实例 | 四个记忆插件提供服务和生命周期 |
| 可选召回或蒸馏未启用 | 主链存在静态引用和隐式构造 | 相关工具、路由及任务随插件装配，聊天继续运行 |
| 已蒸馏原话退出搜索索引 | 近期窗口也排除原话 | 近期策略独立读取原话 |
| 自动蒸馏 | 可以覆盖核心块 | 核心块由显式管理操作拥有 |
| 主动回忆 | 仅文本等非向量路径 | 共用查询向量编码，超时降级 |
| 装配缺少必选服务 | 依赖等待可能未被察觉 | 启动拒绝并释放已装配资源 |

## 接口与状态

- `KernelOptions.memoryProfile` 接收有序插件清单，`RecentHistoryService` 提供可替换窗口实现。
- `DistillResult` 移除自动核心块统计。所有消费者同步调整。
- 原有 SQLite Schema 和追加事务约束继续生效。
- Recall 和 Distill 持有 AbortController、定时器及任务结算逻辑，注销后的晚到结果被丢弃。

## 实现依据

- [记忆 Profile](../src/memory-profile.ts) 与 [Kernel](../src/kernel.ts)
- [近期窗口](../src/ledger/recent-history.ts) 与 [回合引擎](../src/engine/turn-runner.ts)
- [记忆系统插件](../src/plugins/memory-system.ts)及其[召回组件](../src/plugins/memory-recall.ts)与[蒸馏组件](../src/plugins/memory-distill.ts)
- [Studio 注册](../src/studio/memory-registration.ts)
- [记忆子系统](subsystems/ledger-privacy-recall.md) 与 [工作记忆](subsystems/working-memory.md)

## 验证证据

- `npm run check` 成功，2113 项测试通过，80 个评测场景中所有已执行检查通过。记忆评测 30 个场景、117 项检查通过。
- [Profile 集成测试](../tests/memory-profile.test.ts) 覆盖默认装配及蒸馏召回、停用 Recall、停用 Distill、替换近期策略和必选服务缺失。
- [Recall 生命周期测试](../tests/plugins/memory-recall.test.ts) 与 [Distill 生命周期测试](../tests/plugins/memory-distill.test.ts) 覆盖插件重新装配、卸载和晚到写入。
- Prompt Golden、隐私、DAG 不变量、Studio API、类型检查和前端构建通过。
- 测试使用真实 SQLite 和脚本化模型，生产模型服务和实际线上聊天的质量表现尚未测量。

## 后续任务

P3 已实现记忆生命周期、时间锚定、检索排序和离线整合。P4 将 Profile 装配推广到回合引擎、平台和其他运行时服务，并完善定时任务扩展的调度契约。

## P2 记忆质量语义变更记录

| 情况 | 改动前 | 改动后 |
| :--- | :--- | :--- |
| 蒸馏关联与更替 | 模型仅收到本批原话，难以引用旧事实 | 同分区 FTS 活跃候选与批次局部引用，写入时复核目标和证据 |
| 显式更替旧目标 | 已失活目标可能产生无边的新 Claim | 拒绝操作，原子、关系和索引保持一致 |
| 主动回忆 | 返回原话和序列号 | 返回可用于深读的 atomId，新增证据工具 |
| 反复显式回忆 | 通用工具循环上限 | 每轮共享记忆工具调用、执行耗时与正文字符预算 |
| 近期聊天 | 统一 12/8/4000 | 私聊 24/8/8000，群聊 16/10/6000 |

蒸馏 JSON 契约使用 `ref`、`srcRef`、`dstRef` 和 `targetAtomId`，不改变现有 SQLite 表结构。现有模型提示与测试夹具已同步。

### 验证

`npm run check` 通过，2128 项测试全部通过。80 个评测场景的已执行检查全部通过，记忆 30 场景 117 项检查通过。核心模块结构覆盖 159/159。新增工具的 Prompt Golden 已同步且稳定性测试通过。

近期窗口对比使用合成连续对话，私聊 9 次问答后窗口由 1584 增至 2495 字符，群聊 6 次问答及 12 条旁听后由 676 增至 1031 字符。两类测试均保留较早约定。真实模型的正确回答率、实际 Token 开销与缓存命中率有待在线测量。
## P3 记忆生命周期与排序

| 功能 | 实现 |
| :--- | :--- |
| 临时态 | Schema v8 新增不可变有效期，到期退出当前召回。保留历史原文。 |
| 中文时间锚定 | 从消息时间和配置时区确定性解析常见相对日期。 |
| MMR 和关系扩展 | 五路融合后多样性排序，加权双跳图谱查询逐跳校验权限。 |
| 访问强化 | 显式调用批量记录，久未访问的长期事实进入冷索引。 |
| 可选 Rerank | Profile 显式启用，复用共享网络校验、熔断、解析和本地降级。 |
| 离线整合 | 蒸馏插件按周期进行有界候选发现、模型判定及追加更替。 |
| Studio | 图谱显示事实有效期、活跃状态与显式访问统计。 |

有效期使用 Claim 层时间戳。完整的历史双时间轴查询保留为独立设计议题。记忆质量和外部精排的线上收益仍需真实负载实测。
### P3 验证

全量 npm run check 成功，2143 项测试全部通过。80 个评测场景中已执行检查全部通过，其中记忆场景 30 个、117 项检查。核心模块结构覆盖 162/162。

## P4 运行时装配与定时任务

| 情况 | 改动前 | 改动后 |
| :--- | :--- | :--- |
| 默认运行时装配 | Kernel 直接构造运行时能力并注册回调 | 按 `runtimeProfile` 装配，插件各自持有服务、注册和清理 |
| 回合停止 | Kernel 持有平台入站回调与回合关闭逻辑 | 回合插件撤销入站订阅并等待 Actor、runner 关闭 |
| 同批定时任务 | 仅以认知作用域分组 | 按实际目标与动作分组，Agent 额外区分模型 |
| Cron 下次触发 | 逐分钟搜索，稀疏表达式可能不在搜索窗口内 | 按候选日与分钟跳转，覆盖夏令时及跨非闰世纪的闰日间隔 |
| 权限复核异常 | 异常可能中断整批处理 | 拒绝相应的聊天任务并继续处理其他任务 |

`KernelOptions.runtimeProfile` 接收有序的运行时插件清单，默认清单包含 `chat-config`。省略该条目后，配置工具在启动时不注册，Studio 将插件显示为 disabled。Cron 持有自己的 SQLite 状态、扩展路由和 Studio 页面注册。参见 [运行时 Profile](../src/runtime-profile.ts)、[回合编排](subsystems/runtime-turns.md) 和 [定时任务](subsystems/cron.md)。

### P4 验证

`npm run check` 通过，2153 项测试通过。80 个评测场景的已执行检查全部通过，结构覆盖 169/169，插件契约、API 接线、死接线与 UI 构建均通过。运行时 Profile 测试覆盖缺必选服务、反向释放、默认媒体 Studio 注册、可选服务省略、适配器热重载和 Profile 省略后的禁用状态。生产模型、平台连接和线上延迟仍需部署环境验证。

## P5 Foundation Profile

Kernel 启动时从 Foundation Profile 选择生命周期、日志、审批、认证、存储、模型路由、内置 Embedding 和 Pipeline 的实现。Foundation、Memory 和 Runtime 共用装配器。启用的插件若未激活、未提供其声明的服务，或装配完后缺必需服务，启动失败并释放已挂载的资源。Foundation 插件的配置 Schema 和热更新入口随所选条目进入 Studio。参见 [Profile 子系统卡片](subsystems/profiles.md)。

新增 6 项 Foundation 集成测试，覆盖默认顺序、Studio 元数据、日志热更新、认证实现替换、内置 Embedding 省略、缺依赖与失败清理。`npm run check` 通过，2160 项测试通过，80 个评测场景的已执行检查均通过。结构覆盖为 169/169，UI 构建成功。参见 [Foundation 集成测试](../tests/foundation-profile.test.ts)。

### WebUI 和本地沙箱装配

| 情况 | 改动前 | 改动后 |
| :--- | :--- | :--- |
| WebUI 启动 | Kernel 单独挂载，监听结果由回调报告 | 默认 Runtime Profile 首先装配 `webui` 与 `pluginManager`。端口绑定失败会中止启动 |
| Runtime 后续条目失败 | 启动清理触发 HTTP 关闭 | 装配器等待 WebUI 监听器释放，随后清理其他阶段的资源 |
| Linux 启用本地沙箱 | Kernel 在根上下文直接提供服务 | Foundation Profile 挂载 `local-sandbox`。fiber 卸载中止运行并等待在途调用结束 |

自定义 `KernelOptions.runtimeProfile` 需要包含提供 `webui` 和 `pluginManager` 的条目。调用方用 `await ctx.plugin(...)` 等待 WebUI 服务激活，`onListening` 报告绑定端口。SQLite 和配置文件格式沿用。

回归测试覆盖端口冲突、后续插件失败后释放监听端口与关闭数据库、沙箱调用取消与排空。`npm run check` 通过 2164 项测试。80 个评测场景的已执行检查全部通过，结构覆盖为 170/170，UI 构建成功。沙箱生命周期测试使用替身 runner，Linux 隔离执行需要在目标平台验证。参见 [Runtime Profile 测试](../tests/runtime-profile.test.ts) 和 [本地沙箱插件测试](../tests/plugins/local-sandbox.test.ts)。

### Profile 配置与热更新

默认 Runtime Profile 根据所选插件的名称和 Schema 读取已保存配置。自定义 Profile 使用条目提供的启动配置，Studio 读取该条目的插件 Schema 与 `hotReload` 回调。回归测试通过 Studio API 发现自定义 Schema，并验证保存配置时过滤未知字段后调用声明的回调。

同一内置插件名称在 Foundation、Memory 或 Runtime 中重复出现时，启动在挂载 Runtime 前失败。Kernel 清理此前已挂载的资源。OneBot 与 Telegram 的热更新和状态查询通过当前 `adapterLifecycle` 服务执行。配置文件与数据库格式沿用。

`npm run check` 通过，2168 项测试全部通过，80 个离线评测场景的已执行检查全部通过，结构覆盖 170/170，UI 构建成功。参见 [Profile 装配](subsystems/profiles.md) 和 [Runtime Profile 测试](../tests/runtime-profile.test.ts)。

### Profile 卸载与 Studio 状态

Studio 根据 Profile 挂载的 Cordis fiber 判断内置插件是否运行。插件卸载后显示为已停用。保存配置仍写入配置文件，Studio 返回需重启并跳过热更新回调。保存期间发生卸载时，Studio 同样返回需重启。自定义 Profile 的启动配置由条目提供。

回归测试覆盖卸载后的状态与配置保存，以及热更新回调执行期间卸载。`npm run check` 通过，2170 项测试全部通过。80 个离线评测场景的已执行检查全部通过，结构覆盖 170/170，UI 构建成功。参见 [Profile 装配](subsystems/profiles.md) 和 [Runtime Profile 测试](../tests/runtime-profile.test.ts)。

### 本地扩展的启动加载

默认 Runtime Profile 由 `user-plugin-loader` 触发本地扩展加载。它在必需服务通过检查后调用 `PluginManagerService.loadAllUserPlugins()`，扩展的 fiber 由插件管理器持有。安全模式默认省略加载器，`KernelOptions.loadUserPlugins` 可覆盖模式默认值。自定义清单可以通过省略该条目关闭自动加载。

冒烟入口使用插件管理服务查询扩展状态，并在检查成功或失败后释放根 fiber。配置文件和数据库格式沿用。

五组启动用例覆盖普通模式、安全模式、显式启停和自定义清单省略加载器。缺少必需运行时服务的回归用例确认扩展加载尚未开始。`npm run check` 通过，2175 项测试全部通过。80 个离线评测场景的已执行检查全部通过，结构覆盖 171/171，UI 构建成功。参见 [Profile 装配](subsystems/profiles.md) 和 [Runtime Profile 测试](../tests/runtime-profile.test.ts)。

### 独立插件管理器与可选 WebUI

| 情况 | 改动前 | 改动后 |
| :--- | :--- | :--- |
| 插件管理器创建 | WebUI 创建并持有管理器 | Runtime Profile 挂载 `plugin-manager`，WebUI 注入其服务 |
| 省略 WebUI | 缺少必需服务，启动失败 | 自定义清单可同时省略 `webui` 和依赖它的 `media-studio`，启动回合主链并加载可独立运行的扩展 |
| WebUI 卸载 | 插件管理器与扩展随 WebUI 一起释放 | 插件管理器继续运行。Cordis 暂停依赖 WebUI 的扩展，列表显示已停用 |

插件管理契约包含 Studio 使用的配置保存、状态、快照和重读方法。配置与快照沿用已有磁盘格式。`ext-research` 通过 `ctx.get('webui')` 查询可选服务，按服务可用性注册页面。

回归测试验证无 WebUI 时扩展工具可执行且回合完成投递，以及卸载 WebUI 后扩展状态和热重载。`npm run check` 通过，2176 项测试全部通过。80 个离线评测场景的已执行检查全部通过，结构覆盖 171/171，UI 构建成功。回合投递测试使用替身模型与适配器。参见 [Profile 装配](subsystems/profiles.md) 和 [Runtime Profile 测试](../tests/runtime-profile.test.ts)。

### 插件管理器关停与在途操作

管理器卸载与配置保存或扩展热重载并发时，变更请求在进入文件锁队列和取得锁时均检查关停状态。卸载等待已经开始的操作结算，Cordis 负责释放扩展子 fiber。旧实例清理或模块导入期间进入关停时，热重载停止后续装配。进程退出仍受生命周期插件的关停超时约束。参见 [Profile 装配](subsystems/profiles.md) 和 [插件管理器](../src/plugins/webui/plugin-manager.ts)。

两项回归测试分别覆盖卸载等待在途保存并拒绝排队写入，以及卸载等待扩展清理并阻止替代实例启动。`npm run check` 通过，2178 项测试全部通过。80 个离线评测场景的已执行检查全部通过，结构覆盖 171/171，UI 构建成功。参见 [关停回归测试](../tests/plugin-manager-lifecycle.test.ts)。

