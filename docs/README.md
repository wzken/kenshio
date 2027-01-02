# Kenshio 文档

[项目首页](../README.md) · [English](../README.en.md) · [本版变化](../CHANGELOG.md) · [常见问题](FAQ.md) · [安全报告](../.github/SECURITY.md)

第一次使用？先在浏览器中完成一次对话，确认模型和网络可用，再接外部平台。只用 WebChat 不需要申请机器人账号。

## 使用者

| 我想…… | 从这里开始 |
| --- | --- |
| 判断是否适合自己的场景 | [什么是栞汐](guide/what-is-kenshio.md) · [路线图](guide/roadmap.md) |
| 安装、登录、修改密码 | [Docker 部署](container.md) · [源码与控制台](guide/webui.md) · [排障](FAQ.md) |
| 查看版本、推迟提醒或安排更新 | [版本与更新](subsystems/updates.md) · [管理员私聊](changes/update-chat.md) · [宿主切换和回退](changes/update-activation.md) |
| 接上第一个聊天模型 | [模型提供商](guide/providers.md) · [主备路由](changes/route-pickers.md) |
| 网页发送后断线，或想接着改文件 | [先核对是否收到，再按交付版本续改](guide/webui.md#网页聊天与文件续改) · [查找消息与建分支](changes/chat-v23.md) |
| 查看工具执行结果、核对提醒或实际模型 | [消息运行详情](changes/p24-run-details.md) · [核对提醒与历史路由](changes/p23-evidence.md) · [规则试算](changes/p24-rule-sources.md) |
| 接入机器人 | [QQ / OneBot v11](guide/platform-qq.md) · [Telegram](guide/platform-telegram.md) · [QQ 能力检测](changes/qq-detection.md) · [平台收发说明](changes/platform-continuity.md) |
| 在聊天里换话题或少受打扰 | [换话题、回退与恢复](changes/conversation-boundary.md) · [临时限制与撤销](changes/temporary-intent.md) · [私聊中的语气提示](changes/private-affect.md) |
| 在自己的 QQ 与 Telegram 私聊间共享一项信息 | [双方确认称呼或任务进度快照，查看或撤销关联](changes/linked-dialog.md) |
| 让栞汐按人格参与群聊 | [预演与选群](changes/social-p15.md) · [在群里调整边界](changes/social-p15.md#在群里说一句) · [语气与反馈](changes/social-affect.md) · [审核表达调整](changes/growth-continuity.md) |
| 管理表情共享与模型可见的身份 | [核对通用候选、撤回共享、调整身份开关](changes/hybrid-p16.md) |
| 理解或调整助手的记忆 | [记忆体检、本人控制、质量观察与维护](changes/memory-p7.md) · [概览、画像与审核](changes/memory-portraits.md) · [画像建议、字段锁和时间线](changes/portrait-evolution.md) · [来源与更替](changes/memory-workbench.md) |
| 解释召回、控制整理与关心、评测和调优 | [记忆管理工具](guide/webui.md#记忆工具) · [整理批次被拒后怎么办](changes/learning-continuity.md) · [机制、数据边界与评测结果](changes/memory-p3.md) |
| 核对资料、管理文件与任务 | [知识库版本与网页更新](changes/knowledge-continuity.md) · [工作区授权](changes/workspace-access.md) · [MCP](changes/mcp-first.md) · [子代理](subsystems/subagents.md) · [定时任务](subsystems/cron.md) |
| 安装、更新或删除插件 | [随仓扩展目录](PLUGINS.md) · [独立插件包](plugin-packages.md) · [依赖和权限变化](changes/p25-plugin-impact.md) · [卸载清理范围](changes/plugin-removal.md) |
| 查看用量或调整外观 | [缓存与用量统计](changes/cache-stats.md) · [主题](changes/studio-palettes.md) |

## 插件作者

从[第一个 TypeScript 插件](guide/plugin-dev.md)开始，按需要查阅：

- [指令、工具与多轮等待](guide/plugin-tools.md) · [消息收发与文件交付](guide/plugin-messaging.md)
- [配置、存储与日志](guide/plugin-config-storage.md) · [模型、记忆与后台任务](guide/plugin-ai-jobs.md)
- [控制台路由与页面](guide/plugin-webui.md) · [示例源码](../examples/) · [SDK 契约速查](PLUGIN-CONTRACT.md)

产品版本与 SDK 契约号是两套编号。发布插件前请检查[清单与安装限制](plugin-packages.md)。

## 部署与维护

- **升级或恢复**：[部署操作清单](deploy-ai.md) · [备份与更换部署](container.md#备份与更换部署) · [备份身份与恢复限制](changes/p25-backups.md) · [升级前后的插件影响](changes/p25-host-impact.md) · [当前格式](changes/strict-2.4.md)。历史变更记录不作为当前迁移教程。
- **理解系统**：[总览和流程图](ARCHITECTURE.md) · [三阶段装配](subsystems/profiles.md) · [子系统卡片](subsystems/README.md) · [OneBot 能力表](ONEBOT_COVERAGE.md) · [向量权重](../models/README.md)。
- **深入实现**：[基础设施](architecture/foundation.md) · [运行时](architecture/runtime.md) · [记忆与运维](architecture/memory-ops.md) · [控制台](architecture/webui.md) · [多租户边界](architecture/TENANT-SEAMS.md)。
- **验证改动**：[贡献指南](../.github/CONTRIBUTING.md) · [工程约束](../AGENTS.md) · [评估体系](architecture/EVAL-SYSTEM.md) · [语料与基线](../eval/README.md) · [语义变更模板](templates/semantic-change-review.md)。

## 本地阅读

在装好开发依赖的仓库根目录执行 `npm run docs:dev`，打开终端提示的地址（默认端口 `5341`）。文档站收录使用、部署、排障和插件指南，支持快捷键 `Ctrl+K` / `⌘K` 搜索。其他参考资料链接到 GitHub；离线时可直接阅读仓库内的 Markdown。`npm run docs:build` 生成独立静态站点，不会替换机器人控制台。
