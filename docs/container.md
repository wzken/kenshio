# 生产容器、v1→v2 迁移升级与本体 Release 指南

## 1. 镜像形态

| target | 内容 | 体积（约） | bge-m3 行为 |
| :--- | :--- | :--- | :--- |
| `slim`（直接构建默认） | Node 22 + 生产依赖 + WebUI + Python 3 / libseccomp2 | ~850–950 MB | 首次启用时下载到 `data/models/`（需可写 data 卷 + 出网） |
| `full` | `slim` + `/app/models/bge-m3-q8/` | ~1.4–1.6 GB | 直接加载内置模型，`KENSHIO_BGE_M3_DIR=/app/models/bge-m3-q8` |

两种镜像都内置 `@huggingface/transformers`（`full` 另带 q8 ONNX 权重），因此 slim 也可以在运行期下载模型。

```bash
# 默认构建 slim
docker build -t kenshio/bot:slim .

# full：默认从 HuggingFace 下载 q8 权重；可使用镜像加速
docker build --target full -t kenshio/bot:full \
  --build-arg KENSHIO_MODEL_MIRROR=https://hf-mirror.com .

# 或先下载到构建上下文，再构建（离线/可复现）
node scripts/fetch-bge-m3.mjs --dest models/bge-m3-q8
docker build --target full -t kenshio/bot:full .
```

`models/bge-m3-q8/` 只读取 `onnx/model_quantized.onnx`（约 570 MB），不要放 `model.onnx` / `model_fp16.onnx`。

## 2. 运行前准备

仓库提供三档专用 Compose 配置及默认兼容入口（均共用 `./data`、`./plugins`、`kenshio-core` 与 `kenshio-workspaces`，可随时无损互切）：

| 文件 | 配套模板 | 形态 | 说明 |
| :--- | :--- | :--- | :--- |
| `docker-compose.full.yml` | `.env.full.example` | Full 完整版（双容器） | `bot` + 独立 Docker `sandbox` Sidecar 默认同时启动；含 `bge-m3-q8` + Python 图表/文档库与中文字体，需配置 `KENSHIO_SANDBOX_TOKEN` |
| `docker-compose.standard.yml` | `.env.standard.example` | Standard 中位版（单容器全功能） | 仅启动 `bot` 单容器（无独立 Docker Sidecar）；保留 `bge-m3-q8` + Python 图表/文档库与中文字体 + 内置 Linux Landlock/seccomp 沙箱 |
| `docker-compose.slim.yml` | `.env.slim.example` | Slim 轻量版（单容器精简） | 跳过 ~570 MB `bge-m3` 权重与重型 Python 库/字体（`mem_limit: 1g`），极速构建，适合低配机或外部 Embedding API |
| `docker-compose.yml` | `.env.example` | 默认入口 | 默认单容器 full 构建，可通过 `.env` 切换 `KENSHIO_BOT_TARGET` 和 `INSTALL_SANDBOX_PY`，也可叠加 `docker-compose.sidecar.yml` |

> 需要让 AI 代理自动完成环境探测、国内镜像源加速、部署与验收时，请直接让其阅读并执行 [AI 自动化 Docker 部署手册](./deploy-ai.md)。

根文件系统是只读的。Bot 挂载宿主 `data/`、`plugins/`，并单独挂载 `kenshio-core` 和 `kenshio-workspaces` 命名卷。Linux 宿主按所需档位执行：

```bash
mkdir -p data plugins
sudo chown -R 1000:1000 data plugins

# Full 完整版（bot + 独立 Docker sandbox 双容器；先在 .env 填入随机 KENSHIO_SANDBOX_TOKEN）
cp .env.full.example .env
DOCKER_BUILDKIT=1 docker compose -f docker-compose.full.yml up -d --build --wait

# Standard 中位版（单容器全功能：bge-m3 + 图表/文档库 + 内置沙箱，无独立 Docker 沙盒）
cp .env.standard.example .env
DOCKER_BUILDKIT=1 docker compose -f docker-compose.standard.yml up -d --build

# Slim 轻量版（单容器精简：无内置 bge-m3 与重型 Python 库）
cp .env.slim.example .env
DOCKER_BUILDKIT=1 docker compose -f docker-compose.slim.yml up -d --build
```

`kenshio-core:/app/core` 由 compose 自动创建，只保存 `.boot-state.json`；如需改为宿主目录，可显式挂载 `./core:/app/core` 并确保 UID 1000 可写。不得把 `core/` 并入 Bot 的 Node 可写白名单。

Windows PowerShell 配合 Docker Desktop 的 Linux 容器可使用以下命令。

```powershell
New-Item -ItemType Directory -Force data, plugins | Out-Null
docker compose up -d --build
```

