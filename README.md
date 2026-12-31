# Kenshio（栞汐）

<p align="center">
  <strong>轻量、低 Token、具备长期认知记忆与现代 WebUI 控制台的自托管 AI 聊天机器人框架</strong>
</p>

<p align="center">
  Node.js ≥ 22.18（原生 TS） · 单文件 SQLite 认知图谱 · 多协议模型路由 · 隔离代码沙箱 · QQ（OneBot v11）/ Telegram / WebChat · <a href="./LICENSE">MIT License</a>
</p>

---

## 这是什么？

**Kenshio（栞汐）** 是一个基于 栞汐原生 TypeScript 宿主构建的个人与群聊 AI 助手框架。

它主打**单机开箱即用、低 Token 消耗与透明可控的长期记忆**：不需要部署外置数据库或向量库集群，全部对话、长期记忆、多模态媒体元数据与审计日志都保存在单个本地 SQLite 文件中；即使不接 QQ，打开浏览器里的 WebChat 工作台也能直接使用全部功能。

## v2 插件开发与升级

- **2.6.0**：[独立插件卡片、数据位置、QQ 能力检测、缓存率与主备路由](docs/changes/studio-2.6.md)。仅支持当前格式，不提供迁移。空库一次初始化；已有库、配置、插件清单或备份不符合当前契约时拒绝使用，不自动转换或重置。详见[数据格式和部署边界](docs/changes/strict-2.4.md)。
- **并行委派**：打开「子代理编排」，从模板创建专职角色，再确认开启后台委托。聊天中可以请求主模型并行派单、等待汇总或继续追问。需要支持工具调用的模型。详见[调用示例](docs/subsystems/subagents.md)。
- 安装与配置：**插件 → 安装插件**。支持本地 ZIP、GitHub 仓库固定提交和静态配置表单。仅安装可信 TypeScript 代码，作者权限声明不提供进程隔离。详见[插件包说明](docs/plugin-packages.md)。
- 宿主、Studio 和插件按同版部署。**已含随仓模块时不要再安装同名聚合包。** 切换前完整备份并用副本验证，不在运行中热替换核心文件。
- 在「认知记忆 → 记忆系统」选择正常、只读或关闭长期记忆；在「多媒体增强 → 媒体与表情包」分别调整收藏、自动入包、聊天发图和主动发图。修改这些开关需重启。关闭长期记忆不等于关闭聊天历史。

## 核心亮点

- **透明可控的长期记忆（单文件 SQLite）**：对话、事实与关系以图谱形式存入 `data/memory.db`，结合本地 FTS5 + 向量检索做低延迟召回；新事实自动更替旧结论，并可在 WebUI「认知中心」里直观查看记忆星图、编辑核心块或一键回滚。
- **群聊 / 私聊严格隐私隔离**：内置 Fail-Closed 隐私墙——群聊只能读取公开和本群记忆；私聊仅读取公开、本人私聊及近期授权群聊记忆，退群即时收权，避免不同场景串忆。
- **为省 Token 设计的上下文结构**：将每轮上下文严格分为「稳态前缀（人格 + 常驻工具） / 近期对话窗 / 动态召回尾槽 / 本轮消息」，尽量保持前缀逐字节稳定以提升云端 KV-Cache 命中率。
- **多协议模型路由与按任务分工**：原生支持 OpenAI 兼容（含 DeepSeek、中转网关、`llama.cpp`）、Gemini、Anthropic 与 Ollama；自动探测端点能力并在 400 参数不兼容时自愈，可为 `chat`、`vision`、`asr`、`distill`、`judge`、`coding`、`embed_text`、`embed_vision` 8 种角色分别绑定不同模型。
- **内置安全代码沙箱与多模态能力**：可在内置 Linux 沙箱或独立断网 Docker Sidecar 中运行 Python / Bash（支持生成图表、Excel、PDF 并直接发回聊天窗口）；统一媒体库支持图片理解、表情包管理与语音转写，同文件哈希自动复用结果。
- **开箱即用的现代控制台（React 19）**：默认端口 `5340`，内置多模态 WebChat、配置中心（热生效）、模型与路由、认知星图、媒体库、插件管理、Token/缓存统计、链路追踪与 TOTP 2FA 登录。
- **低门槛插件扩展**：将 `.ts` 文件或目录放入 `plugins/`，统一从 `#kenshio/sdk` 导入能力，无需手动编译，在 WebUI 或聊天里 `/reload` 即可热重载。

