# Linux 受控版本目录：离线演练、切换与恢复

## 改变了什么

过去更新靠操作员手工换代码、插件和数据，`boot.mjs` 只负责启动和重启。现在**已纳管的独立 Linux 发行版**可以由独立宿主程序处理，聊天进程仍没有部署权限。只下载、检查、演练不构成切换授权。不是通用安装器，不支持在开发检出、混装插件目录、旧格式库或 Compose 挂载上直接执行，也不改旧版守护状态机、账本、任务或投递记录。

| 条件 | 主机行为 |
| --- | --- |
| 新旧均有受信 archive 身份、同账本格式、候选签名及文件通过检查 | 在私有目录准备离线依赖、复制状态并以受限内核演练。仅预览不排空、不切换。 |
| 锁被占用、尚有工作、临停前排空租约不足 | `busy`，不停止服务。不能以陈旧心跳或 HTTP 200 代替空闲证据。 |
| 切换已获授权，服务排空且停写 | 保留完整独立快照，以最终状态生成新版本目录；原子替换 `current`，再用最终副本冷启动核验。 |
| 生产启动前失败，能证明封闭且没有新写入 | 核实旧版本和相应快照，切回原来未改写的目录，最多启动旧服务一次；返回错误 `UPDATE_ROLLED_BACK`，隔离失败提交。 |
| 可能已启动业务、发现写入、证据缺失、快照损坏或恢复结果不明 | `UPDATE_MANUAL`，阻止新事务。**不要重试、不要倒库、不要自动补发任务。** |

相关契约：[启动与 Profile](../subsystems/profiles.md)、[账本](../subsystems/ledger-privacy-recall.md)、[定时任务](../subsystems/cron.md)、[投递](../subsystems/effect-delivery.md)。主机不直接访问业务表；预检校验真实格式，演练内核只打开副本。常规启动会结算中断回合，联网适配器、扩展和任务也可能立即产生外部动作，所以不可逆边界在**请求生产启动之前**，不是健康检查之后。

## 上机前提和适配示例

本节给出一个固定路径的 systemd 示例，适用于只有一个写入服务、由管理员独占变更的专用主机。管理员在**初装时**配置；不要从聊天、请求文件、候选包或当前版本自动安装宿主程序。需要本机 Linux 文件系统、完整 `/proc`、util-linux、允许非特权 user namespace 的新版 bubblewrap（支持 `--bind-fd`、`--ro-bind-fd`、`--disable-userns`）、`/usr/bin/node` ≥ 22.18、合并 `/usr` 的发行版。若路径、服务名、隔离设施、启动方式或权限模型不同，先按后文契约独立审查适配器。没有这些条件就只做只读检查。

```text
/srv/kenshio/                         管理员所有，0755
  host.json                           0600；外层授权和下列主机策略
  adapter                             0700；独立安装的固定可执行文件
  activation-tree.mjs                 0644；同版本宿主工具
  activation-probe.mjs                0644；供隔离挂载的探针
  state/                              0700；同一挂载，禁止 bot 访问
    deps/<lock-sha256>/node_modules/   人工验收的离线运行时依赖
  current -> releases/initial         管理员所有的唯一入口软链
  releases/initial/                   管理员所有，0755；已可信安装的完整包
    bundled-plugins/  node_modules/    管理员只读供应，服务用户可读
    core/  models/                     真实目录，models 可省；不在此写守护状态
    data/  plugins/                    服务专用 UID:GID 所有，0700
    .env                              可选，管理员 0600；非部署指令
    update-control/                    由宿主创建，服务用户只读
```

