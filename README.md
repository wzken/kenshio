# Kenshio（栞汐）

<p align="center">
  <strong>基于 <code>@deepseek-ai/cordis</code> 微内核的轻量、低 Token、可自演进 AI 聊天机器人框架</strong>
</p>

<p align="center">
  Kenshio v2 · <code>v2.0.0</code> / <code>CONTRACT_VERSION = 2</code> · Node.js 22.18+ 原生 TS 类型剥离 · 单文件 SQLite 认知 DAG · 8 节点显式状态图 · 统一接入与多模态资产库 · 主控制台认知工作台
</p>

---

## 核心特性

Kenshio v2 是「单文件 SQLite 认知 DAG + 8 节点显式状态图 + 统一接入与多模态资产库 + 主控制台同构工作台」架构，彻底取代 v1 的隐式钩子流水线与外挂记忆插件：

- **五层正交内核**：
  - `boot`：`boot.mjs` / `boot-state-machine.mjs`，PID 1 守护、退出码 `0/42`、崩溃计数与安全模式；
  - `runtime`：`storage-sqlite`、`llm-router`、`embed-builtin`、`auth`、`approval`、`jobs`、**`PlatformManager`**（双轨接入枢纽）、**`MediaVault`**（合并原媒体/表情包/ASR 的内容寻址资产库）；
  - `ledger`：只读认知账本（`atoms` + `links` + `core_blocks` + SQLite 事务化 `personas`）、隐私墙、确定性 `SUPERSEDES`、4 段式工作记忆、单一云端低价 `Distiller`；
  - `engine`：8 节点显式类型化状态图、按 `scopeKey` 串行的 `ActorScheduler`、统一 `EffectDispatcher`、零模型 `Replay / Fork` 与正式流水线服务 `pipeline`（工具注册/权限链、守卫、显式回合规则）；
  - `studio`：`/api/cognitive/*`（15 条）+ `/api/media/*`（11 条）与主控制台「认知中心（Space / Working Memory / Flow 三视图）」+「媒体与表情包」一级工作台。
- **认知内核写死、插件只读隔离**：`src/ledger/**`、`src/engine/**`、`src/runtime/**` 只读且不可热卸载；业务插件统一从 `#kenshio/sdk` 访问核心能力，开发期由 `npm run check` 与架构测试拦截核心目录深引和核心表原生 SQL，运行时诊断绝不写入 `atoms` / `links`（`ISOL-01`）。
- **务实缓存优先 + 尾部极速工作记忆**：上下文严格分为稳态锚点（人格 + 常驻工具 Schema + 低频核心块）/ 近期现场窗 / 动态工作记忆尾槽（本地 FTS5 + 热冷 `vec0` + 图谱 + 别名的多路 RRF 融合，强制过隐私墙）/ 当前刺激四段，兼顾 KV-Cache 与召回质量。
- **统一边界与共用大脑**：`Utterance` / `Claim` / `RELATES` / `SUPERSEDES` 仅按 `scope_key` + `visibility` 隔离；`ext-knowledge-base` 与 `ext-mcp-skills` 保持独立热加载插件，仅通过工具原语交互。
- **双轨接入与多模态一等公民**：`PlatformManager` 解耦传输地址 `endpoint`（`<adapterId>:<chatType>:<targetId>`）与认知作用域 `scopeKey`（`<network>:group:<gid>` / `<network>:private:<uid>`），OneBot v11 与后续 Milky 共享 `qq:` 记忆域；`MediaVault` 以 `data/media/blobs/<2hex>/<sha256>.<ext>` 内容寻址共享底层字节，但 caption/OCR/ASR/审核/角色元数据严格按 `(sha256, scope_key)` 隔离。
- **多协议模型路由与自愈**：`openai`（含 DeepSeek / 聚合反代 / `llama.cpp`）、`gemini`、`anthropic`、`ollama`；L1 端点元数据直采 → L2 启发式补全 → L3 运行时 400 Quirks 自愈；8 种任务角色（`chat` / `vision` / `distill` / `judge` / `coding` / `embed_text` / `embed_vision` / `asr`）+ 重试/Fallback。
- **现代主控制台（React 19 + Vite 7 + Tailwind v4）**：运行态纯静态托管，默认端口 **`5340`**；一级工作台 `CognitiveView`（`react-force-graph` 记忆星图 / 纯 SVG 工作记忆 / `@xyflow/react` 流程）与 `MediaVaultView`（鉴权 Blob + `URL.createObjectURL`），另有受限沙箱扩展页。
- **隔离执行（`ext-sandbox`）**：默认使用容器内的 Linux 沙箱运行 Python/Bash，也可配置独立 Sidecar。脚本断网、无密钥、限额，图表/Excel/PDF 产物可直接发回聊天窗口。
- **本地插件目录管理**：插件源码直接放入 `plugins/`，WebUI 只负责发现、启停、配置与热重载；在线 GitHub 安装、`plugin-sources.json` 溯源与运行期 AST/typecheck 假沙箱已下线，代码准入统一由开发/CI 期的 `npm run check` 完成。
- **7×24 守护**：外层 `boot.mjs` 以 Node `--permission` 拉起 Bot；连续崩溃自动进入 `KENSHIO_SAFE_MODE=1` 并按指数退避重启；核心升级通过替换镜像/容器完成，不再做进程内 A/B 热更新。
- **评估驱动**：`src/eval/**` + `eval/**` 提供 80 场景脱敏语料、273 项检查基线、真实模型影子评估（`eval:shadow`）与趋势追踪（`eval:shadow:trend`）。