## 界面预览

### 认知中心 · 记忆星图（SpaceLens）
可视化浏览长期记忆图谱、关系连边、事实更替（`SUPERSEDES`）与信源筛选：

![Kenshio 认知中心记忆星图](./docs/assets/space-lens.png)

### 多模态 WebChat 工作台
内置流式对话、思考过程折叠、缓存命中率遥测与定时任务/沙箱协作，不接 QQ 也能直接使用：

![Kenshio WebChat 聊天台](./docs/assets/webchat.png)

### 多协议模型与任务路由
按对话、视觉、语音转写、记忆整理、意图判断、代码分析等角色分别绑定主模型与回退链：

![Kenshio 模型与任务路由](./docs/assets/models.png)

---

## 快速开始

### 方式一：Docker 部署（推荐）

内置三档 Compose 配置，共享同一套 `data/` 与 `plugins/` 数据卷，可随时无损切换：

| 档位 | 配置文件 | 适用场景 | 包含能力 |
| :--- | :--- | :--- | :--- |
| **Slim 轻量版** | `docker-compose.slim.yml` | 低配 VPS（`1G` 内存上限） | 单容器精简镜像，跳过 ~570 MB 本地向量权重与重型 Python 库 |
| **Standard 标准版** | `docker-compose.standard.yml` | **大多数个人部署推荐** | 单容器全功能：内置 `bge-m3-q8` + 图表/文档 Python 库 + 内置 Linux 沙箱 |
| **Full 完整版** | `docker-compose.full.yml` | 需要最强代码隔离 | 双容器：在标准版基础上额外拉起独立断网 Docker `sandbox` Sidecar |

以 **Standard 标准版** 为例：

```bash
mkdir -p data plugins
sudo chown -R 1000:1000 data plugins

cp .env.standard.example .env
DOCKER_BUILDKIT=1 docker compose -f docker-compose.standard.yml up -d --build
```

> 使用 **Slim** 或 **Full** 档位时，把上方 `.env.standard.example` 与 `docker-compose.standard.yml` 替换为对应文件即可（Full 档位需在 `.env` 中设置随机 `KENSHIO_SANDBOX_TOKEN`）。  
> 详细部署与升级说明见 [容器部署指南](./docs/container.md)；如由 AI 代理代为部署，可参考 [AI 自动化部署手册](./docs/deploy-ai.md)。

---

### 方式二：本地源码启动

**环境要求**：**Node.js ≥ 22.18.0**（使用原生 TypeScript 类型剥离，无需额外安装 `tsx`/`ts-node`）。

```bash
# 1. 安装依赖（与 CI 保持一致）
npm ci --legacy-peer-deps

# 2. 构建 WebUI 静态资源到 public/
npm run build:ui

# 3. 启动守护进程与 Bot（首次运行会在终端打印随机初始管理员密码）
npm start
```

---

### 首次登录与配置（3 分钟跑通对话）

打开浏览器访问 **`http://localhost:5340`**（Docker 部署可用 `docker compose -f <配置文件> logs bot` 查看初始密码）：

1. **配置模型**：进入 **模型提供商**，添加一个 OpenAI 兼容 / DeepSeek / Gemini / Anthropic / Ollama 端点，点击「保存并探测」，勾选模型加入后点「设为主聊天模型」（按需再绑定 `distill`、`vision`、`asr` 等）。
2. **立即对话**：点右上角 **聊天** 测试多轮对话、图片理解与流式输出。要回看已保存的平台消息，请打开 **数据与日志 → 对话**。
3. **管理记忆**：在 **记忆与媒体 → 记忆设置** 选择读写与学习、仅读取或仅会话历史；保存并重启后生效，停学期间不补学。
4. **接入平台**：打开 **机器人**，选择 QQ（OneBot v11 正向或反向 WebSocket）或 Telegram，填写连接信息并保存。可重复添加同平台实例，默认账号沿用原配置和历史。详见[多实例说明](docs/changes/studio-2.2.md)。

<details>
<summary>常用环境变量一览</summary>

