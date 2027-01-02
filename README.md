<p align="center">
  <img src="docs/assets/banner.png" alt="Kenshio · 栞汐" width="100%">
</p>

<p align="center"><strong>自托管的 AI 聊天助手。让对话有记忆，让每条记忆有出处。</strong></p>

<p align="center">
  <a href="https://github.com/wzken/kenshio/releases/tag/v2.7.0"><img alt="稳定版 2.7.0" src="https://img.shields.io/badge/Kenshio-v2.7.0-117d79"></a>
  <a href="https://github.com/wzken/kenshio/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/wzken/kenshio/actions/workflows/ci.yml/badge.svg?branch=main"></a>
  <a href="docs/guide/webui.md"><img alt="Node.js 22.18.0 或更高" src="https://img.shields.io/badge/Node.js-%E2%89%A522.18.0-39764b"></a>
  <a href="docs/container.md"><img alt="Docker Compose" src="https://img.shields.io/badge/Docker-Compose-226ea8"></a>
  <a href="LICENSE"><img alt="MIT 许可证" src="https://img.shields.io/badge/license-MIT-435469"></a>
</p>

<p align="center">
  简体中文 · <a href="README.en.md">English</a> · <a href="#快速开始">快速开始</a> · <a href="docs/README.md">使用文档</a> · <a href="docs/guide/plugin-dev.md">开发插件</a> · <a href="CHANGELOG.md">更新日志</a> · <a href="https://github.com/wzken/kenshio/issues">问题反馈</a>
</p>

**Kenshio（栞汐）** 可以在浏览器里独立使用，也可以接入多个 QQ 和 Telegram 机器人。你选择聊天模型，Kenshio 在本机管理会话、长期记忆、工具和文件，无需另部署数据库或向量服务。

比如，读书会约好「周六九点在湖畔书店集合，下雨就改成室内读书」。允许学习后，助手可以把约定整理成记忆。下次请它排行程时，你能查看它记住了什么、依据是哪条消息，也能在计划有变时修正记录。

想让栞汐在群里自然接话？写好人格，先在浏览器里[预演她会不会开口](docs/changes/social-p15.md)，再为指定群选择「叫我再说」「按人格自然参与」或「积极参与」。预演不调用模型，也不会自动打开群聊权限。

群里收藏的表情默认留在原群。想给其他群用？在「媒体与表情包」中核对通用候选，确认有权共享后再发布。聊天模型默认可收到当前发言者昵称与 UID、群名与群号；接入外部服务前请核对[共享范围和身份开关](docs/changes/hybrid-p16.md)。

![WebChat 聊天工作台，使用虚构的演示数据](docs/assets/webchat.png)

## 快速开始

