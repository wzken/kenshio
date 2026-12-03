# Kenshio AI 自动化 Docker 部署手册

> 本手册专为协助部署的 AI Agent（以及运维脚本/开发者）编写。按顺序执行即可完成 **Full 完整版** 或 **Slim 轻量版** 的生产部署、升级与验收；无需猜测参数，也不得破坏安全红线。

---

## 1. 模式选择（先确认目标形态）

如果用户未明确指定，按宿主机规格与需求选择其一：

| 模式 | Compose 文件 | 环境变量模板 | 内置内容 | 内存上限 | 适用场景 |
| :--- | :--- | :--- | :--- | :---: | :--- |
| **Full 完整版**（推荐默认） | `docker-compose.full.yml` | `.env.full.example` | 内置 `bge-m3-q8` 向量模型（~570 MB）+ `matplotlib`/`pandas`/`openpyxl`/`pypdf`/`python-docx`/`EbookLib` + `fonts-noto-cjk` 中文字体 + 内置 Linux 沙箱 + 可选 `sidecar` profile | `2g` | ≥ 4 GB 内存主机；需要离线本地向量检索、中文图表渲染、PDF/DOCX/XLSX/EPUB 知识库解析 |
| **Slim 轻量版** | `docker-compose.slim.yml` | `.env.slim.example` | 仅 Node 22 + WebUI + 基础 Python 3 / `libseccomp2`；**不内置** `bge-m3` 权重，**不装**重型 Python 图表/文档库与中文字体 | `1g` | 1–2 GB 轻量 VPS、极速构建、使用外部 `embed_text` API 且无需本地画图/文档解析 |
| **Full + 独立 Sidecar** | `docker-compose.full.yml`（加 `--profile sidecar`） | `.env.full.example`（补齐 `KENSHIO_SANDBOX_URL` 与 `KENSHIO_SANDBOX_TOKEN`） | 在 Full 基础上增加无公网出口的独立沙箱容器 | `2g + 512m` | 宿主内核 < 5.13 不支持 Landlock，或需要更高强度的跨容器 UID/ACL 隔离 |

> 两种模式共用同一组持久化路径（`./data`、`./plugins`、`kenshio-core`、`kenshio-workspaces`），**后续随时可无损互切**，无需迁移数据。

---

## 2. 部署前探测（Pre-flight，必须先跑）

在项目根目录执行以下检查，并根据结果自动决策：

```bash
uname -srm
docker version --format 'Client={{.Client.Version}} Server={{.Server.Version}}'
docker compose version
free -h || true
ss -tlnp 2>/dev/null | grep -E ':(5340|6199)\b' || true
```

逐项处理：

1. **Docker 配置目录权限检查**：若当前环境的 `/root/.docker` 或 `~/.docker` 只读/无写权限，先设置工作区内临时配置目录（`.dockerignore` 已忽略 `.docker-config`，不会污染构建上下文）：
   ```bash
   export DOCKER_CONFIG="$PWD/.docker-config"
   mkdir -p "$DOCKER_CONFIG"
   ```
2. **Linux 内核与内置沙箱判定**：
   - Linux 内核 **≥ 5.13** 且 Docker Engine **≥ 23**（默认 seccomp 放行 Landlock）→ 保持 `KENSHIO_LOCAL_SANDBOX=1`（支持 Landlock ABI 1/2/3+）。
   - Linux 内核 **< 5.13** 或非 Linux 容器环境 → 在 `.env` 设 `KENSHIO_LOCAL_SANDBOX=0`，或改用 `Full + --profile sidecar`。
3. **端口占用判定**：
   - 若宿主 `5340` 或 `6199` 已被占用，只修改 `.env` 中的 `KENSHIO_HOST_PORT` / `KENSHIO_ONEBOT_PORT`。
   - **禁止修改容器内部 `KENSHIO_WEBUI_PORT`**（保留为空以监听容器内 `5340`，确保镜像内置 `HEALTHCHECK` 正常工作）。
