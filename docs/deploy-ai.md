# Docker 部署操作清单

适用于代用户部署 Kenshio 的运维人员、脚本和 AI 助手。这里说明执行顺序、停止条件和交付证据；镜像、网络和备份细节见[容器部署指南](container.md)。所有命令从选定的项目根目录运行，示例使用 Bash。

## 1. 明确范围，先只读检查

确认目标主机、Docker 上下文、项目目录、版本、部署方式、允许的访问范围，以及这是新装还是替换。若已有服务，先询问维护窗口和可接受的中断，不要直接重建。仅有排查授权时不执行任何写操作。

**稳定版本：[v2.7.0](https://github.com/wzken/kenshio/releases/tag/v2.7.0)。** v2.6.0 仅保留源码标签和历史说明，不能依赖旧附件。以下 `--build` 步骤针对可信源码检出。使用预构建镜像时，先验签并固定匹配变体的摘要，使用经过核对的镜像部署配置，不要混用源码重建步骤。[发行物选择](container.md#发行物怎么选)

```bash
pwd
uname -srm
docker context show
docker version --format 'Client={{.Client.Version}} Server={{.Server.Version}}'
docker compose version
docker compose ls
df -h .
```

- **主机**：确认是目标 Docker Engine，支持 Linux 容器、BuildKit 和 Compose v2 `--wait`。如 `DOCKER_CONFIG` 不可读，先核实实际用户与上下文；不要复制凭据或切换到其他守护进程来规避权限检查。
- **资源**：确认目标主机上的绑定目录、可用内存、磁盘和 `5340`、`6199` 的占用情况。若 Docker 连接的是远程主机，绑定目录和发布端口都在守护进程所在主机，不能用本机目录结果替代。
- **边界**：已有 `.env`、数据库、插件目录、命名卷或同名项目时，先核实归属。禁止把已有实例当成空目录部署。不要输出完整 `docker inspect`、`docker compose config`、环境变量、启动日志、聊天内容或密钥。

## 2. 固定实际配置

优先使用原部署的 `-p`、所有 `-f`、`--env-file` 和原目录。没有现有部署时，按需求选择：

| 需求 | 配置文件 | 注意事项 |
| --- | --- | --- |
| 默认单容器，允许调整构建选项 | `docker-compose.yml` | 默认包含向量权重，首次部署无需 `.env` |
| 轻量单容器 | `docker/compose/docker-compose.slim.yml` | 需要向量时配置外部服务，或允许首次使用时下载本地模型 |
| 固定预装权重和图表库 | `docker/compose/docker-compose.standard.yml` | 单容器，验证内置执行器 |
| 独立沙箱 | `docker/compose/docker-compose.full.yml` | 配置非空 `KENSHIO_SANDBOX_TOKEN`，等待两个服务健康 |

以下默认选单容器；执行前按实际情况修改数组，后续命令都使用同一数组。授权管理员在私有环境中提供需要的变量，避免 shell 的导出值意外覆盖 `.env`。Full 首装可由管理员私下用 `openssl rand -hex 32` 生成令牌。不要把生成值带进命令参数、工单或版本库。

```bash
dc=(docker compose -f docker-compose.yml)
# 专用方案改用下面这类写法，从仓库根目录运行，保留原有项目名与环境文件参数：
# dc=(docker compose --project-directory . -f docker/compose/docker-compose.standard.yml)
"${dc[@]}" config --quiet
"${dc[@]}" config --services
"${dc[@]}" ps -a
```

单容器应只有 `bot`，Full 应包含 `bot` 和 `sandbox`。若目标项目、服务、卷或端口与授权不一致，先停止并说明差异。

- 默认保留回环发布。宿主端口冲突用 `KENSHIO_HOST_PORT`、`KENSHIO_ONEBOT_PORT` 调整，容器内仍使用 `5340`、`6199`。
- 远程访问优先 SSH 隧道。需要反代域名时配置 `KENSHIO_WEBUI_TRUSTED_HOSTS` 和 HTTPS，明确宿主端口允许访问的来源；不要为排错把管理员控制台直接开放到公网。
- 如需改变镜像源、访问外部模型、接入真实聊天账号或发送测试消息，先取得对应授权。构建所用源码与镜像构建器均须可信。

## 3. 首装或替换，二选一

### 全新安装

只在核实过的全新 Linux 目录执行。`bot` 以 `1000:1000` 运行；已有正确写权限时跳过 `chown`。在用户命名空间环境中先确认映射，不要使用 `chmod 777`。

```bash
mkdir -p data plugins
sudo chown 1000:1000 data plugins
"${dc[@]}" up -d --build --wait
```

### 替换已有部署或切换方案

本分支需[账本格式 10](changes/memory-p7.md#部署与回退)。**原账本是格式 9 或无法核实时，停止替换，不继续执行下方重建命令。** 不改写版本号、不清库、不混挂旧卷；如需试用，另行授权后使用独立项目名、空目录、新卷和不冲突的端口。完全相同的应用版本号不代表账本格式相符。

先使用**原配置**获取实际镜像和挂载。以下只输出相关字段；挂载源属于本地信息，不必公开。

```bash
bot_id=$("${dc[@]}" ps -aq bot)
docker inspect "${bot_id:?找不到原 bot 容器}" \
  --format '{{.Image}}{{range .Mounts}}{{println}}{{.Destination}} {{.Type}} {{.Source}}{{end}}'
```

1. 若找不到唯一的原容器、无法核实备份或仍有进行中的会话和任务，暂停切换。确认计划包括原镜像、配置、凭据、`data`、`plugins`、工作区卷和守护状态卷。按[备份与更换部署](container.md#备份与更换部署)保留完整回退副本。不要只复制正在写入的 SQLite 主文件。
2. 用独立目录、独立卷和隔离网络验证副本，不连接真实平台。已有状态若不符合当前契约，保留原件并停止；不自动迁移或清库。维护备份只接受[完全同版](changes/strict-ops.md)。
3. 镜像自带只读 `/app/bundled-plugins`，不应被挂载覆盖。`./plugins:/app/plugins` 用于用户插件及临时加载副本，必须可写。默认源码检出可能同时挂入同名文件，运行时会报告并跳过，不会自动清理或迁移。核对自有扩展、隐藏文件和本地修改；若业务依赖被忽略的改版，暂停切换并报告。不要清空挂载、复制旧文件覆盖官方目录，或删除下一次构建所需的源码。
4. 在已授权的窗口内停止旧实例写入，完成最终备份。换档时更新 `dc` 数组，保留原项目名和实际持久卷，重做配置校验。若从 Full 改为单容器，核实旧 `sandbox` 已停止，检查插件驱动及旧 URL、令牌是否仍影响选择。不要自动清理孤立服务或删除卷。

```bash
"${dc[@]}" config --quiet
"${dc[@]}" up -d --build --force-recreate --wait
```

验收失败时不要启动第二个写入者。停止新实例，按预先确认的回退方案恢复原版本和配套数据，重新验收。禁止 `down -v`、清理全局 Docker 资源、放宽沙箱限制、以特权身份启动 `bot`，或把宿主根目录及 Docker Socket 挂到容器内。

## 4. 分层验收

先验证容器和 HTTP。以下示例在部署主机执行，地址按实际发布值替换。

```bash
"${dc[@]}" ps
"${dc[@]}" port bot 5340
curl -fsS --max-time 5 http://127.0.0.1:5340/api/auth/status
```

- **控制台**：预期 `bot` 健康、接口返回 HTTP 200 和 JSON。让管理员本机私下执行同一 Compose 配置的 `logs bot` 查看首次随机密码；有保存密码或环境密码时不会重新生成。由管理员登录检查版本、是否处于安全模式、实际扩展启停与失败列表。不要索要会话令牌或恢复码。
- **版本核对**：在「系统设置 → 备份与诊断 → 版本与更新」比对运行版本与可识别的提交号；另核对主机上的实际镜像 ID。默认向 GitHub 检查稳定版并提醒；需要限制出站时，事先核对网络策略，并由管理员选择「手动检查」。源码与 Docker 只查不换，不提交自动安装请求。提醒、容器重启或页面重新连通都不是更新成功的证据。[版本与更新](subsystems/updates.md)
- **预置模型**：只有预装权重的配置才做下方存在性检查。它不验证实际推理质量或外部聊天连接。

```bash
"${dc[@]}" exec -T bot node scripts/fetch-bge-m3.mjs --dest /app/models/bge-m3-q8 --check
```

- **内置沙箱**：选择并启用内置执行器时，运行以下探测，检查 JSON 中的 `ready` 确实为 `true`，不能只看退出码。未通过时记录原因，核实 Linux Landlock 与 seccomp 支持；不要关闭防护。

```bash
"${dc[@]}" exec -T bot /usr/bin/python3 -I -B \
  /opt/sandbox/runner.py --local-probe /app/data/workspaces
```

- **独立沙箱**：使用 Full 或叠加 Sidecar 时，检查服务健康及实际选中的驱动。健康探测在容器内运行，不发布 `8080`。

```bash
"${dc[@]}" exec -T sandbox python3 -c \
  "import urllib.request; print(urllib.request.urlopen('http://127.0.0.1:8080/health', timeout=3).read().decode())"
```

- **业务**：经授权后才使用测试会话验证模型回复、工作区交付和连接状态。若未获授权或尚未配置模型，明确写「未验证」，不要把健康检查当成端到端成功。

## 5. 交付记录

交付时只给出版本、项目名、方案、地址、凭据获取方式（不含值）、执行过的检查及结果、未验证能力和回退位置说明。出现异常时附脱敏后的错误与下一步建议，见[常见问题](FAQ.md)。