| 环境变量 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `KENSHIO_WEBUI_HOST` | `127.0.0.1`（容器内为 `0.0.0.0`） | WebUI 监听地址；本地源码部署默认仅回环可访问 |
| `KENSHIO_WEBUI_PORT` | `5340` | WebUI 控制台端口 |
| `KENSHIO_WEBUI_TRUSTED_HOSTS` | 未设置 | 逗号分隔的额外 Host 白名单；经反代/自定义域名访问时必填 |
| `KENSHIO_WEBUI_PASSWORD` | 未设置 | 非空值会在每次启动时覆盖已保存密码；轮换方式见 [WebUI 指南](./docs/guide/webui.md#轮换管理员密码) |
| `KENSHIO_BOOT_STATE_PATH` | `core/.boot-state.json` | 守护进程崩溃计数与安全模式状态文件路径 |
| `KENSHIO_SAFE_MODE` | `0` | 设为 `1` 时跳过业务插件加载，仅启动内核与控制台用于排障 |
| `KENSHIO_SMOKE_EXIT` | 未设置 | 设为 `1` 时检查所有扩展状态后自动退出（有插件失败则退出码为 `1`） |

</details>

---

## 内置能力一览（20 个扩展插件）

除内核自带的认知记忆、媒体库、模型路由与审批外，仓库开箱内置 20 个可按需启停与热重载的扩展插件：

### 对话、记忆与人格
| 插件 | 说明 | 控制台入口 |
| :--- | :--- | :---: |
| `ext-webchat` | 浏览器多模态聊天台（SSE 流式输出、中断生成、产物抽屉） | 一级「聊天」 |
| `ext-persona-evolve` | 人格受控区块的候选、审批、diff 对比与事务回滚 | `PersonaCenterView` |
| `ext-persona-learn` | 群聊语料分层采样，生成人格候选交由审批 | — |
| `ext-tts` | 出站语音合成与音色库管理 | `TtsView` |
| `ext-session-rules` | 按会话（群/私聊）覆盖模型、人格、唤醒策略与限流 | 配置中心 |

### 工具、知识与自动化
| 插件 | 说明 | 控制台入口 |
| :--- | :--- | :---: |
| `ext-sandbox` | 在内置 Linux 沙箱或独立 Sidecar 中运行 Python / Bash 并回传产物 | — |
| `ext-workspace` | 会话隔离工作区（读写、列举、发文件、`present_artifact` 交稿） | — |
| `ext-knowledge-base` | 基于本地 SQLite + 当前向量引擎的轻量文档/URL 知识库 RAG | `KnowledgeBaseView` |
| `ext-research` | 多引擎联网搜索（DeepSeek / Tavily / SearXNG / Bing / DuckDuckGo）与预算管理 | `ResearchView` |
| `ext-cron` | Cron / 一次性定时任务（直发消息、调工具或唤醒对话）与自然语言提醒 | `CronView` |
| `ext-mcp-skills` | 远程 HTTP/SSE/Streamable HTTP MCP 工具接入 + 低 Token 懒加载 `SKILL.md` | 插件与能力 |
| `ext-subagent` | 独立上下文子代理委派（专用模型、工具白名单、防递归保护） | `SubagentView` |

### QQ 生态（OneBot v11）
| 插件 | 说明 | 控制台入口 |
| :--- | :--- | :---: |
| `ext-qq-sense` | QQ 表情、骰子、卡片、合并转发、红包语义化及戳一戳/撤回/进退群感知 | — |
| `ext-qq-actions` | QQ 互动与群管动作工具、高危操作一次性确认码（`/qq confirm`）与审计 | — |
| `ext-qq-notify` | 好友/入群申请私聊通知管理员（去重 + 模板）与社交台 | `QqSocialView` |

### 观测、治理与运维
| 插件 | 说明 | 控制台入口 |
| :--- | :--- | :---: |
| `ext-observability` | Token 用量、KV-Cache 命中率、常驻工具建议、请求级瀑布流 Trace 与 `/stats` | 数据与日志 |
| `ext-command-mgr` | 全局斜杠指令与 LLM Tool 启停、重命名、触发词与常驻状态管理 | 插件与能力 |
| `ext-maintenance` | SQLite 一致性热备轮转、脱敏诊断包导出与 TOTP 2FA 登录保护 | 系统设置 |
| `tool-help` | `/help` 能力目录查询（按插件分组、关键词过滤） | — |
| `tool-ops` | `/reload` 插件热重载与 `/reboot` 优雅重启指令 | — |

---

## 编写你的第一个插件

在 `plugins/` 下新建一个 `.ts` 文件（统一从 `#kenshio/sdk` 导入原语，相对导入带 `.ts` 后缀）：

```ts
import { Context, type PluginConfigSchema } from '#kenshio/sdk';

export const name = 'tool-hello';
export const inject: string[] = ['pipeline'];

export const schema: PluginConfigSchema = {
  title: '问候示例插件',
  fields: {
    prefix: { type: 'string', label: '回复前缀', default: '你好' },
  },
};

export function apply(ctx: Context, config: Record<string, unknown> = {}): void {
  ctx.pipeline.registerTool({
    name: 'say_hello',
    slashCommand: 'hello',        // 支持 /hello 0-Token 直通
    triggers: ['打招呼', '问好'],   // 命中触发词才按需注入 LLM Schema
    scope: 'all',
    adminOnly: false,
    timeoutMs: 15_000,
    description: '向指定对象发送友好问候',
    parameters: {
      type: 'object',
      properties: { target: { type: 'string', description: '称呼对象' } },
      required: ['target'],
    },
    async execute({ target }) {
      return `${String(config.prefix ?? '你好')}，${String(target ?? '朋友')}！`;
    },
  });
}
```

保存后在 WebUI「插件与能力」点击重载，或在聊天中发送 `/reload tool-hello.ts` 即可生效。完整插件教程见 [插件开发指南](./docs/guide/plugin-dev.md) 与自动生成的 [插件契约速查](./docs/PLUGIN-CONTRACT.md)。

---

## 开发与验证

参与维护前建议先看 [ARCHITECTURE.md](./ARCHITECTURE.md) 和 [AGENTS.md](./AGENTS.md)；改动具体模块可查 [子系统参考卡片](./docs/subsystems/README.md)。

```bash
npm run dev                 # 直接启动 kernel（不经 boot.mjs，便于开发调试）
npm run check:fast          # 快速回归：类型检查 + 关键护栏/隐私/上下文测试
npm run check               # 完整交付检查（与 GitHub CI 相同：12 步全量校验 + WebUI 构建）
npm run build:ui            # 构建 web/ 前端产物至 public/
npm run docs:dev            # 本地预览文档站（docs-site/）
npm run eval                # 离线评估（80 场景语料 + 基线回归）
npm run docs:contract       # 从 src/contracts.ts 重新生成 docs/PLUGIN-CONTRACT.md
```

<details>
<summary>仓库目录结构</summary>

```text
kenshio/
├── boot.mjs                   # 外层进程守护（--permission、崩溃计数与安全模式）
├── boot-state-machine.mjs     # 守护进程纯函数状态机
├── Dockerfile                 # slim / full 多阶段生产镜像
├── docker/                    # 容器入口与 Python/Bash 沙箱执行器
├── docker-compose.*.yml       # Slim / Standard / Full / Sidecar 编排配置
├── scripts/                   # 统一 check.mjs 门禁、契约生成、评估与发布脚本
├── src/
│   ├── kernel.ts              # Profile 装配入口
│   ├── contracts.ts           # 全局核心契约与插件 SDK 聚合类型
│   ├── shared/                # 前后端共享的纯类型与常量（如模型角色）
│   ├── ledger/                # 认知 DAG 账本、隐私墙、SUPERSEDES、4 段工作记忆、Distiller
│   ├── engine/                # 8 节点状态图、Actor 调度、Effect 投递、主动引擎、pipeline
│   ├── runtime/               # PlatformManager、MediaVault、本地沙箱等运行时服务
│   ├── studio/                # /api/cognitive/* 与 /api/media/* 接口
│   ├── eval/                  # 离线评估与影子评估
│   ├── plugins/               # 核心内置插件（auth / storage / llm-router / webui 等）
│   └── workers/embed-worker.ts# 内置 bge-m3 ONNX 推理 Worker
├── plugins/                   # 可热重载业务插件区（20 个）
├── web/                       # 主控制台源码（React 19 + Vite 7 + Tailwind v4）
├── docs-site/                 # 文档网站前端（数据源为 docs/guide/*.md）
├── public/                    # build:ui 生成的静态产物（不提交入库）
├── data/                      # 运行态数据目录（memory.db / media / 配置，勿提交密钥）
├── core/                      # Boot 守护状态目录
├── eval/                      # 80 场景脱敏评估语料与基线
├── specs/v2-manifest.json     # 功能验收清单（48/48 verified）
├── docs/                      # 架构文档、使用指南、子系统卡片与部署手册
└── tests/                     # Vitest 单元、架构一致性与安全回归套件
```

</details>

---

## 部署前必读：控制台传输安全

WebUI 控制台本身提供**明文 HTTP**服务：本地源码运行默认仅监听 `127.0.0.1:5340`，容器镜像为端口映射监听 `0.0.0.0`。控制台承载管理员登录、Token 与模型 API Key 配置，因此：

1. **不要直接暴露到公网**：推荐放在 Nginx / Caddy / Cloudflare Tunnel 后面终止 TLS，仅对外暴露 HTTPS（443）。
2. **自定义域名反代**：把域名加入 `KENSHIO_WEBUI_TRUSTED_HOSTS`，容器只做内网端口映射。
3. **反代头信任**：启用 `trustProxyHeaders` 后服务端才按 `X-Forwarded-For` / `X-Forwarded-Proto` 识别真实客户端 IP 与 HTTPS，保证会话 Cookie 带 `Secure` 且登录限流不被伪造头绕过。
4. **备选访问方式**：也可以完全不开公网端口，直接通过 SSH 隧道（`ssh -L 5340:127.0.0.1:5340 user@host`）访问。

---

## 安全边界（如实说明）

读懂这一节比记住功能列表更重要——它决定你能把这个 Bot 部署在什么环境里。

**有代码级强制力的部分**

- **WebUI 鉴权与防跨站**：所有 `/api/*` 统一经过单一 HTTP Carrier，校验 Host 白名单、`Sec-Fetch-Site` / `Origin` 与会话鉴权；管理员密码使用 `scrypt` 存储，会话 Token 仅落盘 SHA-256 哈希；第三方 HTML 扩展页运行在无 `allow-same-origin` 的受限沙箱 `iframe` 中，并由服务端强制插件命名空间隔离。
- **隐私墙与表隔离**：所有记忆检索统一经 `PrivacyWall` 生成 `visibility + scope_key` 双条件过滤，异常输入默认拒绝（fail-closed）；业务插件在开发期门禁中被禁止直接 SQL 访问核心认知与媒体表。
- **硬守卫不可绕过**：`SafetyGate` 是状态图硬节点，先于任何插件守卫执行。
- **容器内代码隔离**：`ext-sandbox` 默认在受限 Linux 沙箱运行，Full 档位进一步运行在断网、非 root、无密钥的独立 Sidecar 容器中。

**没有进程级强制力、需要部署侧兜底的部分**

- **本地插件按「受信代码」对待**：`plugins/` 下的业务插件与内核同进程运行，可以访问 `fetch`、`fs`（含 `data/` 下的配置与密钥）与 `node:*`。开发期 ESLint、TypeScript 与架构测试属于**代码卫生与回归门禁，不是安全沙箱**；请只放入自己信任的插件源码，不要直接向公网暴露 WebUI，密钥优先通过环境变量或受控环境管理。
- **`node --permission` 只是防误操作的安全带**：Bot 进程为本地向量推理开启了 `--allow-worker` 与 `--allow-addons`，而 Node 权限模型不会自动约束新建的 Worker 或原生扩展。请用容器隔离和网络策略兜底，不要把它当作硬沙箱。
- **核心升级由部署负责**：内核升级通过构建/拉取新镜像并重建容器完成，不提供进程内热替换核心代码或 AI 自动改写宿主代码的功能。

---

## 进阶文档

- **使用与插件开发指南（`docs/guide/`）**：[什么是 Kenshio](./docs/guide/what-is-kenshio.md) · [WebUI 控制台](./docs/guide/webui.md) · [接入大模型](./docs/guide/providers.md) · [接入 QQ](./docs/guide/platform-qq.md) · [插件开发指南](./docs/guide/plugin-dev.md) · [路线图](./docs/guide/roadmap.md)
- [ARCHITECTURE.md](./ARCHITECTURE.md) — 架构总览与五层内核设计
- [PLUGINS.md](./PLUGINS.md) — 业务插件规格与索引
- [docs/PLUGIN-CONTRACT.md](./docs/PLUGIN-CONTRACT.md) — 自动生成的插件契约速查
- [AGENTS.md](./AGENTS.md) — 工程红线与交付门禁原则
- [docs/container.md](./docs/container.md) — Docker 部署、镜像构建与发布说明
- [docs/README.md](./docs/README.md) — 完整文档索引

---

## 开源协议

本项目基于 [MIT License](./LICENSE) 开源。
