# Kenshio 插件目录

Kenshio 2.7.0 随附 **20 个扩展**。在控制台打开「插件 → 已安装」，按名称或 ID 搜索。卡片右上角是启停开关，「配置」修改参数，「…」查看数据位置和该插件可用的操作。扩展有专属页面时，可直接从卡片打开。

**先看部署方式，再看插件来源。** 直接运行源码与运行镜像时，官方模块共用原来的配置 ID，但代码位置和可用操作不同。参见[发行物选择](container.md#发行物怎么选)。

| 安装形态 | 如何管理 | 升级与移除 |
| --- | --- | --- |
| 官方 · 随版本更新 | 镜像或完整发行包的 `bundled-plugins/`，每个模块独立启停、配置和热重载 | 只随镜像或完整发行包更新；不提供单独安装、清理、卸载、快照或回滚 |
| 随仓源码 | 没有官方分区时从 `plugins/` 加载，每个扩展单独启停、重载 | 随源码更新；「重置与清理」停用扩展，保留源码 |
| 独立目录包 | 从「安装插件」预审 ZIP 或 GitHub 固定提交；新装默认停用 | 更新、重装、更换来源或删除。默认只移除整个代码目录 |
| `suite-*` 套件 | 属于独立目录包；整包一个开关，在配置中选择子模块 | 整包替换或卸载。不可重复安装与官方模块或现有源码重叠的套件 |
| 核心服务 | 在「核心服务」看状态，按功能到对应设置页配置 | 由宿主装配，不作为业务插件卸载 |

镜像和完整发行包把用户插件及临时加载副本放在可写的 `plugins/`。同名旧文件、同 ID 目录、大小写变体及重叠套件会被跳过，日志和插件详情会指出冲突。先备份并核对本地修改；系统不会自动删除或迁移这些文件。源码链接仍指向仓库开发路径。见[官方与用户分区](changes/bundled-plugins.md)。

**只安装可信来源的 TypeScript 代码。** 插件与 Bot 共用进程，清单里的权限是作者声明。代码执行沙箱不隔离插件本身。详见[安装、制作与删除目录包](plugin-packages.md)。

## 按用途查找

表格使用默认名称和指令。管理员可以在「插件 → 能力中心」调整指令与工具；实际能用什么还取决于当前会话、账号权限、模型和平台支持。每个源码链接都指向该扩展的入口。

### 对话与人格

| 扩展 | 从哪里用 | 用途与边界 | 源码 |
| --- | --- | --- | --- |
| 网页聊天 | 聊天 → 对话工作台 | 流式对话、搜索历史、创建分支、收取附件。网页历史与长期记忆分开保存 | [`plugins/ext-webchat/index.ts`](../plugins/ext-webchat/index.ts) |
| 会话规则 | 配置 → 访问与治理，`/sid` | 按会话设置唤醒、限流、人格、模型等；访问限制仍由治理服务执行 | [`plugins/ext-session-rules.ts`](../plugins/ext-session-rules.ts) |
| 表达习惯采样 | 人格演化与学习 | 在允许学习的范围内收集样本，提取表达特征并提交候选，不直接改写人格 | [`plugins/ext-persona-learn/index.ts`](../plugins/ext-persona-learn/index.ts) |
| 人格调整与审核 | 人格演化与学习 | 对比候选与原文，审批后更新受控区块，可以回滚 | [`plugins/ext-persona-evolve/index.ts`](../plugins/ext-persona-evolve/index.ts) |
| 语音合成 | 语音合成，`tts_speak` | 管理音色、试听并生成出站语音。语音转文字另在「模型提供商 → 任务路由」配置 | [`plugins/ext-tts.ts`](../plugins/ext-tts.ts) |

- **只想改人格？** 打开「记忆与媒体 → 人格管理」。基础编辑与会话绑定由宿主提供，不要求开启人格学习。采样与演化需长期记忆处于「读写与学习」模式，暂停期间不补采样。见[装配条件](subsystems/profiles.md)。
- **网页聊天有历史，为什么没学到？** 检查网页聊天配置的 `allowObserveMemory`、本轮写入选项和「记忆与媒体 → 记忆设置」的实际生效模式。网页消息在 `data/plugin-data/ext-webchat/`；停止学习不会删除历史，清理网页历史也不等于删除账本记录。
- **要接语音服务？** 先选择服务并配置地址、模型和凭据，再试听。GPT-SoVITS 跨容器使用时，参考音频目录 `data/tts-voices` 要挂载到服务端，配置服务端可见的绝对路径。只上传有权使用的音频。

### 知识、任务与文件

| 扩展 | 从哪里用 | 用途与边界 | 源码 |
| --- | --- | --- | --- |
| 知识库 | 知识库，`search_knowledge_base` | 导入文档或网页，分块、索引、检索并核对来源。按会话和人格限制可见范围 | [`plugins/ext-knowledge-base.ts`](../plugins/ext-knowledge-base.ts) |
| 搜索与研究 | 搜索与研究 | 配置搜索服务、预算与顺序，按需用 `web_search`、`web_fetch`、`deep_research` 或 `image_search` | [`plugins/ext-research/index.ts`](../plugins/ext-research/index.ts) |
| MCP 与技能 | 插件 → MCP / 技能 | 接入远程 MCP 工具，按需加载技能说明；不负责启动本地命令行服务器 | [`plugins/ext-mcp-skills.ts`](../plugins/ext-mcp-skills.ts) |
| 子代理编排 | 子代理编排 | 为角色配置模型、工具白名单和调用上限，按需开启后台协作 | [`plugins/ext-subagent/index.ts`](../plugins/ext-subagent/index.ts) |
| 未来任务 | 未来任务 | 一次性、定时或事件触发任务，可发送消息、调工具或唤醒对话 | [`plugins/ext-cron/index.ts`](../plugins/ext-cron/index.ts) |
| 会话工作区 | 会话工作区 | 按会话读写文件，使用 `workspace_send_file` 发附件或 `present_artifact` 交付成品 | [`plugins/ext-workspace.ts`](../plugins/ext-workspace.ts) |
| 隔离沙箱 | 插件配置，`sandbox_exec` | 在受限环境中执行 Python 或 Bash，按 `sendFiles` 回传成功生成的文件；默认只对 Bot 管理员开放 | [`plugins/ext-sandbox.ts`](../plugins/ext-sandbox.ts) |

- **第一次接 MCP**：只有信任整个服务器时才选择首次同步后全部启用。后续新增或签名变化的工具仍需审核。工具启用、模型常驻和用户授权是不同设置。见[首次同步](changes/mcp-first.md)。
- **委派与调度**：子代理的空工具白名单表示不提供工具。并行后台委托还需要 Jobs 服务；完成任务不代表结果已送达。定时任务中的工具或对话唤醒会复核创建者权限。见[协作范例](subsystems/subagents.md)和[调度规则](subsystems/cron.md)。
- **查看产物**：「会话工作区 → 网页聊天交付」可以下载已交付的 WebChat 附件，查看完整目录要另外授权。下载时核对交付版本，不用已变更的同名文件替代。不要把代码快照当成附件备份。见[工作区授权](changes/workspace-access.md)与[沙箱部署](container.md)。

### QQ 互动

先在「机器人」完成 [OneBot 接入](guide/platform-qq.md)。以下三个扩展共用「QQ 社交与感知」页面，由申请与通知扩展提供页面入口。基础收发是适配器的职责；[Telegram](guide/platform-telegram.md) 不需要安装 QQ 套件。

| 扩展 | 作用 | 源码 |
| --- | --- | --- |
| QQ 申请与通知 | 处理好友、入群等申请并通知管理员；「能力检测」只查询连接与协议声明，不试发消息 | [`plugins/ext-qq-notify.ts`](../plugins/ext-qq-notify.ts) |
| QQ 消息感知 | 识别表情、卡片与合并转发，控制戳一戳、撤回、成员变化等事件是忽略、只记上下文还是触发回应 | [`plugins/ext-qq-sense/index.ts`](../plugins/ext-qq-sense/index.ts) |
| QQ 互动与群管 | 按能力包提供互动、消息和群管理工具，校验目标与权限，记录高危操作审批 | [`plugins/ext-qq-actions/index.ts`](../plugins/ext-qq-actions/index.ts) |

高危动作提交审批后**还没有执行**。核对账号、群、对象和参数后，在控制台审批，或按提示发送 `/qq confirm <id>`；取消用 `/qq cancel <id>`，查询用 `/qq pending` 或 `/qq audit`。群主和群管理员不因此成为 Bot 管理员。默认不允许跨群操作；附加账号的支持范围见[多实例边界](changes/bot-transport.md)。协议端未开放的能力无法通过启用插件补齐，见[检测说明](changes/qq-detection.md)。

### 管理与排障

| 扩展 | 从哪里用 | 用途与边界 | 源码 |
| --- | --- | --- | --- |
| 指令与工具治理 | 插件 → 能力中心，`/commands` | 管理启停、作用范围、指令名、触发词和常驻策略 | [`plugins/ext-command-mgr.ts`](../plugins/ext-command-mgr.ts) |
| 帮助与能力目录 | `/help` 或 `/help 关键词` | 按当前可用策略列出指令和能力 | [`plugins/tool-help.ts`](../plugins/tool-help.ts) |
| 用量统计与追踪 | 数据与日志 → 统计 / 追踪，`/stats` | 查看模型与会话用量、缓存命中、耗时和调用链；聊天统计指令限管理员 | [`plugins/ext-observability.ts`](../plugins/ext-observability.ts) |
| 备份与维护 | 系统设置 → 备份与诊断 / 安全与 2FA | 创建备份、预检恢复、导出诊断信息、配置双重验证 | [`plugins/ext-maintenance.ts`](../plugins/ext-maintenance.ts) |
| 运维指令 | `/reload`、`/reboot` | 管理员列出或重载扩展、查看 `/reload audit`、二次确认后重启整机 | [`plugins/tool-ops.ts`](../plugins/tool-ops.ts) |

## 常见操作

**开关打开了，但没有工具。** 先看插件是否实际运行。「已启用」是保存的意愿，依赖缺失、加载失败和手动停用不是一回事。检查异常列表及「数据与日志 → 日志」，然后在能力中心核对工具策略、会话限制与管理员权限。未设为常驻的工具不会每轮都发送给模型。

**检查宿主版本。** 登录主控制台，在「系统设置 → 备份与诊断 → 版本与更新」查看；侧栏底部版本号和右上角提醒打开同一详情。默认检查稳定版并提醒，源码和 Docker 不在应用内切换，只有获宿主授权的受管 Linux 完整发行包支持稳定版自动更新。这个入口不依赖「备份与维护」扩展，也不会替你更新第三方插件。[版本与更新](subsystems/updates.md)

**改了代码后无法启动。** 对支持快照的用户插件，从「… → 历史快照与回滚」核对可用源码。故障目录包如果仍启用，先停用再重装或换源。官方模块代码损坏应修复或回退整个发行版本，不要恢复同名用户快照。若进程反复退出，在部署环境中设置 `KENSHIO_SAFE_MODE=1` 后通过原启动方式重启，修复问题后移除该变量并重启。安全模式会跳过业务扩展，不能修复损坏的宿主配置。

**准备卸载。** 先核对「数据位置」。目录包默认保留目录外配置、私有数据与源码快照；选择清理也不会删除共享数据库、业务表、会话工作区、维护备份或其他位置的文件。源码部署的随仓扩展只能重置，发行版的官方模块不提供重置。维护、审计和策略数据有额外保护。见[清理范围](changes/plugin-removal.md)。

**准备恢复整机数据。** 维护备份须与部署版本精确匹配，包括补丁号。恢复前在副本验证归档清单和数据库，另行保管扩展源码、凭据、媒体及工作区。不要用插件快照代替数据备份，也不要把脱敏包当作完整凭据备份。

## 开发入口

从[第一个插件](guide/plugin-dev.md)开始，使用 [SDK](../src/sdk.ts) 声明依赖、注册能力。工具和页面的生命周期归插件作用域，卸载时还要取消并等待自己启动的异步工作。插件与核心服务的装配差异见[架构说明](ARCHITECTURE.md)。

| 我想做什么 | 指南 |
| --- | --- |
| 注册指令、控制权限、等待下一条回复 | [工具与守卫](guide/plugin-tools.md) |
| 发送图文、返回文件和交互卡片 | [消息与交付](guide/plugin-messaging.md) |
| 保存表单、私有数据和缓存 | [配置、存储与日志](guide/plugin-config-storage.md) |
| 调用模型、读取当前会话信息、启动后台任务 | [模型与任务](guide/plugin-ai-jobs.md) |
| 提供专属界面和受保护的路由 | [扩展页](guide/plugin-webui.md) |
| 查询服务与事件签名、制作独立 ZIP | [契约速查](PLUGIN-CONTRACT.md) · [打包与安装](plugin-packages.md) |