4. **网络与中国大陆镜像加速**：
   - 若访问 `registry.npmjs.org`、`deb.debian.org`、`pypi.org` 或 `huggingface.co` 较慢/超时，在 `.env` 中取消注释镜像源：
     - Full：`APT_MIRROR`、`NPM_REGISTRY`、`PIP_INDEX_URL`、`KENSHIO_MODEL_MIRROR`
     - Slim：`APT_MIRROR`、`NPM_REGISTRY`
   - 若项目根目录已存在 `models/bge-m3-q8/onnx/model_quantized.onnx`，`full` 构建会自动复用本地文件，不会重复联网下载。
5. **非本机访问（局域网 / 公网 / 反代）**：
   - 凡需通过非 `127.0.0.1` / `localhost` 访问 WebUI，必须在 `.env` 中配置 `KENSHIO_WEBUI_TRUSTED_HOSTS`（逗号分隔的 IP 或域名，不含 `http://` 与端口），否则 WebUI 的防 DNS Rebinding 校验会返回 `403`。

---

## 3. 标准首次部署步骤

### 方案 A：Full 完整版

```bash
# 1. 准备环境变量（已有 .env 时不要覆盖，按需增补即可）
[ -f .env ] || cp .env.full.example .env

# 2. 按需写入信任 Host、密码或加速源（示例）
# sed -i 's|^# KENSHIO_WEBUI_TRUSTED_HOSTS=.*|KENSHIO_WEBUI_TRUSTED_HOSTS=192.168.1.10|' .env

# 3. 准备宿主机持久化目录并赋权给容器非 root 用户（UID/GID 1000）
mkdir -p data plugins
sudo chown -R 1000:1000 data plugins

# 4. 启用 BuildKit 构建并后台启动
DOCKER_BUILDKIT=1 docker compose -f docker-compose.full.yml up -d --build
```

如需同时启用独立 Sidecar（可选）：

```bash
# 在 .env 追加：
# KENSHIO_SANDBOX_URL=http://sandbox:8080
# KENSHIO_SANDBOX_TOKEN=$(openssl rand -hex 32)
DOCKER_BUILDKIT=1 docker compose -f docker-compose.full.yml --profile sidecar up -d --build --wait
```

### 方案 B：Slim 轻量版

```bash
# 1. 准备环境变量（已有 .env 时不要覆盖）
[ -f .env ] || cp .env.slim.example .env

# 2. 准备宿主机持久化目录并赋权给 UID/GID 1000
mkdir -p data plugins
sudo chown -R 1000:1000 data plugins

# 3. 启用 BuildKit 构建并后台启动
DOCKER_BUILDKIT=1 docker compose -f docker-compose.slim.yml up -d --build
```

> **Windows (Docker Desktop)** 跳过 `sudo chown`，在 PowerShell 执行 `New-Item -ItemType Directory -Force data, plugins | Out-Null` 后直接运行对应的 `docker compose -f ... up -d --build`。

---

## 4. 无损升级与 Full ↔ Slim 互切

**严禁删除 `data/`、`plugins/` 或执行 `docker compose down -v`**（`-v` 会销毁 `kenshio-core` 与 `kenshio-workspaces` 卷）。

```bash
# 同模式升级（替换代码或 .env 后）
DOCKER_BUILDKIT=1 docker compose -f docker-compose.full.yml up -d --build --force-recreate bot

# Full 切 Slim（或反向切换）：直接换用目标 compose 文件重建即可
DOCKER_BUILDKIT=1 docker compose -f docker-compose.slim.yml up -d --build --force-recreate bot
```

---

## 5. 部署后强制验收清单（必须逐项验证并汇报）

将 `COMPOSE_FILE` 替换为实际使用的 `docker-compose.full.yml` 或 `docker-compose.slim.yml`：