- 固定服务用户 `kenshio`，以下假设 UID 和 GID 均为 `991`，无登录、无其他进程、无部署组或附加授权。**真实 UID 必须与配置一致**。管理员运行受信任的独立工具树，示例适配器要求管理员为 UID 0；它不调用 `sudo`，测试也不需要提权。不得从 `current` 运行特权更新器，禁止服务用户写控制目录、祖先目录、候选或核心，不开放 Docker Socket。主机根和关键信任文件必须由运行更新器的用户所有，不允许组写、其他用户写或中间链接。
- 新旧安装均将官方插件放 `bundled-plugins/`，仅用户插件放 `plugins/`。工作区、配置、凭据、缓存、服务心跳及请求信箱均随 `data/` 复制；可选 `.env` 同样随完整快照和新安装走，但不挂入演练。禁止外部库路径、共享挂载、多写入者、软硬链接、特殊文件、跨挂载、依赖 ACL/xattr 才能正确运行的安装。快照校验相对路径、类型、UID/GID、普通权限位和内容，不还原 inode、时间戳或额外元数据。
- 初装和每次候选都需预置与**该包** `package-lock.json` 字节 SHA-256、Node ABI、平台和架构对应的依赖。先在独立无密环境按受信锁文件构建与审核（例如 `npm ci --omit=dev --legacy-peer-deps --no-bin-links`，安装脚本有执行权限，不要在特权更新进程里跑），校验原生依赖，再把审查通过的无链接目录安装到上述缓存路径；目录、文件建议分别为 0755、0644，保留必要可执行位。不可从正在使用的旧版借用 `node_modules`。缓存由操作员背书，锁文件哈希用于选取，不等于对缓存内容签名。没有缓存就拒绝演练和切换。
- 空间须容纳已下载候选、依赖、旧版完整快照、完整新目录和一次独立业务副本；保留旧版和快照期间还要给后续写入留空间。备份、旧版、演练副本都可能含密钥和私密工作区，需加密存储、限制访问并另做异机备份。不得把演练输出或快照发给 bot。

从单独维护的已审核工具树安装示例（已经以管理员身份操作；这里不是自动部署步骤）：

演练需要 `unshare --mount --propagation private` 和 `mount` 权限。父进程在主机目录创建一个独占空目录；子进程先核对独立的挂载命名空间和私有传播，再在该目录挂临时文件系统。只有代码、依赖和演练副本的选定目录在此视图可达，随后降权并进入 bubblewrap。这样即使 bubblewrap 重新解析目录描述符，也不需要让服务用户穿过 `state/`。子进程退出后挂载随命名空间消失，父进程只移除原空目录。缺少隔离条件会在停机前阻断，不得改用直接运行候选程序。

```sh
install -m 0700 scripts/update/activation-linux.mjs /srv/kenshio/adapter
install -m 0644 scripts/update/activation-tree.mjs scripts/update/activation-probe.mjs /srv/kenshio/
```

`host.json` 的主机侧字段如下；同时保留外层 CLI 必需的 `update` 属性与信任配置。`requiredPlugins` 是上线必须已运行的精确 ID，非空，按本机增补。单次适配器调用上限为 `timeoutMs`（1000–900000，默认 120000），应足够完成拷贝、隔离启动、服务停机与至少两个心跳。

```json
{
  "botUid": 991,
  "requiredPlugins": ["storage-sqlite", "conversation-core", "turn-runtime", "maintenance-runtime"],
  "timeoutMs": 120000
}
```

示例 `kenshio.service`，与适配器约定相符。`ConditionPathExists` 必须生效，确保控制器中断、机器重启也不会绕过封闭标记；禁止自动拉起的其他 unit、其他主机和独立调度器。`boot.mjs` 用真实路径检查入口，所以 `ExecStart` 中的脚本使用**相对**工作目录名，不把含 `current` 的软链路径传给 Node。只从管理员维护的受信环境文件读环境变量；可选的 `.env` 不得由服务用户修改。

