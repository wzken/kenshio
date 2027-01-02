# 用 Docker 部署 Kenshio

如果只想在浏览器里开始聊天，使用默认配置即可。它会构建控制台、本地向量模型和常用 Python 库，启动一个 `bot` 容器。**向量模型用于检索，不会生成聊天回复**；还需自行接入聊天模型。

[v2.7.0 正式版](https://github.com/wzken/kenshio/releases/tag/v2.7.0)提供完整包和签名清单。已有实例请先看[备份与更换部署](#备份与更换部署)。格式 9 账本不能就地升级到格式 10，启动和更新预检都会阻断，不自动迁移。不要将旧部署的卷挂到新容器上，也不要在旧目录直接重建；请按[隔离试用说明](changes/memory-p7.md#部署与回退)使用独立目录、项目名、端口和数据。自动化执行请用[部署操作清单](deploy-ai.md)。

## 首次启动

准备支持 Linux 容器的 Docker Engine、BuildKit 和支持 `up --wait` 的 Docker Compose v2。以下命令适用于 Linux 上的全新专用检出，默认不需要创建 `.env`。如果已有源码，直接在仓库根目录从 `mkdir` 开始。

```bash
git clone https://github.com/wzken/kenshio.git
cd kenshio
mkdir -p data plugins
sudo chown 1000:1000 data plugins
docker compose up -d --build --wait
docker compose ps
docker compose logs bot
```

`bot` 以 `1000:1000` 运行。目录已对该身份可写时，跳过 `chown`。即使不装第三方插件，`/app/plugins` 也要可写，用于创建临时加载副本。不要递归修改已有数据的所有权；使用 rootless Docker 或用户命名空间时，按实际 UID 映射授权。Windows Docker Desktop 选 Linux 容器，在仓库根目录执行 `New-Item -ItemType Directory -Force data, plugins | Out-Null`，再执行以上 `docker compose` 命令。

**为什么全新检出也可能提示插件冲突？** 镜像从构建源码的固定清单打包官方模块，运行时读取 `/app/bundled-plugins`。默认 Compose 又将检出的 `./plugins` 挂到 `/app/plugins`，因此可能看到同名源码提示。管理器只装配官方入口，保留挂载文件。不要为了消除提示删除源码，后续本地构建仍需这些文件。见[官方模块与用户插件](changes/bundled-plugins.md)。

1. 在部署主机访问 **[http://127.0.0.1:5340/](http://127.0.0.1:5340/)**。仅在本机私下查看日志中的 `Initial admin password generated`，不要上传整段日志。
2. 登录后到「系统设置 → 常规与网络 → 控制台安全与登录保护」修改密码。另在「安全与 2FA」启用两步验证，离线保存恢复码。若设置了非空 `KENSHIO_WEBUI_PASSWORD`，每次启动优先使用它；留空时先用已保存的密码哈希，两者都没有才生成随机密码。如果用过该变量，改密后同步或移除它并重建容器。详见[登录与管理](guide/webui.md)。
3. 在「模型提供商」添加端点、保存并探测、加入模型并设为主聊天模型。打开「聊天」发送一条不含隐私的测试消息。外部模型可能收费，详见[模型接入](guide/providers.md)。

## 选择部署方式

**镜像构建目标 `full` 不等于 Full 双容器方案。** 下表列的是未覆盖变量时的配置。内存上限是容器限制，不是宿主机最低配置，也不包含构建阶段开销。

| 方案 | 运行服务与上限 | 初始内容 | 配置与可选模板 |
| --- | --- | --- | --- |
| 默认 | `bot` 2g | `full` 镜像，预置向量权重、Python 图表和文档库、中文字体。可调构建参数 | [Compose](../docker-compose.yml) · [环境模板](../.env.example) |
| Slim | `bot` 1g | `slim` 镜像，保留基础 Python / Bash，不预装向量权重和大型 Python 库 | [Compose](../docker/compose/docker-compose.slim.yml) · [环境模板](../docker/env/.env.slim.example) |
| Standard | `bot` 2g | 固定 `full` 目标与扩展 Python 库，使用内置沙箱 | [Compose](../docker/compose/docker-compose.standard.yml) · [环境模板](../docker/env/.env.standard.example) |
| Full | `bot` 2g + `sandbox` 512m | Standard 的镜像，另启动无公网出口的独立沙箱，需要共享令牌 | [Compose](../docker/compose/docker-compose.full.yml) · [环境模板](../docker/env/.env.full.example) |

在仓库根目录**只选一个**命令替代默认的 `up`。专用方案需使用 `--project-directory .`，使构建上下文、`.env`、绑定目录和默认项目名仍以仓库根目录为准。后续 `ps`、`logs`、`stop` 等沿用相同参数。若原部署指定了 `-p`、`--env-file`，保留原值。

```bash
docker compose --project-directory . -f docker/compose/docker-compose.slim.yml up -d --build --wait
docker compose --project-directory . -f docker/compose/docker-compose.standard.yml up -d --build --wait
docker compose --project-directory . -f docker/compose/docker-compose.full.yml up -d --build --wait
```

用 Full 前，在私有终端用 `openssl rand -hex 32` 生成独立令牌，按[模板](../docker/env/.env.full.example)将 `KENSHIO_SANDBOX_TOKEN` 保存到仓库根目录权限为 `0600` 的 `.env` 或由密钥管理器注入。不要覆盖原有 `.env`，也不要提交任何真实密钥。若要保留默认 Compose 的构建参数并单独加沙箱，可在配置令牌后使用 `docker compose -f docker-compose.yml -f docker/compose/docker-compose.sidecar.yml up -d --build --wait`。默认文件必须排在第一位。

**从原布局切换**：v2.6.0 只保留[源码标签](https://github.com/wzken/kenshio/tree/v2.6.0)和[历史说明](../CHANGELOG.md)，不要依赖旧附件恢复。先按原部署记录核对 `config --services`、项目名和各卷来源；新检出的可选 Compose 路径已调整，但这不代表数据兼容。不要把已有数据或插件移进 `docker/`。

### 向量权重与构建网络

- 默认、Standard、Full 在构建时把 `Xenova/bge-m3` 的 q8 权重（约 570 MB）和分词器装入 `/app/models/bge-m3-q8`。如要预下载，在有 Node.js 的主机执行下方命令。构建若发现 `onnx/model_quantized.onnx`，会使用本地目录并检查必要文件，不会补齐残缺的快照。
- Slim 可在「模型提供商 → 向量引擎」配置外部向量服务。使用内置模型且没有预置目录时，首次调用需要联网并写入 `data/models/`；可通过 Slim 的 `KENSHIO_BGE_M3_DIR` 指定容器可读取的已挂载快照目录。切换向量模型时先核对维度与索引重建需求。
- 依赖下载慢时，按需设置可信的 `APT_MIRROR`、`NPM_REGISTRY`、`PIP_INDEX_URL`；`KENSHIO_MODEL_MIRROR` 用于构建 `full` 镜像或预下载，不是运行时模型服务地址。仅预置权重不代表整个 Docker 构建可以离线完成。

```bash
node scripts/fetch-bge-m3.mjs --dest models/bge-m3-q8
node scripts/fetch-bge-m3.mjs --dest models/bge-m3-q8 --check
```

### 沙箱与插件不是一回事

内置执行器用 Landlock、seccomp 和资源限制约束 Python / Bash。需要 Linux x86-64 或 arm64，内核支持 Landlock（上游 5.13 起）且容器策略允许相关系统调用。探测失败时不要放宽隔离；不需要执行代码可设 `KENSHIO_LOCAL_SANDBOX=0` 关闭内置执行器。探测方法见[操作清单](deploy-ai.md)。

Full 的 `sandbox` 服务只接入内部网络，挂载会话工作区，不挂载模型配置和主库。协调进程以受限的 UID 0 启动，任务按工作区降权执行。自动模式下配置了沙箱 URL 和令牌才优先使用独立服务；切换到单容器后，检查旧环境变量和插件驱动选择。**TypeScript 扩展在宿主进程内运行**，无论选哪档，都只能安装信任的代码。

## 端口与远程访问

| 入口 | 默认宿主地址 | 调整宿主端口 | 限制宿主监听地址 |
| --- | --- | --- | --- |
| 控制台 | `127.0.0.1:5340` | `KENSHIO_HOST_PORT` | `KENSHIO_WEBUI_BIND_IP` |
| OneBot 反向 WebSocket | `127.0.0.1:6199` | `KENSHIO_ONEBOT_PORT` | `KENSHIO_ONEBOT_BIND_IP` |

宿主端口冲突只改上表变量。容器内控制台保持 `0.0.0.0:5340`，不要把 `KENSHIO_WEBUI_PORT` 改成宿主端口。修改变量后重新运行对应的 `up -d --force-recreate --wait`，单纯 `restart` 不会重新注入环境变量。

- **只供本人远程使用**：保留回环绑定，在客户端运行 `ssh -N -L 5340:127.0.0.1:5340 user@server`，再打开本地地址。
- **局域网**：将 `KENSHIO_WEBUI_BIND_IP` 设为宿主指定网卡 IP，显式设置 `KENSHIO_WEBUI_TRUSTED_HOSTS`，如 `192.168.1.10,bot.example.com`；仅放行需要的来源。可信 Host 校验的是浏览器访问的主机名，不是客户端 IP 白名单。
- **公网域名**：控制台本身是明文 HTTP。用 HTTPS 反向代理、保留原始 Host、启用 2FA，不直接公开 `5340`。只有可信代理能访问后端且会设置正确的转发头时，才打开「信任反向代理来源 IP 头」。
- **QQ**：端口映射不等于开启机器人。使用反向连接时，在「机器人」里将容器内监听地址设为 `0.0.0.0`、端口设为 `6199`，核对路径 `/onebot/v11/ws` 及双方令牌。不要公开无保护的反向 WS。见 [QQ 接入](guide/platform-qq.md)。

## 备份与更换部署

**先盘点四个挂载点。** 挂载路径相同不代表对应的数据相同：改变工作目录、项目名或 Docker 上下文都可能连到不同的目录或卷。

| 持久位置 | 容器路径 | 应保留的内容 |
| --- | --- | --- |
| 宿主 `./data` | `/app/data` | SQLite、配置、插件数据、媒体原件等 |
| 宿主 `./plugins` | `/app/plugins` | 用户插件、本地修改和可能存在的同名旧源码；不是运行时官方模块来源 |
| 命名卷 `kenshio-workspaces` | `/app/data/workspaces` | 工作区文件，独立于宿主 `./data`；Full 也将它挂载到 `/workspaces` |
| 命名卷 `kenshio-core` | `/app/core` | 启动守护状态，不存放核心源码 |

1. **记录并备份。** 记录实际项目名、镜像 ID、挂载和启动参数，保护好 `.env` 与密钥。运行中用「系统设置 → 备份与诊断」创建一致性数据库快照，不要直接复制正在写入的单个数据库文件。热备不含媒体原件、工作区卷、插件源码和全部凭据。完整回退需安排停机，将挂载内容和原部署另外备份到构建目录之外，保留权限与 ACL。
2. **验证副本。** 宿主、控制台与随仓扩展使用同一发布版本。用隔离副本验证，阻止副本接入真实平台、发送消息或运行生产任务。空库可初始化，已有数据只接受[当前格式](changes/strict-2.4.md)，不提供旧版迁移。拒绝时停止切换，保留原件。维护备份包要求**完整版本号相同**，包括补丁号；还需匹配构建提交、来源与契约。未记录提交的本地镜像可创建全量备份、下载并只读校验，不可仅凭同版在线覆盖或用作增量基准。脱敏包只允许恢复记忆库，增量包还需要原基准。见[恢复约定](changes/p25-backups.md)。
3. **核对插件。** [入口脚本](../docker/entrypoint.sh)检查发行信息、官方目录和挂载写权限，不向用户目录填充官方源码。镜像更换时，控制台、宿主和官方模块一起更换；用户插件需另行核对兼容性。发现同名或重叠套件时保留旧文件，确认是否含本地修改，不要把用户目录整份覆盖到新构建源码上。
4. **切换并验收。** 确认旧实例不再写入后，使用原项目名和确认过的挂载执行 `docker compose up -d --build --force-recreate --wait`（专用方案加上对应 `-f`）。检查 `docker compose ps`、`curl -fsS http://127.0.0.1:5340/api/auth/status`、登录、插件状态和工作区。健康接口成功不代表模型、扩展或平台已经连通。失败时停下新实例，恢复原镜像与配套数据副本。不要并行挂载同一份可写数据，也不要使用 `down -v`。

## 发行物怎么选

登录主控制台，在「系统设置 → 备份与诊断 → 版本与更新」查看运行版本、渠道和上次检查时间。侧栏底部版本号、右上角「有新版本」也能打开详情。默认定期向 GitHub 检查稳定版并提醒，不自动安装。**Docker 和源码部署只能查版本，不能从应用内切换。** 受管 Linux 完整发行包的自动更新能力不适用于容器；不要给容器挂载 Docker Socket。见[版本与更新](subsystems/updates.md)。

- **本地构建**：从核对过的完整源码构建 Compose 所选目标。默认方案构建 `full`；它与 GitHub 发布流程可选上传哪些镜像无关。重启现有容器不会更换镜像。
- **官方预构建镜像**：仅在目标发布提供对应变体时使用。先验签 `kenshio-update.json`，按其中 `images.slim` 或 `images.full` 给出的 `ghcr.io/wzken/kenshio@sha256:…` 固定镜像，再在主机替换。没有匹配摘要时不要猜标签或改用 `latest`。使用预构建镜像时不要再用 `--build` 覆盖它。
- **完整发行 ZIP**：供非容器部署使用。GitHub 自动生成的源码包、旧核心 ZIP 和插件包都不能代替签名清单对应的完整发行包。参阅[发行流程](changes/update-release.md)。
