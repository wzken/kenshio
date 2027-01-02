# 启动与 Profile 装配

## 职责与边界

Kernel 读取启动配置，按有序 Profile 挂载基础设施、记忆和运行时能力。Profile 条目声明实现插件、配置、服务断言和可选的热更新回调。插件 fiber 持有自身注册项和异步资源。

[可选 Compose 方案](../changes/repository-layout.md)仍共用默认服务。2.7.0 的镜像和完整发行包将官方模块放在只读 `bundled-plugins/`，原 `plugins/` 保持可写，配置、工作区及守护状态仍按原位置挂载。源码检出不移动官方文件。

[原生宿主](../../src/host/context.ts)以一个应用级服务表和事件总线管理基础能力。`Context` 为调用者作用域，`Service` 的注册操作绑定调用者而非服务提供者。`ctx.fiber` 是本地 `PluginScope`；`PluginState` 为命名状态，不再读取外部运行时的数字枚举。依赖消失时先清理消费者，提供者恢复后重新激活等待中的实例；显式销毁的实例不会恢复。内部模块和发行包通过[原生 SDK](../../src/host/modules.ts)共用该机制。安装和回退见[目录插件包](../plugin-packages.md)。

## 主运行路径

[插件更新与卸载预审](../changes/p25-plugin-impact.md)沿宿主实际必需依赖和子作用域列出影响，并在停止前复核。只比较已加载实例，不导入候选代码预测服务。宿主更新另查[启用或仍运行的第三方插件](../changes/p25-host-impact.md)。

`memory-system` 挂载时注册[本人记忆与关心控制](../../src/engine/memory-dialog.ts)和[质量样本清理](../../src/ledger/quality.ts)。仅读取和仅会话历史下仍允许撤回、清理过期样本，但不能新增学习或采样。卸载时终止在途识别并清除记忆与关心的待确认请求。结构初始化与恢复检查共用[账本格式校验](../../src/ledger/schema.ts)。