在 `http://localhost:5340` 打开 WebUI。首次启动会生成随机密码，通过 `docker compose logs bot` 查看。复制 `.env.example` 为 `.env` 可配置密码、镜像类型和可选 Python 库。Compose 默认构建 `full`。设置 `KENSHIO_BOT_TARGET=slim` 可跳过内置模型权重构建。构建镜像地址可用 `APT_MIRROR`、`NPM_REGISTRY`、`PIP_INDEX_URL` 与 `KENSHIO_MODEL_MIRROR` 覆盖。

WebUI 和 OneBot 的宿主端口默认绑定 `127.0.0.1`。需要从其他机器访问时，分别设置 `KENSHIO_WEBUI_BIND_IP` 或 `KENSHIO_ONEBOT_BIND_IP` 为宿主的指定地址。为远程 WebUI 配置可信 Host，并为 OneBot 反向 WebSocket 配置访问令牌。OneBot 默认路径为 `/onebot/v11/ws`。Bot 容器的 `/tmp` 使用 256 MiB 的 tmpfs，权限为 `1777`。

镜像直接把 `src/`、`specs/` 与构建后的 `public/` 复制到 `/app`；`boot.mjs` 只拉起 `/app/src/kernel.ts`。核心升级通过重新构建镜像完成，不存在 `core/current` 软链或旧 release 覆盖风险。
`plugins` 卷为空时，入口脚本会把镜像自带的 `plugins-seed/` 复制进去（不会覆盖已有文件）。

镜像内已写入 `/app/node_modules/.kenshio-lock-hash`，值等于 `sha256(package-lock.json)`；发布/验收时可与 `release.json.lockHash` 对照，确认清单与镜像一致。

### 2.1 内置 Linux 沙箱

单容器部署默认启用内置 Python/Bash 执行器。执行环境使用 Landlock 限制文件访问，使用 seccomp 禁止联网，并限制运行时间和资源。脚本使用隔离的环境变量和当前会话工作区。可用性可在配置中心查看。

内置执行要求 Linux x86-64 或 arm64，内核启用 Landlock ABI 1 或更高版本（上游 Linux 5.13 起；5.19+ 自动启用 ABI 2，6.2+ 自动启用 ABI 3），并要求 Docker 的 seccomp 配置允许 `landlock_create_ruleset`、`landlock_add_rule` 与 `landlock_restrict_self`。Docker Engine 23 及更新版本的默认配置允许它们。Docker Desktop 由 Linux 虚拟机提供内核。隔离探测失败时，Bot 继续运行，内置执行保持禁用。可设置 `KENSHIO_LOCAL_SANDBOX=0` 显式禁用。

默认安装 `matplotlib`、`pandas`、`openpyxl`、`pypdf`、`python-docx`、`EbookLib` 与中文字体。Matplotlib 使用无界面的 `Agg` 后端，字体缓存位于每次执行的临时目录。可在 `.env` 中设置 `INSTALL_SANDBOX_PY=false` 并重建 Bot，省去这些库与字体。

### 2.2 可选 Sidecar

`docker-compose.sidecar.yml` 的 `sandbox` 服务使用 `internal: true` 的 `sandbox_net`、只读根和 `mem_limit: 512m` / `cpus: "1.0"` / `pids_limit: 64`。Bot 将 `kenshio-workspaces` 挂到 `/app/data/workspaces`，Sidecar 只将同一卷挂到 `/workspaces`。卷由 Docker 的 Linux 文件系统提供 POSIX ACL，Windows/macOS 的宿主 bind mount 因此无需支持 ACL 或 `user.*` 扩展属性。已有宿主 `data/workspaces/` 仍在磁盘上。需要延续历史工作区时，停机备份，再将会话子目录导入命名卷并设置 `1000:1000` 所有权。

将下列设置加入 `.env`，并将令牌值换成 `openssl rand -hex 32` 生成的随机值。Bot 通过内部 URL 调用 Sidecar，令牌由 Compose 同时注入两端。启用 Sidecar 时，Compose 在缺少令牌时拒绝启动。

```dotenv
KENSHIO_SANDBOX_URL=http://sandbox:8080
KENSHIO_SANDBOX_TOKEN=<随机令牌>
```

```bash
docker compose -f docker-compose.yml -f docker-compose.sidecar.yml up -d --build --wait
```

Sidecar 预装 `pandas` / `matplotlib` / `openpyxl` / `pypdf` / `reportlab` / `pillow` / `python-docx` / `ebooklib` 与 `fonts-noto-cjk`，可渲染中文图表并解析知识库文档。脚本运行环境与请求凭据隔离。Sidecar 不可达时，依赖它的执行请求会返回不可用提示。

