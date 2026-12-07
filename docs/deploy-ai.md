# Kenshio AI 自动化 Docker 部署手册

> 本手册专为协助部署的 AI Agent（以及运维脚本/开发者）编写。按顺序执行即可完成 **Full 完整版（双容器）**、**Standard 中位版（单容器全功能）** 或 **Slim 轻量版（单容器精简）** 的生产部署、升级与验收；无需猜测参数，也不得破坏安全红线。

---

## 1. 三档配置选择矩阵（先确认目标形态）

如果用户未明确指定，按宿主机规格与隔离需求选择其一：

| 档位 | Compose 文件 | 环境变量模板 | 容器形态 | 内置内容 | 内存上限 | 适用场景 |
| :--- | :--- | :--- | :--- | :--- | :---: | :--- |
| **Full 完整版** | `docker-compose.full.yml` | `.env.full.example` | `bot` + `sandbox` **双容器**（默认同时启动独立 Docker 沙盒） | 内置 `bge-m3-q8`（~570 MB）+ Python 图表/文档库与中文字体 + 独立无公网 Sidecar 沙盒容器（独立 UID/ACL 降权 + seccomp） | `2g + 512m` | 生产推荐最高隔离；宿主内核 < 5.13 不支持 Landlock，或需要跨容器独立沙盒隔离 |
| **Standard 中位版** | `docker-compose.standard.yml` | `.env.standard.example` | 仅 `bot` **单容器**（无独立 Docker 沙盒容器） | 内置 `bge-m3-q8`（~570 MB）+ Python 图表/文档库与中文字体 + 内置 Linux Landlock/seccomp 单容器沙盒 | `2g` | ≥ 4 GB 内存 Linux（内核 ≥ 5.13）；想要全套本地模型、画图/文档解析和内置沙箱，但只跑单容器、不想维护双容器 |
| **Slim 轻量版** | `docker-compose.slim.yml` | `.env.slim.example` | 仅 `bot` **单容器** | 仅 Node 22 + WebUI + 基础 Python 3 / `libseccomp2`；**不内置** `bge-m3` 权重，**不装**重型 Python 图表/文档库与中文字体 | `1g` | 1–2 GB 轻量 VPS、极速构建、使用外部 `embed_text` API 且无需本地画图/文档解析 |

> 三档配置共用同一组持久化路径（`./data`、`./plugins`、`kenshio-core`、`kenshio-workspaces`），**后续随时可无损互切**，无需迁移数据。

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
2. **Linux 内核与沙箱模式判定**：
   - Linux 内核 **≥ 5.13** 且 Docker Engine **≥ 23**（默认 seccomp 放行 Landlock）→ `Standard` 与 `Slim` 可直接使用内置单容器沙箱（`KENSHIO_LOCAL_SANDBOX=1`，支持 Landlock ABI 1/2/3+）。
   - Linux 内核 **< 5.13** 或非 Linux 容器环境 → 需要代码执行沙盒时选 **Full 完整版**（独立 Sidecar）；不需要沙盒时在 `Standard`/`Slim` 的 `.env` 设 `KENSHIO_LOCAL_SANDBOX=0`。
3. **端口占用判定**：
   - 若宿主 `5340` 或 `6199` 已被占用，只修改 `.env` 中的 `KENSHIO_HOST_PORT` / `KENSHIO_ONEBOT_PORT`。
   - **禁止修改容器内部 `KENSHIO_WEBUI_PORT`**（保留为空以监听容器内 `5340`，确保镜像内置 `HEALTHCHECK` 正常工作）。
4. **网络与中国大陆镜像加速**：
   - 若访问 `registry.npmjs.org`、`deb.debian.org`、`pypi.org` 或 `huggingface.co` 较慢/超时，在 `.env` 中取消注释镜像源：
     - Full / Standard：`APT_MIRROR`、`NPM_REGISTRY`、`PIP_INDEX_URL`、`KENSHIO_MODEL_MIRROR`
     - Slim：`APT_MIRROR`、`NPM_REGISTRY`
   - 若项目根目录已存在 `models/bge-m3-q8/onnx/model_quantized.onnx`，`Full` / `Standard` 构建会自动复用本地文件，不会重复联网下载。