> **[Kenshio v2.7.0 正式版](https://github.com/wzken/kenshio/releases/tag/v2.7.0)** · 非容器安装请下载 `Kenshio-v2.7.0-full.zip` 并[核对签名及摘要](https://github.com/wzken/kenshio/blob/v2.7.0/docs/changes/update-release.md)。GitHub 自动生成的 Source code 不是完整发行包。下方 Compose 命令从源码构建。
>
> **格式 9 的账本不能直接升级到格式 10。** 启动和更新预检都会拒绝不兼容的数据，不自动迁移。保留旧代码和原数据，在独立项目、空目录和新卷中试用。[数据边界与回退](docs/changes/memory-p7.md#部署与回退)

准备一个可用的聊天模型服务。可以使用 OpenAI 兼容接口、Gemini、Anthropic 或 Ollama。**内置向量模型只负责检索，不能代替聊天模型。**

### Docker Compose

适用于 Linux 全新部署，需安装 Git、Docker 和支持 `--wait` 的 Compose v2。默认启动一个容器，首次构建会下载本地向量权重和 Python 依赖。想跳过这些下载可选 [Slim 方案](docs/container.md#选择部署方式)。

```bash
git clone https://github.com/wzken/kenshio.git
cd kenshio
mkdir -p data plugins
sudo chown 1000:1000 data plugins  # 目录已对容器用户可写时跳过
docker compose up -d --build --wait
docker compose logs bot
```

<details>
<summary>或者直接从源码运行（Node.js ≥ 22.18.0）</summary>

在仓库根目录执行以下命令，无需再启动 Docker。源码环境的向量权重与沙箱依赖需按需准备。

```bash
npm ci --legacy-peer-deps
npm run build:ui
npm start
```

参阅[源码启动](docs/guide/webui.md#从源码启动)与[本地向量模型](models/README.md)。

</details>

### 发出第一条消息

1. 在部署主机打开 **[http://127.0.0.1:5340](http://127.0.0.1:5340/)**。全新实例未指定密码时，从启动日志查找 `Initial admin password generated`。不要分享这段日志。[修改密码](docs/guide/webui.md#轮换管理员密码) · [远程访问](docs/container.md#端口与远程访问)
2. 打开「模型提供商」，新增提供商，点「保存并探测」→ 勾选聊天模型 →「加入所选」→「设为主聊天模型」。[模型配置示例](docs/guide/providers.md)
3. 打开「聊天」，新建私聊并发送一句话。外部模型可能收费。接入其他平台是可选步骤：[QQ · OneBot v11](docs/guide/platform-qq.md) · [Telegram](docs/guide/platform-telegram.md)。

发送后断线？留在原页，等网页核对接收状态。仍无法确认时点「核对并重试」，不要另发一遍。「已收到」只说明消息已保存，任务结果还要看回复或操作回执。[网页聊天与文件续改](docs/guide/webui.md#网页聊天与文件续改)

**网页试聊默认不写入长期记忆。** 想试用学习功能，请开启「插件 → 网页聊天 → 配置 → 允许写入记忆」，并确认[记忆模式](docs/guide/webui.md#记忆与媒体)为「读写与学习」。后台会筛选值得保留的内容，不会把每句话都整理成事实。

接入 QQ 或 Telegram 后，临时想让栞汐少说一点，可以直接在私聊说「这次简单说」。想换话题就单独发 `/新话题`，不必改后台配置，也不会删除记录。[在聊天里调整](docs/guide/webui.md#在聊天里调整)

## 在控制台里能做什么？

| 想做的事 | 从这里开始 |
| --- | --- |
| 查一条记忆的来源，或暂停学习 | [记忆与媒体](docs/changes/memory-workspace.md)里查看清单、星图和证据。可切换读写与学习、仅读取或仅会话历史；保存后重启生效。 |
| 不同任务用不同模型 | 给对话、视觉、语音转写、记忆整理、意图判断、代码分析分别选择[主备模型](docs/guide/providers.md)。文本和视觉向量在向量引擎中单独配置。 |
| 看清一轮对话用了多少上下文 | 在「工作记忆」检查固定前缀、近期对话、召回内容和本轮输入，再到[统计与追踪](docs/subsystems/observability-usage.md)核对 token 用量、缓存命中率和执行耗时。 |
| 处理资料、生成文件 | 按已启用的工具和权限查[知识库](docs/changes/knowledge-continuity.md)、运行沙箱工具或[委派子代理](docs/subsystems/subagents.md)。网页聊天可按[交付版本](docs/changes/workspace-access.md)取回文件，浏览完整目录需要另行授权。 |
| 管理机器人和控制台 | 按账号配置管理员，查看 [QQ 能力检测](docs/changes/qq-detection.md)，或在「系统设置 → 外观与主题」选择[八套明暗主题](docs/assets/themes.png)。 |
| 检查版本 | 登录主控制台，打开「系统设置 → 备份与诊断 → 版本与更新」，也可点侧栏底部版本号或右上角的「有新版本」提醒。[更新方式与限制](docs/subsystems/updates.md) |

| [运行总览](docs/assets/overview.png) | [记忆星图](docs/assets/space-lens.png) |
| :---: | :---: |
| ![控制台总览](docs/assets/overview.png) | ![长期记忆星图](docs/assets/space-lens.png) |
| **[任务路由](docs/assets/models.png)** | **[已安装插件](docs/assets/plugins.png)** |
| ![主模型与备用模型](docs/assets/models.png) | ![按扩展管理的插件卡片](docs/assets/plugins.png) |

以上为早期版本实机截图，使用虚构会话和演示数据。新版入口以文字说明为准。点击图片查看原图。

## 插件

项目随附 [20 个扩展](docs/PLUGINS.md)，可分别启停、配置和热重载。要添加第三方插件，在「插件 → 已安装」选择「安装插件」，提供 ZIP 或公开 GitHub 仓库的完整提交 SHA，核对来源和权限后再安装、配置、启用。

- **独立安装包**支持更新、重装、换源与卸载。卸载默认保留代码目录之外的配置、专属数据和快照。
- **镜像和完整发行包**从只读 `bundled-plugins/` 加载官方模块，随版本更新，不能单独卸载或回滚。`plugins/` 留给用户插件；同名旧副本会提示冲突并跳过，不删除、不迁移。直接运行源码时仍从 `plugins/` 加载。[目录与冲突处理](docs/changes/bundled-plugins.md)
- **插件与宿主在同一进程运行**，权限声明不是隔离机制。只安装你信任的代码。[安装与回滚](docs/plugin-packages.md) · [写第一个插件](docs/guide/plugin-dev.md)

## 数据、隐私与升级

- 默认向 GitHub 检查**稳定版**，方式为「更新提醒」，不自动安装。Bot 管理员也可在 QQ 好友或 Telegram 本人私聊中单独发送 `/update` 查看状态、`/update check` 检查更新。[版本与更新](docs/subsystems/updates.md)
- **源码和 Docker 只检查、提醒，不替换程序。** 源码请在新目录检出并构建；容器请在部署主机重建或替换镜像。只有接入受管更新程序的 Linux 完整发行包，且宿主明确允许时，才能开启稳定版自动更新。开发版渠道仅供预览。
- 本机的 SQLite 保存记忆账本等结构化数据；WebChat 消息、媒体、配置和工作区还使用独立文件。**只复制数据库不能完整备份。** Docker 默认把工作区放在单独的命名卷中。[备份与更换部署](docs/container.md#备份与更换部署)
- 自托管不等于离线。请求会按配置发往模型、搜索或工具服务。控制台默认提供 HTTP，不要直接暴露到公网。远程访问请使用 SSH 隧道或 HTTPS 反向代理。[安全说明](.github/SECURITY.md)
- 维护备份在线恢复要核对完整版本、提交、来源、账本与契约；无提交号的本地镜像或旧备份只做校验和人工核对。不能用来跨版本迁移。插件契约号 `3`、账本格式 `10` 与产品版本 `2.7.0` 相互独立。[备份要求](docs/changes/p25-backups.md) · [格式要求](docs/changes/strict-2.4.md)

## 继续阅读

[文档索引](docs/README.md) · [常见问题](docs/FAQ.md) · [系统架构与记忆流程](docs/ARCHITECTURE.md) · [贡献指南](.github/CONTRIBUTING.md) · [路线图](docs/guide/roadmap.md) · [MIT 许可证](LICENSE)
