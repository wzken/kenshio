# 版本与更新

**[v2.7.0 正式版](https://github.com/wzken/kenshio/releases/tag/v2.7.0)** 使用[签名清单](../changes/update-release.md)。旧版 v2.6.0 的源码标签和发行说明只供追溯；GitHub 自动生成的源码压缩包不是可验证的完整包。旧账本格式 9 不能直接交给使用格式 10 的本版。不自动迁移，也不要拿旧库测试启动。请保留原安装、数据和对应程序，在独立目录验证。

## 日常操作

进入「系统设置 → 备份与诊断 → 版本与更新」，或点侧栏底部版本号。发现更新后右上角出现提醒；「稍后提醒」同步推迟同一目标的提醒 24 小时。**推迟不是取消已提交的切换。** 无需另开管理面板。停用备份扩展不影响版本卡。

- **渠道**：稳定版只看正式标签；测试版也可发现较新的正式版；开发版仅预览官方 `main` 已通过指定 CI、相对本机可快进的提交，不安装。未知提交不能证明快进。
- **方式**：默认「更新提醒」，通常启动约两分钟后首次检查，之后约每 12 小时检查，失败退避。选择「手动检查」可停止后台检查。后台检查只读取 GitHub 官方公开版本元数据，不上传本地配置、数据库、账号或聊天。开发渠道比较会向 GitHub 提交本机提交号。界面刷新只查询本地状态。
- **自动更新**：仅在已纳管、宿主明确授权并提供 UTC 维护时段时可选。只处理稳定版同一主、次版本的更高补丁号，例如 `2.7.1 → 2.7.2`。切到其他版本线、测试渠道、数据格式变化、目标被替换或签名无法核实，不会自动放宽限制。
- **手动安装**：先点「准备更新」，等待验签、预检和离线演练。只有「已就绪」且宿主允许才可安装，确认后等待空闲。重启会短暂断开，重连后看「验证通过」「已回退」或阻断原因。网络超时或状态不明不要连点；先查看宿主事务。
- **管理员私聊**：QQ 好友或 Telegram 本人私聊中发送 `/update`、`检查更新`、`准备更新`、`空闲时更新`。安装须按原私聊回复一次性确认指令，不要引用或转发。群管理员身份不能代替 Bot 管理员。不会主动向管理员名单广播。详见[私聊规则](../changes/update-chat.md)和[网页交互](../changes/update-ui.md)。

| 运行方式 | 能做什么 |
| --- | --- |
| 源码检出、未知来源、未纳管安装 | 可手动检查；没有安装权限时仅显示原因。源码修订号仅为显示线索，不证明本地无修改。保留完整旧目录，在新目录核对代码和数据。 |
| Docker / Compose | 只检查。由原编排项目核对签名清单中对应变体的镜像摘要、挂载与备份后重建。不要给 Bot 挂 Docker Socket。详见[部署说明](../container.md)。 |
| 经核验的 Linux 完整包 | 宿主已接入才可准备、确认和等待切换。默认没有委托授权，不能依靠修改网页设置提权。 |

## 宿主一次性接入

**升级前先区分能启动与能正常运行。** [用户插件影响检查](../changes/p25-host-impact.md)会把启用或仍运行的未验证插件交给宿主人工复核，网页和私聊不能以手动请求绕过。切换后非关键插件缺失只提示降级，不能因此倒库。普通[维护备份](../changes/p25-backups.md)要另外核对完整构建身份、账本与已知插件表；不能替代宿主快照。

只适用于单机、独占写入、真实本地目录、分权账号的标准发行布局。先读[主机目录、依赖缓存、systemd 服务与隔离适配器](../changes/update-activation.md)。另行安装由管理员审查和维护的更新工具树（以下假设 `/opt/kenshio-updater`，包括对应 `src`、`scripts`、包清单和受信依赖），禁止从 `current`、可写目录或候选包执行特权脚本。管理员独立核验初始安装、签名公钥和离线依赖。**不要**从待验证的发布页临时取得未经核对的公钥。发布私钥不装到宿主或 Bot。

管理员管理的 `/srv/kenshio/host.json` 示例（公钥占位符不可使用；按实际 UID 和关键插件调整）：

```json
{
  "botUid": 991,
  "requiredPlugins": ["storage-sqlite", "conversation-core", "turn-runtime", "maintenance-runtime"],
  "timeoutMs": 120000,
  "update": {
    "channel": "stable",
    "publicKey": "-----BEGIN PUBLIC KEY-----\n替换为独立核验的 Ed25519 公钥\n-----END PUBLIC KEY-----",
    "allowRequests": true,
    "allowApply": false
  }
}
```

- 上例只授权准备。`allowApply: true` 是**把同一稳定版本线的补丁安装权预授给整个 Bot 账号**，不是仅授权某次网页点击。可写信箱无法向主机证明是哪位管理员操作；若不接受此信任边界就保留 `false`，仅通过独立命令行确认。即使有安装权，Bot 也不能指定下载地址、脚本、命令、路径或密钥。
- `update.auto` 可设为 `{"start":"19:00","end":"21:00"}`（UTC，例为北京时间次日 03:00–05:00，结束不含；可跨零点）。此限制适用于**所有信箱安装**，不能靠自报手动绕过。自动模式还须在网页明确选择。没有此字段时不会自动提交；宿主可保留经人工确认的安装权限。
- 如只授权某一清单，在 `update` 增加 `approvedDigest`，值为可信预览给出的完整 64 位小写 SHA-256；此时其他补丁也不可安装。跨版本线或 `beta` 渠道必须绑定这个摘要，且只支持人工确认。策略变更会使旧授权失效，须在宿主重新 `preview`。没有适配器或缓存、插件无法证明空闲时，请不要授权安装。

```sh
# 任意安装：只读检查，不执行升级
node scripts/update.mjs check --channel stable
# 下列命令只在受信任的独立宿主工具目录内运行
node scripts/update.mjs check --host /srv/kenshio
node scripts/update.mjs preview --host /srv/kenshio
# 仅操作员决定现在尝试安装时，用本次已演练的精确 digest 替换变量
node scripts/update.mjs apply --host /srv/kenshio --confirm "$DIGEST"
```

独立命令行是宿主操作员本人发起，不依赖信箱授权或时间窗；仍需验签、复验和排空，不空闲则不切换。只做手动命令行维护时无需定时器。要从网页或聊天操作，管理员可安装以下配套 unit（与 Bot 的 unit 分开，使用系统级服务，不把宿主凭据传入内核）。请先在测试机验证，仓库不会自动启用它们。

```ini
# kenshio-update.service
[Unit]
Description=Kenshio host update controller
[Service]
Type=oneshot
WorkingDirectory=/opt/kenshio-updater
ExecStart=/usr/bin/node scripts/update.mjs tick --host /srv/kenshio
UMask=0077
TimeoutStartSec=45min
```

```ini
# kenshio-update.timer
[Unit]
Description=Check local Kenshio requests
[Timer]
OnBootSec=60s
OnUnitInactiveSec=60s
AccuracySec=5s
[Install]
WantedBy=timers.target
```

`tick` 没有新请求时只刷新本地回执，不轮询 GitHub。操作员确认服务正常、授权范围符合预期后再启用定时器。停用前先查看正在执行的事务，不能把停掉定时器当成回滚。主机回执超过 5 分钟不再提供安装能力，新请求 5 分钟内须由宿主接收，已接收的等待请求最长 24 小时。升级工具、适配器、公钥和 offline 依赖由管理员独立维护；不要把部署权限交给 Bot 来更新它们。

## 调用链、状态与失败处理

以往网页只有静态部署文字，插件会混在可写目录，没有统一的可信更新事务。现在[维护插件](../../src/plugins/maintenance-runtime.ts)通过 [Profile](profiles.md) 注册[统一服务](../../src/runtime/update-service.ts)。网页 `GET /api/updates` 只读，`POST /api/updates` 和私聊共用[操作契约](../../src/shared/update.ts)。检查单飞、手动限频；保留本机偏好、上次结果与 ETag。准备绑定发现身份，安装再绑定签名清单原文字节摘要，不接受浮动的「最新版」。

1. [发行工作流](../changes/update-release.md)仅接受受保护且匹配的正式或测试标签。开发分支推送不发布。标准包分离[只读官方插件](../changes/bundled-plugins.md)与用户插件。发布链和[发现、验签、受限解包](../changes/update-source.md)分别检查版本、提交、来源及文件清单；同号换包拒绝。
2. Bot 只写 `data/updates/` 中的偏好、请求和运行心跳。[宿主控制器](../../scripts/update/controller.mjs)持有独立锁，把信箱当不可信输入，重新查询官方目标，使用私有 `state/` 保留回执、暂存、同号固定记录及事务。只向运行根 `update-control/` 写受保护的状态和限时排空指令。重复轮询不会重新执行已确认的请求。
3. [预检](../changes/update-preflight.md)只读核对旧安装和候选、配置、插件、账本及空间，在线 WAL 在私有副本检查。停写后还会核对最终副本。**没有迁移逻辑**。运行态[空闲证明](../changes/update-idle.md)涵盖消息、任务、审批与维护；独立外发或写入的第三方插件需要单独审查，不能从没有消息推断必然空闲。
4. 演练可用不等于已上线。只有排空、停写、独立快照、切换后封闭验证均成功才请求启动业务。旧目录、快照和失败候选保留给管理员审查，含敏感数据，需独立备份与容量管理。只有能证明未开放业务、未产生新写入时才允许自动切回旧目录。若主机在此之前中断，由操作员按[恢复步骤](../changes/update-activation.md)检查后使用 `node scripts/update.mjs recover --host /srv/kenshio`。开流后失去回执或证据不足会锁住自动操作，须人工对账，**不要覆盖新库、重放任务或直接删除事务记录**。

## 验证范围

`npm run check` 涵盖构建、类型、契约及回归；可用 `npx vitest run tests/update-*.test.ts tests/runtime/update-idle.test.ts tests/engine/update-dialog.test.ts tests/plugin-bundled.test.ts` 定向复核。隔离测试使用合成 SQLite、临时签名、模拟发布源和受控适配器；另在独立网络及用户命名空间验证了新旧完整包、权限分离、bubblewrap 离线演练与切换后封闭探针、真实内核启停和网页重连。服务管理器为测试替身，未用生产账号、密钥、服务或原库；不能据此代替目标机器上的 systemd、隔离环境、在线平台及正式发布验收。