5. **非本机访问（局域网 / 公网 / 反代）**：
   - WebUI 的宿主端口默认发布在 `127.0.0.1`。局域网直连时，在 `.env` 中把 `KENSHIO_WEBUI_BIND_IP` 设为宿主机的局域网地址（例如 `192.168.1.10`），并将浏览器使用的 IP 或域名加入 `KENSHIO_WEBUI_TRUSTED_HOSTS`。多个 Host 用逗号分隔，填写不带协议和端口的名称或地址。
   - 保留容器内 `KENSHIO_WEBUI_HOST` 的默认值 `0.0.0.0`。通过宿主回环端口连接的同机反向代理可以保留 `127.0.0.1` 发布地址，并把浏览器使用的域名加入可信 Host。
   - 用当前部署的 Compose 参数重建 `bot`，按需允许局域网来源通过宿主防火墙。然后从局域网客户端访问 `http://<宿主局域网地址>:<宿主端口>/api/auth/status`。

---

## 3. 标准首次部署步骤

### 方案 A：Full 完整版（`bot` + 独立 Docker `sandbox` 双容器）

```bash
# 1. 准备环境变量（已有 .env 时不要覆盖，按需补齐缺失项）
[ -f .env ] || cp .env.full.example .env

# 2. 若 .env 中 KENSHIO_SANDBOX_TOKEN 为空，自动生成 64 位随机十六进制令牌（Full 双容器必填）
if ! grep -Eq '^KENSHIO_SANDBOX_TOKEN=[^[:space:]]+$' .env; then
  TOKEN="$(openssl rand -hex 32)"
  grep -q '^KENSHIO_SANDBOX_TOKEN=' .env \
    && sed -i "s|^KENSHIO_SANDBOX_TOKEN=.*|KENSHIO_SANDBOX_TOKEN=${TOKEN}|" .env \
    || echo "KENSHIO_SANDBOX_TOKEN=${TOKEN}" >> .env
fi

# 3. 准备宿主机持久化目录并赋权给容器非 root 用户（UID/GID 1000）
mkdir -p data plugins
sudo chown -R 1000:1000 data plugins

# 4. 启用 BuildKit 构建并同时启动 sandbox 与 bot（bot 会等待 sandbox 健康后就绪）
DOCKER_BUILDKIT=1 docker compose -f docker-compose.full.yml up -d --build --wait
```

### 方案 B：Standard 中位版（单容器全功能，无独立 Docker 沙盒）

```bash
# 1. 准备环境变量（已有 .env 时不要覆盖）
[ -f .env ] || cp .env.standard.example .env

# 2. 准备宿主机持久化目录并赋权给 UID/GID 1000
mkdir -p data plugins
sudo chown -R 1000:1000 data plugins

# 3. 启用 BuildKit 构建并后台启动单个 bot 容器
DOCKER_BUILDKIT=1 docker compose -f docker-compose.standard.yml up -d --build
```

### 方案 C：Slim 轻量版（单容器精简）

```bash
# 1. 准备环境变量（已有 .env 时不要覆盖）
[ -f .env ] || cp .env.slim.example .env

# 2. 准备宿主机持久化目录并赋权给 UID/GID 1000
mkdir -p data plugins
sudo chown -R 1000:1000 data plugins

# 3. 启用 BuildKit 构建并后台启动单个 bot 容器
DOCKER_BUILDKIT=1 docker compose -f docker-compose.slim.yml up -d --build
```

> **Windows (Docker Desktop)** 跳过 `sudo chown`，在 PowerShell 执行 `New-Item -ItemType Directory -Force data, plugins | Out-Null` 后直接运行对应的 `docker compose -f ... up -d --build`。

---

## 4. 无损升级与三档互切

**严禁删除 `data/`、`plugins/` 或执行 `docker compose down -v`**（`-v` 会销毁 `kenshio-core` 与 `kenshio-workspaces` 卷）。

### 同步随版本发布的插件

Compose 将宿主插件目录挂载到 `/app/plugins`。新镜像的插件位于 `/app/plugins-seed`，入口脚本仅在挂载目录为空时复制这些文件。先检查实际挂载。下例使用 Standard。实际操作时使用原部署的全部 `-f`、`--env-file` 和项目名参数。

```bash
COMPOSE_FILE=docker-compose.standard.yml
BOT_ID=$(docker compose -f "$COMPOSE_FILE" ps -aq bot)
docker inspect "$BOT_ID" --format '{{range .Mounts}}{{if eq .Destination "/app/plugins"}}{{.Type}} {{.Source}}{{end}}{{end}}'
```

1. 停止 `bot` 后，将实际的宿主插件目录完整备份到构建目录之外的新位置，包括隐藏文件和未跟踪文件。对本机绑定目录可用 `cp -a "$PLUGIN_DIR" "$PLUGIN_BACKUP"`，将 `PLUGIN_DIR` 指向检查结果中的宿主目录，将 `PLUGIN_BACKUP` 指向尚不存在的备份路径。默认挂载在源码仓库的 `./plugins`。如果此目录属于部署用 Git 检出，先用 `git status --short --untracked-files=all -- plugins` 检查并保存本地改动，再合并目标版本。保留自定义文件，按目标版本的发布说明处理冲突或已下线的插件。
   如果检查结果是 Docker 卷，或绑定目录位于远程 Docker 主机，可以通过当前部署的 Compose 服务导出备份。将示例路径替换为实际备份位置，并在 Bash 中运行。

   ```bash
   docker compose -f "$COMPOSE_FILE" run --rm --no-deps -T --entrypoint tar bot \
     -C /app/plugins -cf - . > /path/to/plugin-backup.tar
   ```