---

## 内置业务插件（19 个 / 6 个 React 内置视图）

主控制台一级工作台已承接记忆、媒体、表情包、聊天、配置、观测与插件治理；仍需插件私有多页交互的 6 个业务页由 `web/src/views/extensions/` 内的 React 19 视图渲染，不再加载 `plugins/ui/*.html` 或 Vue 运行时：

| 插件 | 说明 | 界面入口 |
| :--- | :--- | :---: |
| `ext-webchat` | 浏览器多模态聊天台（真 SSE 流式、离线回放、`atomId` 锚定、产物抽屉） | 一级 `chat` |
| `ext-session-rules` | 按 `sessionId` 覆盖模型/人格/唤醒模式/速率限制与 `/sid` | 配置中心 |
| `ext-command-mgr` | 全局斜杠指令与 LLM Tool 启停、重命名、触发词与常驻状态治理 | 插件与能力 |
| `ext-cron` | Cron / 一次性定时任务（直发消息 / 盲调工具 / 唤醒 Actor）+ 自然语言设提醒 | `CronView` |
| `ext-knowledge-base` | 复用 SQLite + 当前 Embedding Profile 的轻量文档/URL 知识库 RAG 工作台 | `KnowledgeBaseView` |
| `ext-observability` | Token 用量、KV-Cache 命中率、常驻工具建议、请求级瀑布流 Trace 与 `/stats` | 数据与日志 |
| `ext-mcp-skills` | 远程 HTTP/SSE/Streamable HTTP MCP 工具接入 + 低 Token 懒加载 `SKILL.md` | 插件与能力 |
| `ext-subagent` | 独立上下文子代理编排（专用模型 + 受限工具白名单 + 防递归保护） | `SubagentView` |
| `ext-maintenance` | SQLite 一致性热备轮转、自动脱敏诊断包导出与 RFC 6238 TOTP 2FA | 系统设置 |
| `ext-research` | 多引擎联网搜索（DeepSeek/Tavily/SearXNG/Bing/DuckDuckGo）+ 自动换家 + 用量预算 | `ResearchView` |
| `ext-qq-sense` | OneBot QQ 表情/骰子/卡片/转发/红包语义化、防伪标签与戳一戳/撤回/进退群感知 | — |
| `ext-qq-actions` | 零耦合 OneBot 互动与群管动作工具、高危操作一次性确认码（`/qq confirm`）与审计 | — |
| `ext-qq-notify` | 好友/入群申请私聊通知 Bot 管理员（去重 + 模板） | `QqSocialView` |
| `ext-persona-learn` | 群聊语料分层采样，生成人格候选并交给 `ext-persona-evolve` 审批 | — |
| `ext-persona-evolve` | 人格受控区块的候选、审批、diff 与回滚（SQLite 事务化） | `PersonaCenterView` |
| `ext-workspace` | 会话沙箱工作区：5 个非常驻工具（读写/列表/直接发文件/显式交稿 `present_artifact`）+ 路径穿越与符号链接防御 | — |
| `ext-sandbox` | 在内置 Linux 沙箱或可选 Sidecar 中运行 Python/Bash，并将产物直接发回聊天窗口 | — |
| `tool-help` | `/help` 能力目录（按插件分组、关键词过滤） | — |
| `tool-ops` | `/reload` 插件热重载与 `/reboot` 整机优雅重启运维指令 | — |