```bash
COMPOSE_FILE=docker-compose.full.yml   # 或 docker-compose.slim.yml
HOST_PORT="${KENSHIO_HOST_PORT:-5340}"

# 1. 检查容器运行与健康状态
docker compose -f "$COMPOSE_FILE" ps

# 2. 探测 WebUI API 存活（预期 HTTP 200 JSON）
curl -fsS "http://127.0.0.1:${HOST_PORT}/api/auth/status"

# 3. 若启用了内置沙箱（KENSHIO_LOCAL_SANDBOX=1），执行隔离自检（预期 {"ready": true}）
docker compose -f "$COMPOSE_FILE" exec -T bot \
  /usr/bin/python3 -I -B /opt/sandbox/runner.py --local-probe /app/data/workspaces

# 4. Full 模式额外确认本地向量模型与中文绘图配置已打入镜像
if [ "$COMPOSE_FILE" = "docker-compose.full.yml" ]; then
  docker compose -f "$COMPOSE_FILE" exec -T bot \
    sh -c 'test -f /app/models/bge-m3-q8/onnx/model_quantized.onnx && test -f /usr/share/kenshio/matplotlibrc && echo FULL_ASSETS_OK'
fi

# 5. 查看启动日志（若未设置 KENSHIO_WEBUI_PASSWORD，在此提取首次随机管理员密码）
docker compose -f "$COMPOSE_FILE" logs --tail=80 bot
```

向用户交付时，**必须明确汇报**：
1. 实际使用的模式（Full / Slim / Sidecar）与镜像构建结果；
2. WebUI 访问地址（含实际宿主端口）及首次随机密码位置（若由日志生成）；
3. `/api/auth/status` 探活结果；
4. `--local-probe` 返回值（若 `ready: false`，原样附上 `reason` 及建议处理方式）；
5. 提醒用户若使用 Slim 模式，登录后前往 **配置中心 → 模型服务** 配置外部 `embed_text` 模型（或保持允许出网按需下载 `bge-m3`）。

---

## 6. 常见故障速查

| 现象 | 原因 | 修复动作 |
| :--- | :--- | :--- |
| `permission denied` 访问 `/root/.docker` | 沙箱或受限环境禁止写默认 Docker 配置目录 | 执行 `export DOCKER_CONFIG="$PWD/.docker-config" && mkdir -p "$DOCKER_CONFIG"` 后重试 |
| 容器启动即退出：`data is not writable by uid 1000` | 宿主机 `data/` 或 `plugins/` 属主非 `1000:1000` | `sudo chown -R 1000:1000 data plugins` 后重启 |
| 浏览器访问 WebUI 返回 `403` | 通过局域网 IP / 域名访问但未配信任 Host | 在 `.env` 配置 `KENSHIO_WEBUI_TRUSTED_HOSTS=<IP或域名>`，再 `up -d --force-recreate bot` |
| `--local-probe` 返回 `ready: false` | 内核 < 5.13、内核未启用 Landlock 或 Docker < 23 拦截系统调用 | 升级宿主内核/Docker，或在 `.env` 设 `KENSHIO_LOCAL_SANDBOX=0` / 启用 `--profile sidecar` |
| `full` 构建下载 `bge-m3` 或 `pip`/`npm` 极慢 | 海外源网络受限 | 在 `.env` 启用 `APT_MIRROR`、`NPM_REGISTRY`、`PIP_INDEX_URL`、`KENSHIO_MODEL_MIRROR=https://hf-mirror.com`，或先改用 `docker-compose.slim.yml` |
| OneBot (NapCat) 无法连接 `6199` | 未放行宿主端口或反向 WS 地址填错 | 确认防火墙放行 `${KENSHIO_ONEBOT_PORT:-6199}`，NapCat 客户端填 `ws://<宿主机或网桥IP>:6199/ws` |

---

## 7. 给 AI 代理的安全红线（严禁违反）

1. **禁止降级容器安全配置**：不得添加 `privileged: true`，不得移除 `read_only: true`、`no-new-privileges:true` 或把 `bot` 的 `user: "1000:1000"` 改为 `root`。
2. **禁止破坏用户数据**：升级或重装时不得删除 `./data`、`./plugins` 或运行 `docker compose down -v`。
3. **禁止泄露或提交密钥**：不得把 `.env`、`KENSHIO_WEBUI_PASSWORD`、`KENSHIO_SANDBOX_TOKEN` 或任何模型 API Key 写入受版本控制的文件。
4. **禁止越权绕过隔离**：沙箱探测失败时只能如实汇报原因并按本文档切换 `KENSHIO_LOCAL_SANDBOX=0` 或 `--profile sidecar`，严禁关闭 seccomp/Landlock 防护或把宿主机根目录挂进容器。