2. 如果 `/app/plugins` 挂载的是独立目录，从目标版本镜像将 `/app/plugins-seed` 提取到单独的暂存位置。下面的命令用来准备比对用的归档，请在 Bash 执行。构建镜像时使用目标版本源码。

   ```bash
   docker compose -f "$COMPOSE_FILE" build bot &&
     STAGING_DIR=$(mktemp -d) &&
     docker compose -f "$COMPOSE_FILE" run --rm --no-deps -T --entrypoint tar bot \
       -C /app/plugins-seed -cf - . > "$STAGING_DIR/plugins-seed.tar" &&
     mkdir "$STAGING_DIR/plugins-seed" &&
     tar -xf "$STAGING_DIR/plugins-seed.tar" -C "$STAGING_DIR/plugins-seed"
   ```

   对照上一个版本的发行文件检查改动。将新版文件复制到缺失的路径，更新确认没有本地改动的同名发行文件，对本地已修改或与自定义插件同名的文件逐一合并。找不到上个版本的文件时，保留现有同名文件，逐个比对后再合并。按实际挂载位置检查容器 UID 1000 的读写权限。
3. 完成同步后，执行下方对应档位的重建命令，并在 Studio 的插件管理检查目标插件是否正常加载。

```bash
# 同档位代码升级（示例：Standard）
DOCKER_BUILDKIT=1 docker compose -f docker-compose.standard.yml up -d --build --force-recreate bot

# Full（双容器）切到 Standard / Slim（单容器）：加 --remove-orphans 清理旧 sandbox 容器，不伤数据卷
DOCKER_BUILDKIT=1 docker compose -f docker-compose.standard.yml up -d --build --force-recreate --remove-orphans bot

# Standard / Slim 切到 Full（双容器）：确保 .env 已填 KENSHIO_SANDBOX_TOKEN 后启动双容器
DOCKER_BUILDKIT=1 docker compose -f docker-compose.full.yml up -d --build --force-recreate --wait
```

---

## 5. 部署后强制验收清单（必须逐项验证并汇报）

将 `COMPOSE_FILE` 替换为实际使用的 `docker-compose.full.yml`、`docker-compose.standard.yml` 或 `docker-compose.slim.yml`：

```bash
COMPOSE_FILE=docker-compose.standard.yml   # 或 docker-compose.full.yml / docker-compose.slim.yml
HOST_PORT=5340                          # 使用 Compose 实际发布的宿主端口
WEBUI_ADDRESS=127.0.0.1                 # 发布到指定局域网地址时改用该地址

# 1. 检查容器运行与健康状态
docker compose -f "$COMPOSE_FILE" ps

# 2. 探测 WebUI API 存活（预期 HTTP 200 JSON）
curl -fsS "http://${WEBUI_ADDRESS}:${HOST_PORT}/api/auth/status"

# 3. 沙箱验收
if [ "$COMPOSE_FILE" = "docker-compose.full.yml" ]; then
  # Full 双容器：检查独立 Sidecar 健康接口与容器内探测
  docker compose -f "$COMPOSE_FILE" exec -T sandbox \
    python3 -c "import urllib.request; print(urllib.request.urlopen('http://127.0.0.1:8080/health', timeout=3).read().decode())"
else
  # Standard / Slim 单容器：若 KENSHIO_LOCAL_SANDBOX=1，执行内置沙箱自检（预期 {"ready": true}）
  docker compose -f "$COMPOSE_FILE" exec -T bot \
    /usr/bin/python3 -I -B /opt/sandbox/runner.py --local-probe /app/data/workspaces
fi

# 4. Full / Standard 模式额外确认本地向量模型与中文绘图配置已打入镜像
if [ "$COMPOSE_FILE" != "docker-compose.slim.yml" ]; then
  docker compose -f "$COMPOSE_FILE" exec -T bot \
    sh -c 'test -f /app/models/bge-m3-q8/onnx/model_quantized.onnx && test -f /usr/share/kenshio/matplotlibrc && echo FULL_ASSETS_OK'
fi

# 5. 查看启动日志（输出可能包含首次生成的管理员密码，请勿把原始日志发到聊天或工单）
docker compose -f "$COMPOSE_FILE" logs --tail=80 bot
```