```ini
[Unit]
Description=Kenshio
ConditionPathExists=!/srv/kenshio/state/closed

[Service]
Type=simple
User=kenshio
Group=kenshio
WorkingDirectory=/srv/kenshio/current
EnvironmentFile=-/srv/kenshio/current/.env
Environment=KENSHIO_BOOT_STATE_PATH=data/boot-state.json
ExecStart=/usr/bin/node boot.mjs
Restart=no
KillMode=mixed
TimeoutStopSec=30
NoNewPrivileges=yes
PrivateTmp=yes
ProtectHome=yes
ProtectSystem=strict
ReadWritePaths=/srv/kenshio/current/data /srv/kenshio/current/plugins
InaccessiblePaths=/srv/kenshio/state
UMask=0077

[Install]
WantedBy=multi-user.target
```

用同一真实用户、路径和 unit 先独立验证一次初装，包括工作区可写、能看到当前 `runtime.json`、开机封闭和停机时无其他同 UID 进程。固定适配器不会猜测端口、执行配置中的命令、自动修改 unit 或尝试在隔离失败时改用普通进程。维护主机须允许读取目标 `/proc/<pid>/cwd`、`status` 与 `fd`；示例要求同一 PID 命名空间。

## 事务、状态与恢复

从受信宿主工具树运行外层 CLI（示例摘要须替换为本次实际显示的签名清单摘要）：

```sh
node scripts/update.mjs check --host /srv/kenshio
node scripts/update.mjs preview --host /srv/kenshio
node scripts/update.mjs apply --host /srv/kenshio --confirm <64hex>
node scripts/update.mjs recover --host /srv/kenshio
```

1. [外层入口](../../scripts/update.mjs) 核验来源、版本、原文摘要及授权，提供 `activateUpdate({hostDir, stagedDir, current, target, preflight, idle, rehearseOnly})` 所需的真实目录和回调。[主机事务](../../scripts/update/activate.mjs) 在目录 inode 上持非阻塞 `flock`；未完成的 `state/activation.json` 禁止新事务。`preflight` 在 `initial` 和 `stopped` 各调用一次，只有 `{ok:true}` 放行。
2. 从暂存目录复制独立版本，固定 `adapter prepare` 只准备依赖。`rehearse` 用独立数据、插件副本和非特权网络命名空间启动[实际精简内核](../../scripts/update/activation-probe.mjs)。只装配核心会话、存储、平台基础、媒体、治理、回合及无监听 WebUI，禁用户扩展、连接生命周期、长期整理、主动任务、Jobs、维护与 cron；不以此声称验证了全部生产扩展和账号。必须确认实际账本结构、非安全模式、必要核心 ID 和工作区创建能力。`rehearseOnly` 到此返回 `rehearsed`，不停止生产。
3. [插件影响预检](p25-host-impact.md)发现已启用的用户目录包或当前发行声明外的运行插件时，准备仍可完成，但所有信箱安装均关闭，包括自报手动的请求。请在部署主机核对私有记录、独立后台写入与外发，再由操作员本人执行 `apply --confirm`。`idle()` 由外层签发限时排空请求并等待心跳；[示例适配器](../../scripts/update/activation-linux.mjs) `stop` 前独立检查本次租约、当前提交、剩余时间大于 60 秒、心跳时间、调用进程身份、账本、必要插件和空闲状态。
4. 持久化 `stopping` 之后 `stop` 先写封闭标记再停 unit；`fence` 验证标记、unit inactive、专用 UID 无进程。以最终静止树制作 `state/snapshot-<id>`，逐文件复制并独立重读 SHA-256 复核，再次预检。`data/`、`plugins/`、`core/`、可选 `models/` 和 `.env` 复制到候选；不继承旧 `update-control`。旧版目录、备份和新版之间没有硬链接或共用可写库。依赖和核心变动一律停止。
5. 持久化 `switching` 再原子改链，`canary` 在新目录代码和**最终状态的副本**上再次隔离探测；绝不把副本中的演练写入复制回正式数据。确认封闭、原版、快照和新版均未变后，先持久化 `opening`，再让 `start` 解除封闭并启动一次。实际服务须提供同一内核 PID 间隔至少 3 秒的新鲜心跳，核对 systemd 父 PID、进程 UID、真实 cwd、已打开账本 inode、版本及提交、非安全模式、工作区和必要插件。成功返回 `activated`，归档 `state/activation-<id>.json`。对照 `stop` 和 `start` 的实际运行插件集合，非关键缺失在 `verified` 回执提示降级，不回退；必要插件缺失或启动结果不确定仍须人工处理。
6. `recoverUpdate({hostDir})` 持同一锁。无未决事务返回 `idle`；只有 `stopping` / `switching` 可在重新确认封闭、目标及快照匹配后恢复旧目录。未切过链时不重写原数据。恢复前记录 `failed-<revision>.json` 并持久化 `resuming`，旧服务只启动一次；成功返回 `recovered`。相同失败提交不会循环重试。`opening` / `resuming` 即使没有回执也不得自动重放。持久化使用临时文件、原子改名及目录同步；中断的私有 `work-<id>` 可能残留。