> 业务插件**不设单文件行数硬上限**（按职责拆分即可）；自演进控制台页（`plugins/ui/evolution.html`）已于 v2.1.13 随子系统下线。原 `memory-iris` / `ext-media` / `ext-meme` / `ext-asr` / `ext-proactive` / `ext-persona` / `ext-learning` / `ext-web-read` / `ext-memory-wiki` / `ext-deps` 已在 M6/v2.1.13 清场，能力分别迁入 `src/ledger`、`src/runtime/media-vault.ts`、`src/engine` 与主控制台。

---

## 快速开始

### 环境要求

- **Node.js ≥ 22.18.0**（支持原生 TypeScript 类型剥离与 `--permission` 模型）
- 可选：OneBot v11 协议端（如 NapCat / Lagrange / SnowLuma）用于接入 QQ；不接 QQ 也可直接用内置「聊天测试台」体验完整功能

### 安装与启动

```bash
# 1. 在仓库根目录按 package-lock.json 安装依赖，与 CI 使用相同的参数
npm ci --legacy-peer-deps

# 2. 构建 Studio 首页与静态资源至 public/
npm run build:ui

# 3. 启动守护进程与 Bot（首次运行如未指定密码，将在终端自动打印随机初始管理员密码）
npm start
```

启动后打开浏览器访问控制台：**`http://localhost:5340`**

1. 登录 WebUI → **配置中心 → 模型服务**：添加一个 OpenAI / Gemini / Anthropic / Ollama 端点，点击「探测模型」拉到模型列表，然后在角色绑定里把「主力对话」（及可选「记忆蒸馏」「视觉理解」「语音识别」）指给对应模型；
2. 左侧 **认知中心** 查看记忆星图 / 工作记忆 / 流程三视图，**媒体库** 查看 `MediaVault` 资产与表情包；
3. 左侧 **聊天** 即可直接进入 WebChat 对话测试（支持流式输出、中断生成与右侧产物抽屉）；
4. 如需接入 QQ，在 **配置中心 → 平台接入（OneBot v11）** 填写正向或反向 WebSocket 地址与 Token 即可。

> **接入提醒**：OneBot 建立连接（含 NapCat 掉线后的自动重连）会写一条 `info` 运行日志（`[plugin:adapter-onebot] OneBot 已接入：QQ … · 协议端 … · 上次断开 …`），断开时写 `warn` 日志；均可在 WebUI「日志」页查看，不会私聊发消息。

### 常用环境变量