WebUI 每次启动优先使用非空的 `KENSHIO_WEBUI_PASSWORD`。如需使用 Studio 保存的密码，请清空该变量并重建 `bot`。变量为空且 `data/system.json` 已保存密码哈希时，继续使用已有密码。两者都没有时，首次启动会将随机密码打印到启动日志，并将哈希写入 `data/system.json`。首次登录后在 **系统设置 → 安全** 修改随机密码。交付报告只写查找位置，密码由操作者在宿主本地查看。

向用户交付时，**必须明确汇报**：
1. 实际使用的档位（Full 双容器 / Standard 单容器全功能 / Slim 单容器轻量）与镜像构建结果；
2. WebUI 访问地址（含实际宿主端口）及首次随机密码位置（若由日志生成）；
3. `/api/auth/status` 探活结果；
4. 沙箱验收结果（Full 报 Sidecar `/health`，Standard/Slim 报 `--local-probe` 返回值；若失败原样附上原因及建议）；
5. 提醒用户若使用 Slim 模式，登录后前往 **配置中心 → 模型服务** 配置外部 `embed_text` 模型（或保持允许出网按需下载 `bge-m3`）。

---

## 6. 常见故障速查

| 现象 | 原因 | 修复动作 |
| :--- | :--- | :--- |
| `permission denied` 访问 `/root/.docker` | 沙箱或受限环境禁止写默认 Docker 配置目录 | 执行 `export DOCKER_CONFIG="$PWD/.docker-config" && mkdir -p "$DOCKER_CONFIG"` 后重试 |
| Full 启动报 `KENSHIO_SANDBOX_TOKEN` 缺失 | `.env` 未设置非空令牌 | 生成 `openssl rand -hex 32` 写入 `.env` 后重试，或改用 `docker-compose.standard.yml` |
| 容器启动即退出：`data is not writable by uid 1000` | 宿主机 `data/` 或 `plugins/` 属主非 `1000:1000` | `sudo chown -R 1000:1000 data plugins` 后重启 |
| 局域网客户端无法连接 WebUI | Compose 发布到了回环地址，或宿主防火墙未放行 | 检查 `docker compose ps` 显示的宿主地址与端口。按第 2 节设置 `KENSHIO_WEBUI_BIND_IP`、可信 Host 和防火墙，再 `up -d --force-recreate bot` |
| 浏览器访问 WebUI 返回 `403` | 浏览器使用的 IP 或域名不在可信 Host 中 | 在 `.env` 配置 `KENSHIO_WEBUI_TRUSTED_HOSTS=<IP或域名>`，再 `up -d --force-recreate bot` |
| `--local-probe` 返回 `ready: false` | 内核 < 5.13、内核未启用 Landlock 或 Docker < 23 拦截系统调用 | 升级宿主内核/Docker，或切换 **Full 双容器版**（`docker-compose.full.yml`），或在 `.env` 设 `KENSHIO_LOCAL_SANDBOX=0` |
| `full`/`standard` 构建下载 `bge-m3` 或 `pip`/`npm` 极慢 | 海外源网络受限 | 在 `.env` 启用 `APT_MIRROR`、`NPM_REGISTRY`、`PIP_INDEX_URL`、`KENSHIO_MODEL_MIRROR=https://hf-mirror.com`，或先改用 `docker-compose.slim.yml` |
| OneBot (NapCat) 无法连接 `6199` | 宿主绑定地址、防火墙或反向 WS 路径不匹配 | 跨机器连接时指定 `KENSHIO_ONEBOT_BIND_IP`，配置 OneBot 访问令牌，放行所需来源。默认反向 WS 路径为 `/onebot/v11/ws` |

---

## 7. 给 AI 代理的安全红线（严禁违反）

1. **禁止降级容器安全配置**：不得添加 `privileged: true`，不得移除 `read_only: true`、`no-new-privileges:true` 或把 `bot` 的 `user: "1000:1000"` 改为 `root`。
2. **禁止破坏用户数据**：升级或切档时不得删除 `./data`、`./plugins` 或运行 `docker compose down -v`。
3. **禁止泄露或提交密钥**：不得把 `.env`、`KENSHIO_WEBUI_PASSWORD`、`KENSHIO_SANDBOX_TOKEN` 或任何模型 API Key 写入受版本控制的文件。
4. **禁止越权绕过隔离**：沙箱探测失败时只能如实汇报原因并按本文档切换 **Full 双容器版** 或设 `KENSHIO_LOCAL_SANDBOX=0`，严禁关闭 seccomp/Landlock 防护或把宿主机根目录挂进容器。