**人工处理**：冻结自动更新，先留存现场，核对 `current`、`state/activation.json`、`closed`、服务进程和日志、对应快照与实际新写入/外部动作。不要只删除封闭文件或日志来解锁。若可能已开流，优先在现有数据上向前修复，逐条核对不确定投递；由操作员确认服务与数据一致后才归档未决记录、决定是否撤销隔离或清理旧工作目录。更新程序不自动删除历史快照或旧版本。

### 固定适配器契约

只执行管理员安装的 `hostDir/adapter <固定动作>`，独立进程、无 shell，工作目录是 `hostDir`，环境只给固定 PATH/LANG。stdin 为 JSON `{botUid,requiredPlugins,timeoutMs,releaseDir?,shadowDir?}`；输出单个不超过 64 KiB 的 JSON，退出 0 且 `ok:true` 才有效。预备和探针不得改写生产状态，服务动作须覆盖所有写入者和自动重启源，不能用子进程存活或模拟成功替代证据。

| 动作 | 必须证明的事实 |
| --- | --- |
| `prepare` | 仅在指定 `releaseDir` 新增本次锁文件匹配的 `node_modules`，不以特权执行候选安装脚本。 |
| `rehearse` / `canary` | `offline,isolated,noTasks` 均 true，`uid` 正确；返回实际 `revision,version,ledgerSchema,safeMode,workspace,plugins`。无隔离不可放行。 |
| `stop` | 成功 `stopped:true` 并返回停机前排空心跳的 `plugins`。旧适配器缺少清单时无法比较，不宣称全部恢复。仅在完全未动服务时可返回 `busy:true,untouched:true`。 |
| `fence` | `stopped,closed,noWrites,noEffects` 均 true，意为生产写入者已停止、封闭持续有效且候选尚无生产写入或对外作用。 |
| `start` | 解除封闭，真实探测后返回 `live:true` 和上述身份、健康字段；不能承诺“超时即未开放”。 |

## 验证和未覆盖范围

新增的运行清单差异、旧适配器与信箱限制见 [P25 主机验证](p25-host-impact.md)。

- `node_modules/.bin/vitest run tests/update-activation.test.ts --maxWorkers=1`：17 项通过。[测试](../../tests/update-activation.test.ts) 使用 Linux 真实文件锁、软链、固定测试可执行文件、独立 SQLite、临时工作区及子进程异常退出。覆盖完整转移、隔离失败、权限拒绝、状态漂移、忙碌和租约失效、恢复、隔离失败版本、快照被改、启动回执丢失与开流后不倒库。非 root Linux 下另真实运行精简内核探针；以 root 执行测试时验证探针拒绝特权启动。
- `node_modules/.bin/eslint scripts/update/activate.mjs scripts/update/activation-*.mjs tests/update-activation.test.ts` 通过。未运行全量检查、联网下载、真实 systemd 停启、提权、挂载或真实账号投递。**测试用的是模拟服务管理器，不是生产部署验收**；上线前需在目标主机隔离演练并验证 systemd、bubblewrap、权限、依赖缓存和开机闭锁。