卸载用户目录包时对代码和选定数据目录先同级暂存再清理。仅普通文件可有 OverlayFS 跨层设备号差异，目录递归仍拒绝跨设备。见[卸载与挂载检查](../changes/plugin-removal.md#overlayfs-目录清理)。

`createKernel()` 依次装配 Foundation、Memory 和 Runtime Profile。默认 Runtime Profile 首先挂载 `plugin-manager`，随后挂载消费该服务的 WebUI。运行时必需服务通过检查后，`user-plugin-loader` 调用插件管理服务加载本地扩展。插件管理器持有扩展的 fiber，负责扩展热重载与卸载。

[官方与用户模块](../changes/bundled-plugins.md)仍由同一加载器装配。[目录索引](../../src/plugins/webui/plugin-bundled.ts)先保留官方 ID，后枚举用户入口；用户同名、大小写变体、另一种文件形态或重叠套件只报冲突，不执行、不删除、不迁移。官方模块沿用独立 ID 和配置，`isCore: false`、`lifecycle.kind: 'bundled'`。热重载从只读根创建 `plugins/.copy-*` 副本，同级相对依赖也来自官方根。没有 `bundled-plugins/` 时仍只扫描 `plugins/`。

[维护运行时](../../src/plugins/maintenance-runtime.ts)提供 `updates`，在作用域释放时停止检查；它不依赖业务扩展 `ext-maintenance`。登录主控制台的「系统设置 → 备份与诊断 → 版本与更新」、侧栏版本按钮、顶栏提醒和管理员本人私聊共用服务端状态，各入口独立鉴权。默认检查稳定版并提醒；源码与 Docker 只查不换。只有宿主明确允许的受管 Linux 完整发行包支持稳定版自动更新。宿主授权、预检与重启验证见[版本与更新](updates.md)。

默认 Foundation Profile 装配 `lifecycle`、`logging`、`approval`、`auth`、`storage-sqlite`、`llm-router`、`embed-builtin` 和 `pipeline`。Linux 上设置 `KENSHIO_LOCAL_SANDBOX=1` 时还会装配 `local-sandbox`。`KernelOptions.foundationProfile` 可选择提供同一服务的实现。内置 Embedding 和本地沙箱均为可选项。

默认 Memory Profile 顺序挂载两个独立作用域。`conversation-core` 仅要求存储，提供账本、授权、人格、近期历史和工作记忆；`memory-system` 消费会话账本，[按模式提供](ledger-privacy-recall.md)长期提示、写入、召回、蒸馏和回填。平台与媒体依赖 `sessionAccess` 的人格与授权接口，不需要长期记忆服务。默认 Runtime Profile 包括插件管理器、WebUI、平台、媒体、治理、回合入口、Jobs、主动运行时、维护、适配器生命周期、媒体 Studio 与聊天配置工具。

只选 `conversation-core` 即可启动基础会话。替代实现可在其后通过 `MemoryProfileEntry` 提供 [`longTermMemory`](../../src/ledger/contracts.ts) 和所需的 `recall` 等能力，服务由声明它的插件独占。未选长期提供者时不创建替身；移除提供者不重建会话、平台、媒体或回合。所有 Memory Profile 必须提供 `cognitive`、`recentHistory`、`workingMemory` 和 `sessionAccess`，未声明授权不开放长期读写。

默认装配中，[本人私聊关联](../changes/linked-dialog.md)由 [conversation-core](../../src/plugins/conversation-core.ts) 持有，匹配请求先于可选记忆服务检查处理；[近期上下文检查点](../changes/conversation-boundary.md)由 [turn-runtime](../../src/plugins/turn-runtime.ts) 安装。两者不依赖长期学习，也不授予长期读写权限。[整理批次搁置](../changes/learning-continuity.md)则由 [memory-system](../../src/plugins/memory-system.ts) 仅在 `full` 模式启动整理前安装。三者各自校验独立表，不升级核心账本格式。

在默认装配中，`ext-persona-learn` 和 `ext-persona-evolve` 的采样、工具及演化页注册在依赖 `longTermMemory` 的子作用域中。只有读写模式且提供者持有写接口时才安装，提供者撤销后释放；恢复后不补采样。[群聊风格学习](../changes/growth-continuity.md)还要求提供者实现可选的 [personaLearningWindow](../../src/ledger/persona-learning-window.ts)，不能用事件正文替代缺失的依据。控制台修改启动配置仍需重启，并非点击模式就卸载服务。

v2.2 中[人格管理](../changes/persona-free.md)的基本操作由 `conversation-core` 持有，不依赖上述扩展。`adapter-lifecycle` 继续持有两个默认连接并管理[附加实例](../changes/studio-2.2.md)，每个连接单独申请和释放适配器。核心与扩展热更新使用[分项恢复](../changes/config-rollback.md)，运行恢复与文件恢复分别报告。Studio 表单按[草稿约定](../changes/studio-drafts.md)处理部分成功。

[当前人格偏好与插件装配](../changes/strict-2.4.md)沿用现有 Profile 所有者。`ext-subagent` 按需注册协作工具，停用时已有 `delegate_*` 模板可以独立运行；后台任务额外依赖 Jobs。客户端单独展示会话工作区，默认拒绝未授权的会话。

自定义 Runtime Profile 可省略 `webui` 和 `media-studio`，形成无控制台的运行环境。`pluginManager` 仍是必需服务，支持加载和热重载可独立运行的扩展。依赖 WebUI 的扩展由宿主等待依赖，等待中的扩展显示为已停用。默认 Profile 的 `webuiListen: false` 只关闭 HTTP 监听，WebUI 服务仍可供其他插件注入。

## 状态与契约

- [MCP 新建流程](../changes/mcp-first.md)在首个完整工具清单落盘后注册工具。失败可重试，重启不自动请求远端，原有服务不补授信标志。停用或更改连接会撤销尚未完成的首次自动启用；后续同步不得绕过新增和签名变更审核。工具启用不等于常驻或额外授权。

- Profile 的顺序表达插件装配顺序，宿主 `inject` 声明运行期服务依赖。
- 装配器检查所选插件已经激活、声明的服务由该插件提供并且在根上下文可用。各 Profile 另行检查其必需服务。
- 默认 Profile 根据插件名称和 Schema 读取已保存的启动配置。Studio 从三个 Profile 的所选条目读取 Schema 和热更新回调。OneBot 与 Telegram 的配置回调在调用时解析当前适配器生命周期服务。
- 启动时只读取所选插件的配置。记忆扫描间隔取自 `memory-system.config.distillIntervalMs`。废弃记忆键、未声明字段、错误的类型均会被拒绝。持久配置仅按稳定 ID 保存 `enabled` 和 `config`；无当前 Schema 时不可读取或覆写隐藏值。存储在开启 WAL 前核对已有结构；通过后由内核单独结算中断回合。
- Studio 根据 Profile 实际挂载的 插件作用域 显示运行状态。插件卸载后显示为已停用。此时保存配置会写入配置文件并提示需要重启，跳过热更新回调。
- 拥有根 API 的内置插件导出 `studioRoutes`。Runtime Profile 只汇总 Foundation、Memory 和 Runtime 所选插件的声明，为每条路由绑定插件的 `apply` 回调，并在启动 WebUI 前拒绝重复的 HTTP 方法与路径。Profile 外手动挂载的插件没有根 API 注册权限。
- 卸载 WebUI 时，宿主 暂停依赖它的扩展并撤销页面与路由注册。插件管理器继续运行，依赖已满足的扩展可继续运行和热重载。
- 默认 Profile 按 HTTP 方法、路径模板和插件身份为 Studio 保留 API 注册权限。账本、召回、蒸馏、回合、主动运行时、媒体 Studio、模型路由、审批、任务与适配器生命周期在各自的 插件作用域 上挂载端点。WebUI 完成会话鉴权与同源检查后分发。省略或卸载所有者后，已通过鉴权的请求收到 404。
- Runtime Profile 可省略主动调度、维护、适配器生命周期、媒体 Studio 和聊天配置工具。省略聊天配置插件时，启动跳过工具注册，核心插件面板显示 disabled。
- 默认 Runtime Profile 在普通模式下选用 `user-plugin-loader`，在安全模式下省略。`KernelOptions.loadUserPlugins` 可覆盖模式默认值。自定义 Runtime Profile 可省略该条目以跳过自动加载。`loadUserPlugins: false` 会从所选清单移除内置加载器。
- 「已安装」每个实际扩展一张卡，加载失败单列，核心服务另列且不可直接停用。`enabled` 为保存的启停意愿，不保证已运行；`status` 单独表示加载结果。卡片、弹窗和冷启动共用同一配置，只有置顶保存在浏览器。见[插件启停与定向更新](../changes/plugin-controls.md)。
- [插件删除与重置](../changes/plugin-removal.md)沿用对应文件的操作队列。只允许有匹配清单的独立目录包删除代码，先确认实例安全停止再移出目录；用户目录中的源码只可按选项清理并停用。核心服务与只读官方模块均不提供删除或清理。官方模块也拒绝同名安装、用户代码快照和回滚。用户包保留配置以原 ID 停用保存，同 ID 新装必须明确确认复用，不会自动启动或恢复快照。
- [工作区授权](../changes/workspace-access.md)从登录主控制台按完整会话键增减 `studioScopes`。插件管理器按实际安装单位加锁、比较旧字段并热重载；目录套件的字段使用模块前缀。只读文件接口不接受授权操作。WebChat 按原会话的助手消息核验[交付版本](../changes/workspace-access.md#交付版本与继续编辑)，不授予目录权限；继续编辑仍受入站附件权限和配额约束。
- [QQ 能力检测](../changes/qq-detection.md)由 `ext-qq-notify` 提供，仅在打开检测页面或刷新时调用固定的五项只读查询。生命周期提供连接状态，平台注册表提供对应实例的动作声明。未检测、离线和不支持分开呈现。
- [控制台配色](../changes/studio-palettes.md)使用浏览器的本地偏好，不属于服务端插件配置；预览不改变已保存主题或运行服务。
- 以 `KENSHIO_SAFE_MODE=1` 启动 `boot.mjs` 时，首次启动和重启后的子进程都启用安全模式。连续崩溃也会触发自动安全模式，健康运行后以退出码 `42` 请求重启会解除自动状态。环境变量设为 `0` 时，连续崩溃保护仍然生效。

## 失败行为

已有账本在开启 WAL 前核对结构，格式 9 不能直接进入格式 10；更新预检也不迁移数据库。保留原部署，按[隔离试用与回退](../changes/memory-p7.md#部署与回退)处理。官方入口异常时不回退到同名用户代码。运行中的官方模块配置激活失败时，管理器只使用上次有效配置和官方源码尝试恢复，单独报告磁盘配置恢复结果，不改写旧挂载或官方源码。

插件启动异常、依赖未满足、服务断言失败和必需服务缺失都使启动失败。装配器按倒序释放本阶段已挂载的 fiber 并移除登记。单个 cleanup 失败时仍会继续释放其他 fiber，启动方收到原始异常。扩展加载器与 Runtime Profile 共用同一回滚范围。Kernel 随后释放根 fiber。各插件的 cleanup 负责异步资源的停止和排空。三个 Profile 间的内置插件名称必须唯一。重名会在 Runtime Profile 挂载前拒绝启动，并清理已挂载的基础和记忆插件。

WebUI 等待端口绑定后完成挂载，绑定失败进入启动回滚。卸载时关闭 HTTP 连接并等待监听器释放。本地沙箱卸载时停止接收调用，通过 runner 的中止信号取消执行并等待在途调用结束。已经启动的可用性探测受原有超时约束。

插件管理器关停时拒绝新的变更请求和尚未获得文件锁的请求。卸载会等待已开始的操作结算，扩展子 fiber 由 宿主 一并释放。热重载在卸载旧实例、导入模块和启动替代实例等异步步骤后检查管理器状态，停止后续装配。

插件配置文件无法读取、JSON 损坏或结构无效时，插件管理器拒绝启动。运行期间重新加载失败会保留上一次有效配置和扩展启停状态。文件损坏或已读取的文件消失时，单插件保存与 Studio 整表保存都会拒绝写入。恢复有效文件并重新加载后可继续保存。首次启动缺少配置文件时，可通过保存创建文件。

## 源码与验证

- 实现见 [kernel.ts](../../src/kernel.ts)、[foundation-profile.ts](../../src/foundation-profile.ts)、[plugin-profile.ts](../../src/plugin-profile.ts)、[memory-profile.ts](../../src/memory-profile.ts) 和 [runtime-profile.ts](../../src/runtime-profile.ts)。
- 回归测试覆盖默认启动、认证替换、可选能力省略、Studio 配置热更新和启动失败后的资源释放。运行 `npx vitest run tests/foundation-profile.test.ts tests/memory-profile.test.ts tests/runtime-profile.test.ts tests/architecture-v2.test.ts`。
- 管理器关停时的配置写入与扩展热重载由 `npx vitest run tests/plugin-manager-lifecycle.test.ts tests/plugin-directory.test.ts` 验证。
- [发行模块回归](../../tests/plugin-bundled.test.ts)覆盖只读导入、相对依赖、同名冲突、安装与回滚保护及停用后的配置恢复。运行 `npx vitest run tests/plugin-bundled.test.ts --maxWorkers=1`。
- 配置损坏、文件丢失与恢复后的保存由 `npx vitest run tests/plugin-manager-config-integrity.test.ts` 验证。
- `npx vitest run tests/boot-state-machine.test.ts` 使用独立临时目录中的子进程验证显式安全模式跨重启生效，以及连续崩溃触发自动安全模式。