| 环境变量 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `KENSHIO_WEBUI_HOST` | `127.0.0.1`（容器镜像内为 `0.0.0.0`） | WebUI 监听地址；非容器部署默认仅回环可达 |
| `KENSHIO_WEBUI_PORT` | `5340` | WebUI 控制台监听端口 |
| `KENSHIO_WEBUI_TRUSTED_HOSTS` | 未设置 | 逗号分隔的额外 Host 白名单；反代/自定义域名部署时必配，仍受 Origin/Fetch Metadata 校验 |
| `KENSHIO_WEBUI_PASSWORD` | 未设置 | 非空值在每次启动时覆盖已保存的密码。首次启动且无已保存密码时生成随机密码。轮换步骤见 [WebUI 指南](./docs/guide/webui.md#轮换管理员密码)。 |
| `KENSHIO_BOOT_STATE_PATH` | `core/.boot-state.json` | Boot 崩溃计数与安全模式状态；相对路径以项目根目录解析，容器内默认 `/app/core/.boot-state.json` |
| `KENSHIO_SAFE_MODE` | `0` | 设为 `1` 时跳过本地扩展的自动加载，启动核心与控制台用于排障 |
| `KENSHIO_SMOKE_EXIT` | 未设置 | 设为 `1` 时检查本地扩展状态，随后释放资源并退出。有扩展加载失败时退出码为 `1` |

### Docker 生产部署

仓库内置三档独立 Docker 配置，同时保留默认 `docker-compose.yml` 兼容入口；所有档位共享数据卷，可随时无损互切：

- **Full 完整版（双容器）**：`docker-compose.full.yml` + `.env.full.example`（`bge-m3-q8` + 图表/文档库 + 默认同时拉起独立无公网 Docker `sandbox` Sidecar 容器）
- **Standard 中位版（单容器全功能）**：`docker-compose.standard.yml` + `.env.standard.example`（保留 `bge-m3-q8` + 图表/文档库 + 内置 Linux 单容器沙箱，不含独立 Docker Sidecar 沙盒容器）
- **Slim 轻量版（单容器精简）**：`docker-compose.slim.yml` + `.env.slim.example`（跳过 ~570 MB `bge-m3` 权重与重型 Python 库/字体，`mem_limit: 1g`）

```bash
mkdir -p data plugins
sudo chown -R 1000:1000 data plugins

# Full 完整版（双容器；需在 .env 填入随机 KENSHIO_SANDBOX_TOKEN）
cp .env.full.example .env
DOCKER_BUILDKIT=1 docker compose -f docker-compose.full.yml up -d --build --wait

# Standard 中位版（单容器全功能，无独立 Docker 沙盒）
cp .env.standard.example .env
DOCKER_BUILDKIT=1 docker compose -f docker-compose.standard.yml up -d --build

# Slim 轻量版（单容器精简）
cp .env.slim.example .env
DOCKER_BUILDKIT=1 docker compose -f docker-compose.slim.yml up -d --build
```

在 `http://localhost:5340` 打开控制台，通过 `docker compose -f <配置文件> logs bot` 查看首次启动生成的随机密码。内置执行的 Linux 内核要求与 Sidecar 原理见 [容器部署指南](./docs/container.md)；交由 AI 编程/运维代理自动部署时，请让其遵循 [AI 自动化部署手册](./docs/deploy-ai.md)。

本体 Release 打包（生成根级 `src/` + `public/` 的 ZIP 与 `release.json`）：

```bash
npm run release:core -- --version 2.0.0 --repo <owner>/<repo> --build-ui
```

v1 数据迁移脚本已移除；跨大版本升级请先冷备 `data/`，使用历史版本完成迁移后再全量重建镜像。完整说明见 [docs/container.md](./docs/container.md)。

### 开发与测试命令

维护前先读[项目架构](./ARCHITECTURE.md)和[维护约定](./AGENTS.md)。修改具体模块时，[子系统索引](./docs/subsystems/README.md)列出了源码入口和定向测试。开发中可用 `npm run check:fast` 快速验证，提交前运行 `npm run check`，与 GitHub CI 使用同一套检查。

```bash
npm run dev                        # 不经 boot.mjs 守护直接启动 kernel（开发调试）
npm run typecheck                  # 后端 TypeScript 类型检查 (tsc --noEmit)
npm run test                       # 运行全量 Vitest 单测
npm run check:fast                 # 快速反馈：类型检查、关键护栏/隐私/上下文/主题回归
npm run check                      # 后端、WebUI 和文档站类型检查，单测与功能清单，eval、覆盖、lint、契约、接线检查及 WebUI 构建
npx tsc -p web/tsconfig.json       # WebUI 前端类型检查
npm run build:ui                   # 重新构建 web/ 前端产物至 public/
npm run eval                       # 离线评估（80 场景语料 + baseline 回归）
npm run eval:shadow                # 真实模型影子评估（用 data/ 里的群聊数据，需网关可用）
npm run eval:shadow:trend          # 影子评估趋势（通过率/均分/规则 flags）
npm run docs:contract             # 从 src/contracts.ts 重新生成 docs/PLUGIN-CONTRACT.md
```

> 首次启动与本体 Release 打包前须执行 `npm run build:ui`（Release 可用 `--build-ui` 自动执行）。
> `public/` 为生成目录，不提交构建产物；控制台验收使用 `npm run dev` 启动的真实 WebUI，Docker 构建会自动生成前端产物。
> 完整使用与开发文档网站位于 `docs-site/`（数据源为 `docs/guide/*.md`），可执行 `npm run docs:dev` 本地预览或 `npm run docs:build` 生成静态站点。

---

## 仓库目录结构

```text
kenshio/
├── boot.mjs                   # 外层进程守护（--permission 沙箱、Exit 0/42/43、崩溃计数与安全模式）
├── boot-state-machine.mjs     # 守护进程纯函数状态机
├── Dockerfile                 # slim / full 多阶段生产镜像（lockHash、健康检查）
├── docker/entrypoint.sh       # 容器入口（可写卷校验、空 plugins 卷播种）
├── docker/sandbox/            # Sidecar 镜像 + 零依赖执行器（Python/Bash、断网、非 root）
├── docker-compose.yml         # 默认 Compose 配置（full 镜像，单容器）
├── docker-compose.sidecar.yml # 用于默认部署的可选独立沙盒
├── docker-compose.full.yml    # Full 完整版配置（bot + 独立 Docker sandbox 双容器）
├── docker-compose.standard.yml# Standard 中位版配置（单容器全功能：bge-m3 + 图表/文档库 + 内置沙箱）
├── docker-compose.slim.yml    # Slim 轻量版配置（单容器精简：跳过模型与重型 Python 库）
├── .env.full.example          # Full 完整版环境变量模板
├── .env.standard.example      # Standard 中位版环境变量模板
├── .env.slim.example          # Slim 轻量版环境变量模板
├── scripts/                   # 门禁 / 契约生成 / 评估 / 发布脚本
├── src/
│   ├── kernel.ts              # Profile 装配入口（安全模式与 SMOKE_EXIT）
│   ├── contracts.ts           # 全局唯一只读契约（CONTRACT_VERSION = 2）与 Cordis 原语转发层
│   ├── ledger/                # 认知 DAG 账本、隐私墙、SUPERSEDES、4 段工作记忆、Distiller
│   ├── engine/                # 8 节点状态图、Actor 调度、Effect 投递、主动引擎、pipeline（工具/守卫/回合规则）
│   ├── runtime/               # PlatformManager、MediaVault 等运行时服务
│   ├── studio/                # /api/cognitive/* + /api/media/*（Studio HTTP）
│   ├── eval/                  # 离线评估跑器、指标、judge、v2 parity runner
│   ├── plugins/               # 核心插件（lifecycle/auth/storage/llm-router/webui…）
│   └── workers/embed-worker.ts# 内置 bge-m3 ONNX 推理 Worker
├── plugins/                   # 可热重载业务插件区（19 个，不设行数硬上限）
├── web/                       # 主控制台源码与 public/ 静态源文件（React 19 + Vite 7 + Tailwind v4）
├── public/                    # build:ui 生成的静态产物（不入库，供 WebUI / Release 使用）
├── data/                      # 运行态唯一数据可写区（memory.db / media / plugin-data，勿提交密钥）
├── core/                      # Boot 独占状态目录（Docker 下为 kenshio-core 命名卷，仅 .boot-state.json）
├── eval/                      # 80 场景脱敏语料与 baseline.json
├── specs/v2-manifest.json     # v2 功能清单（47/47 verified）
├── docs/                      # v2 架构总览、分册、契约速查、评估与历史归档
└── tests/                     # Vitest 单元、架构一致性与安全回归套件
```

---

## 编写你的第一个插件

在 `plugins/` 下新建一个 `.ts` 文件（统一从 `#kenshio/sdk` 导入原语，相对导入须带 `.ts` 后缀；行数不限，按职责拆分即可）：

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
    triggers: ['打招呼', '问好'],   // 命中唤醒词才按需注入 LLM Schema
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

保存后在 WebUI「插件与模块中心」点击重载或聊天发送 `/reload tool-hello.ts` 即可零停机生效。新插件请优先使用 v2 核心服务（`ctx.cognitive` / `ctx.platform` / `ctx.media` / `ctx.actor` / `ctx.graph`）；`ctx.pipeline.registerTool` / `registerGuard` / `registerTurnRule` 是正式接口（v1 的 `filter` / `decide` 优先级链与 `bot/reply-committed` 已在 2.1.11 删除）；`bot/prepare-context` / `bot/after-llm` 仍是存量上下文注入/观测插件的受控兼容面，`registerGuard` 按注册顺序执行且不可绕过 `SafetyGate`。

---

## 部署前必读：控制台传输安全

WebUI 控制台是**明文 HTTP**服务，源码运行默认只监听 `127.0.0.1:5340`；容器镜像为端口映射显式覆盖为 `0.0.0.0`。它承载口令登录、Token 与插件配置（含 API Key），因此：

1. **不要把它直接暴露到公网**。标准做法是放在 Nginx/Caddy/Cloudflare Tunnel 后面，由反向代理终止 TLS，只对外暴露 443；
2. 自定义域名经反代访问时，把域名写入 `KENSHIO_WEBUI_TRUSTED_HOSTS`，并在容器网络里只做内网端口映射；
3. 开启 `trustProxyHeaders` 后，服务端才会按 `X-Forwarded-For`/`X-Forwarded-Proto` 识别真实客户端 IP 与 HTTPS（否则会话 Cookie 不会带 `Secure`，登录限流也可能被伪造头绕过——鉴权层已只信任最右一跳并校验 IP 格式）；
4. 启动日志在监听非回环地址时会主动打印一次告警，提醒你确认前面有 TLS 反代。

> 备选：只用 SSH 隧道（`ssh -L 5340:127.0.0.1:5340 user@host`）访问，不对外开端口。

## 安全边界（如实说明）

读懂这一节比记住功能列表更重要——它决定你能把这个 bot 放到什么位置。

**有强制力的部分**

- WebUI：单一 `handleHttp` Carrier 统一执行 Host 权威白名单、`Sec-Fetch-Site`/`Origin`、会话鉴权与 `authDisabled` 只读门禁；密码 scrypt 存储、会话 token 为 CSPRNG、扩展页在**无 `allow-same-origin`** 的 iframe 中运行且服务端强制 `X-Kenshio-Ext-Plugin` 命名空间隔离；Studio `/api/cognitive/*` 与 `/api/media/*` 同样走主会话鉴权 + 同源 CSRF。
- 隐私墙：所有记忆读取同时按 `visibility` 与 `scope_key` 过滤，派生数据继承最严可见性；业务插件禁止直接 SQL 访问 11 张核心认知/媒体表（`ISOL-01`）。
- `SafetyGate` 是状态图硬节点，先于任何插件 guard/filter 执行，不支持绕过。
- 核心升级通过发布新镜像并 `docker compose up -d --build` 完成；`boot.mjs` 只负责子进程守护、退出码 `0/42` 与连续崩溃安全模式，不再信任宿主 `core/` 旧 release。

**没有强制力、需要你自己兜底的部分**

- **插件按「受信代码」对待**（`docs/architecture/foundation.md` 的既定决策，不是待办）：同一进程内运行，权限模型放行 `fetch`、`fs.readFile`（含 `data/` 下的端点密钥）与 `node:*` 内建。因此「门禁 lint」只是代码卫生，不是安全边界。若允许非管理员内容触发自演进，一次间接提示注入即可让新插件把密钥外发。**必须由部署侧兜底**：不要把 WebUI 直接暴露公网、用容器网络策略限制出站、密钥优先走环境变量注入。
- **`node --permission` 只是 seat belt，不是安全边界**：Bot 进程为 embedding 需要 `--allow-worker`，而 Node 22+ 的权限模型**不会继承到 worker 线程**，`new Worker(code, { eval: true, execArgv: [] })` 可以丢掉继承的权限参数重建线程（实测可写授权目录外、可起子进程）；`--allow-addons` 也允许加载任意原生模块。因此"`core/` 仅 Boot 可写"是设计约定而非内核强制，请把它当防误操作，不要当容器隔离的替代。
- 开发期 ESLint、TypeScript 与架构测试是**代码卫生和回归检查，不是安全隔离**；同进程内的受信插件仍可能通过动态 `import`、方括号属性访问等绕过静态检查。
- **核心升级由部署负责**：进程内 A/B 热更新已移除，`boot.mjs` 只做子进程守护与崩溃安全模式；升级请发布新镜像并重建容器。
- `evolve` 的 CLI 模式会以当前容器用户身份启动外部 agent CLI（不受 `--permission` 约束），只在事后检测受保护文件变更。仅在容器内、且信任该 CLI 的前提下启用。
- 内置插件视图随 React 主控制台构建，不加载外部 CDN 或 Vue 运行时；仍支持的可选 iframe 扩展页继续运行在无 `allow-same-origin` 的受限沙箱中。

---

## 进阶文档

- **用户与开发文档站（`docs/guide/` + `docs-site/`）**：
  - [什么是 Kenshio](./docs/guide/what-is-kenshio.md) · [WebUI 控制台](./docs/guide/webui.md) · [接入大模型](./docs/guide/providers.md) · [接入 QQ](./docs/guide/platform-qq.md) · [插件开发指南](./docs/guide/plugin-dev.md) · [路线图](./docs/guide/roadmap.md)
- [ARCHITECTURE.md](./ARCHITECTURE.md) — **唯一现行架构总览**与分册索引
- [PLUGINS.md](./PLUGINS.md) — 业务插件清单与规格
- [docs/PLUGIN-CONTRACT.md](./docs/PLUGIN-CONTRACT.md) — 自动生成的契约速查（服务/事件/类型/踩坑）
- [AGENTS.md](./AGENTS.md) — AI Coding Agent 开发铁律与核心护栏
- [docs/README.md](./docs/README.md) — 文档索引（架构分册、评估体系、专项设计与部署手册）
- [docs/architecture/EVAL-SYSTEM.md](./docs/architecture/EVAL-SYSTEM.md) — 评估体系：离线语料与真实模型影子评估
- [docs/container.md](./docs/container.md) — Docker 镜像构建、生产部署与本体 Release 发布/回滚