HTTP 协调器使用 UID 0 和 Compose 中明确列出的最小权限。协调器为各工作区分配独立的非特权 UID/GID，范围为 20000–59999，通过 POSIX ACL 临时授权当前工作区。执行器清空补充组、继承和 ambient capabilities，设置 `no-new-privileges`，并通过 seccomp 禁止联网。协调器限制 `/proc` 窥探，并在执行结束后终止进程组、撤销 ACL。Sidecar 开放监听前检查卷的 ACL 并实际启动一次降权执行器。使用自定义 Docker 用户命名空间时，映射需要包含分配范围。探针失败时可查看 `docker compose logs sandbox`。

Boot 状态路径由 `KENSHIO_BOOT_STATE_PATH` 覆盖，容器默认 `/app/core/.boot-state.json`；健康存活只清零崩溃计数与退避，不会清除安全模式。

## 3. 构建本体 Release

```bash
# 先确保 WebUI 产物是最新（或加 --build-ui）
npm run build:ui

npm run release:core -- \
  --version 2.0.0 \
  --repo <owner>/<repo> \
  --build-ui
```

产物：

```text
dist/release/
├── 2.0.0/
│   ├── kenshio-core-2.0.0.zip
│   ├── release.json
│   └── SHA256SUMS
└── release.json        # 最新清单副本
```

- ZIP 根目录只有 `src/` 与 `public/`，不包含 `node_modules`、`plugins/`、`data/`、`boot*.mjs`、`package-lock.json` 或符号链接；解压上限 256 MB / 10000 个文件，且必须为 store/deflate 压缩。
- `release.json` 不放进 ZIP，需单独发布到 `raw.githubusercontent.com/<owner>/<repo>/main/release.json`。字段：`version`、`sha256`（ZIP 字节）、`lockHash`、`node`、可选 `zipUrl`。
- 把 ZIP 上传到 GitHub Release 资产（`zipUrl` 指向该资产），再提交根目录 `release.json`。
- 若本次改动涉及 `package.json` / 依赖 / 原生模块（如 v2 新增 `@xyflow/react`、`echarts`、`cytoscape`），**必须先构建并发布新镜像**；WebUI 只展示当前版本，不执行本体更新。

## 4. 核心升级

核心升级通过发布新镜像并重建容器完成：`docker compose build bot && docker compose up -d --force-recreate bot`。镜像内不再包含 `core-seed`/A/B 槽位，`boot.mjs` 仅做子进程守护、退出码 `0/42` 与连续崩溃安全模式。


## 5. 从 v1 升级到 v2 切流与应急回滚规程

> [!IMPORTANT]
> 由于 Kenshio v2 新增了 `@xyflow/react`、`echarts`、`cytoscape` 改变了 `package-lock.json` 与 `lockHash`，**v1 → v2 首次升级严禁走 A/B ZIP 热更新**，必须按以下步骤执行迁移与全量镜像重建：

1. **停旧 v1 容器**（防止写入竞争导致迁移脏读）：`docker compose down`
2. **冷备宿主机 `data/` 目录**（务必落在持久化卷，禁止写 `/tmp`）：`cp -a <生产data路径> <备份目录>/kenshio-v1-backup-$(date +%Y%m%d-%H%M%S)`
3. **使用历史版本离线完成迁移**：当前仓库已移除 v1 一次性迁移工具。需要保留 v1 数据时，在支持迁移的历史版本上按其文档先预演、再迁移，确认输出 `warnings: 0` 且实体关系无悬空边后，再切换当前版本；当前版本不能直接加载 v1 数据库。
4. **清理已淘汰的旧插件目录（如 `plugins/` 宿主机挂载内残留）**：确保移除了已于 M6 下线的 `memory-iris`、`ext-media`、`ext-meme`、`ext-asr`、`ext-proactive`、`ext-persona.ts`、`ext-learning`、`ext-web-read.ts`、`ext-memory-wiki.ts` 及对应旧页面。
5. **重建镜像并启动**：
   ```bash
   docker compose build --no-cache && docker compose up -d
   ```
   检查启动日志确认 18 个业务插件全部 `running`、`0 failed`，打开主控制台验证 `CognitiveView`（Space/WM/Flow）与 `MediaVaultView`。
6. **应急秒级回滚预案**：若发现线上异常，停机并恢复冷备目录后切回旧 v1 镜像 Tag 重启即可：
   ```bash
   docker compose down
   mv <生产data路径> <生产data路径>.v2-aborted
   cp -a <备份目录>/kenshio-v1-backup-<时间戳> <生产data路径>
   # 切回旧 v1 镜像 Tag 后执行 docker compose up -d
   ```

## 6. 健康检查

镜像自带：

```text
GET http://127.0.0.1:5340/api/auth/status
GET http://127.0.0.1:8080/health        # 仅 sandbox_net 内可达（docker compose exec / 容器内 curl）
```

compose 未覆盖 healthcheck；如需编排依赖，可用该端点或 `depends_on: condition: service_healthy`。
