# 生产容器、v1→v2 迁移升级与本体 Release 指南

## 1. 镜像形态

| target | 内容 | 体积（约） | bge-m3 行为 |
| :--- | :--- | :--- | :--- |
| `slim`（默认） | Node 22 + 生产依赖 + WebUI（含 `CognitiveView`/`MediaVaultView`） | ~850–950 MB | 首次启用时下载到 `data/models/`（需可写 data 卷 + 出网） |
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

根文件系统是只读的。Bot 使用宿主 `data/`、`plugins/` 挂载与独立 `kenshio-core` 命名卷；`data/workspaces` 需额外给 Sandbox 共享：

```bash
mkdir -p data plugins data/workspaces
sudo chown -R 1000:1000 data plugins
```

`kenshio-core:/app/core` 由 compose 自动创建，只保存 `.boot-state.json`；如需改为宿主目录，可显式挂载 `./core:/app/core` 并确保 UID 1000 可写。不得把 `core/` 并入 Bot 的 Node 可写白名单。

然后：

```bash
export KENSHIO_WEBUI_PASSWORD='change-me'
export KENSHIO_SANDBOX_TOKEN="$(openssl rand -hex 32)"   # Sidecar 共享令牌（可选但强烈建议）
docker compose up -d
```

镜像直接把 `src/`、`specs/` 与构建后的 `public/` 复制到 `/app`；`boot.mjs` 只拉起 `/app/src/kernel.ts`。核心升级通过重新构建镜像完成，不存在 `core/current` 软链或旧 release 覆盖风险。
`plugins` 卷为空时，入口脚本会把镜像自带的 `plugins-seed/` 复制进去（不会覆盖已有文件）。

镜像内已写入 `/app/node_modules/.kenshio-lock-hash`，值等于 `sha256(package-lock.json)`；发布/验收时可与 `release.json.lockHash` 对照，确认清单与镜像一致。

### 2.1 隔离沙箱 Sidecar（可选）

`docker-compose.yml` 内置 `sandbox` 服务：`internal: true` 的 `sandbox_net` 断网内网、只读根、非 root、`mem_limit: 512m` / `cpus: "1.0"` / `pids_limit: 64`，且**只挂载 `./data/workspaces:/workspaces:rw`**（不挂 `data/memory.db`、`plugins/` 或任何密钥）。Bot 通过 `http://sandbox:8080/exec` 调用，令牌由 `KENSHIO_SANDBOX_TOKEN` 同时注入两端。

```bash
# 只启动沙箱（不影响正在运行的 bot）
docker compose up -d --build sandbox
curl -fsS http://127.0.0.1:8080/health   # 容器内验证；宿主默认不映射端口

# 全量重建（含 bot 侧新增插件/引擎改动）
docker compose up -d --build
```

Sidecar 预装 `pandas` / `matplotlib` / `openpyxl` / `pypdf` / `reportlab` / `pillow` / `python-docx` / `ebooklib` 与 `fonts-noto-cjk`，中文图表可直接渲染，知识库的 DOCX/XLSX/EPUB 也只在容器内解析。未配置 `KENSHIO_SANDBOX_URL` / `KENSHIO_SANDBOX_TOKEN` 或容器不可达时，`ext-sandbox` 只返回友好降级提示，不会影响其他功能。

> 隔离边界：HTTP 服务固定 UID 1000，每个 `scopeHash` 工作区由服务端分配独立的 200000+ runner UID，并通过 POSIX ACL 仅授予当前作用域；执行结束立即撤销，其他作用域目录不可读。子进程经 `SETUID`/`SETGID` 降权、清空 ambient/inherited capabilities、启用 `no-new-privileges` 和 `PR_SET_DUMPABLE=0`，并使用独立 `/tmp/kenshio-sandbox-*`（0700）。工作区需位于支持 `user.*` xattr 与 POSIX ACL 的卷上；不支持时会 fail-closed 返回隔离初始化错误。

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
