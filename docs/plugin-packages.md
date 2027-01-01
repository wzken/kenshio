# 安装、管理与制作插件包

如果你在使用完整源码，先到「插件 → 已安装」搜索[随仓扩展](../PLUGINS.md)。已经有相同模块时直接启用，不需要另装套件。本文讲解带 `plugin.json` 的独立目录包；本地编写单文件插件从[第一个插件](guide/plugin-dev.md)开始。

**只安装你愿意交给 Bot 进程全部权限的代码。** 扩展在宿主 Node.js 进程内运行，能读写进程可访问的文件、读取环境变量、联网并执行代码。清单里的 `permissions` 是作者自述，不是沙箱或授权边界。静态预审不分析代码行为，也不证明作者身份。SHA-256 用于确认本次制品；请独立核对发布者和源码。更新正在运行的包会在确认后导入并运行新代码，快照无法撤销外部副作用。

## 安装一个独立包

1. 登录主控制台，打开「插件 → 安装插件」。选择本地 ZIP，或填写公开 GitHub 仓库 `owner/repo` 和完整的 40 位提交 SHA。不要填写网页 URL、分支、标签或访问令牌。
2. 先预审，不执行插件代码。核对 ID、版本、来源、权限声明和 SHA-256。若出现「更新」，说明当前存在同 ID 的目录包；先确认你要替换它。若提示复用旧配置，先确认新代码可以访问其中可能保存的密钥。
3. 确认信任该版本后安装。**新安装的目录包默认停用**；在插件卡片上配置并启用。没有表单的包不需要此步骤中的配置操作。
4. 返回列表，确认状态为运行中；如果有专属页面，打开页面进行一次只读操作。如果显示异常，先看「数据与日志 → 日志」，不要反复安装或删除数据。

首次安装预审凭据有效期不超过 5 分钟，确认一次即消耗。修改目标、切换来源或重启后重新预审。丢失网络响应时先刷新列表核对结果。

## 安装单位与发行包

源码部署按实际安装的扩展显示卡片，不按用途归组。核心组件通过「核心服务」查看。[发行清单](../src/shared/bundles.ts)用于制作套件，不改变源码部署的开关。已安装的聚合 ZIP 是一个安装单位，整包拥有一个开关，内部组件在包配置中管理。Telegram 只有宿主适配器，没有单独的扩展 ZIP。

如需向**没有这些源码模块**的同版宿主分发，维护者可在受信任的完整源码树执行 `npm run release:plugins`。构建器按 `scripts/pack-plugins.mjs` 的固定文件清单收集目录模块，不扫描操作者额外安装的文件；增加子模块依赖时应更新清单并运行 `npm run check:plugins`。构建过程会导入随仓模块读取 Schema，因此不要在来源不明的工作树运行。产物在 `dist/plugins/<版本>/`，按需选择单个 ZIP 预审安装：

| ZIP | 内含扩展模块 |
| --- | --- |
| `suite-foundation` | 维护、统计、帮助、运维指令 |
| `suite-conversation` | 网页试聊、会话规则、指令策略 |
| `suite-memory` | 表达习惯采样、人格调整与审核 |
| `suite-media` | 出站语音合成 |
| `suite-qq` | 群动作、通知、QQ 语义感知 |
| `suite-agent` | 计划任务、研究、MCP/技能、子代理、沙箱和工作区 |
| `suite-knowledge` | 知识库 |

**这些 ZIP 不包含宿主本身。** 例如长期记忆的原生实现、表情包策略和基础收发由宿主随版本提供，不在 `suite-memory` 或 `suite-media` 里重复安装。已有随仓模块的部署不需要切到 ZIP；同时安装会被拒绝。不要删除原插件就地切换文件布局：受管包按 `suite-*` 保存配置，旧单文件配置不会自动转成聚合包配置。两种部署的配置互不通用。

聚合包以 `<模块ID>__active` 切换子模块、`<模块ID>__<字段>` 隔离配置。更改已启用的 ZIP 会热重载整个包；注册命令、扩展页、工具归属、数据目录仍跟随原模块 ID。依赖 WebUI 的成员在无控制台环境等待。`npm run check:plugins` 使用新建临时根目录验证全部包的预审、安装、启用、配置变更、工具清单和冷重启，不连接真实平台。

## 制作一个包

一个 ZIP 只放一个插件。压缩目录内文件，或保留一层顶层文件夹；不要上传整个 Kenshio 工程。下面的示例安装、启用后会写入一条问候日志，不向聊天平台发送消息。

### 通用目录结构

```text
sample-greeting/
  plugin.json
  index.ts
  _conf_schema.json     # 可选，不是运行时配置值
  assets/               # 可选，可包含自有静态资源
```

`plugin.json` 示例：

```json
{
  "id": "sample-greeting",
  "version": "1.0.0",
  "author": "Example",
  "description": "启动时输出一条问候",
  "permissions": ["log:write"],
  "minCoreVersion": 3
}
```

- 必须提供 `id`、`version`、`author`、`description`、`permissions`。`id` 是安装目录名及配置键，建议使用短小写英文串和连字符；不得与内置插件、单文件插件或其他目录冲突。可选 `repo` 是说明文字，不作为下载地址。`minCoreVersion` 必填，必须等于 **SDK 契约版本 3**，不是应用版本。低于或高于当前值都在导入前拒绝。
- `permissions` 为不重复的字符串数组，即使为空也要显式写 `[]`；每项以英文字母开头，后续仅允许英文字母、数字、冒号、点、下划线和连字符。
- `index.ts` 是 Node.js 可直接加载的 TypeScript ESM 入口。导出 `name`、`inject` 与 `apply`，`name` 与清单 `id` 一致。SDK 通过 `#kenshio/sdk` 引入，包内相对导入带 `.ts` 后缀。安装器不安装依赖、不编译代码，也不运行其他语言的插件入口。

```ts
import { definePlugin, pluginLogger, type Context } from '#kenshio/sdk';

export const { name, inject, apply } = definePlugin('sample-greeting', [], setup);

function setup(ctx: Context, config: Record<string, unknown>) {
  const greeting = typeof config.greeting === 'string' ? config.greeting : '你好！';
  pluginLogger(ctx, name).info(greeting);
}
```

在项目目录的上级目录执行 `zip -r sample-greeting.zip sample-greeting`。对于 GitHub 源，应将插件文件放在仓库根目录，指定 `owner/repo` 和完整 40 位提交 SHA。仅下载该提交在 `codeload.github.com` 的公开 ZIP；无需 Git 客户端，不跟随重定向，不接受任意 URL、分支、标签或凭据。下载限时 15 秒，使用宿主的公网 DNS 校验与连接地址绑定。

### 配置表单

目录包以 `_conf_schema.json` 为准。只接受 `title` 和 `fields` 声明，不接受顶层字段映射、类型别名或旧的默认值规则。例如：

```json
{
  "title": "问候",
  "fields": {
    "greeting": { "type": "string", "label": "问候语（写入日志，请勿填写敏感信息）", "default": "你好！" }
  }
}
```

字段使用 `label`、`help`、`group`、`advanced`、`default`。类型有 `string`、`textarea`、`string[]`、`number`、`boolean`、`select`、`json`、`persona`、`scope`、`model`。数值支持 `min`、`max`、`integer`、`slider`；`select` 的 `options` 必须是字符串数组，`labels` 可选。`model` 默认 `{ "uid": "" }`，可使用 `modelFilter`。文本与字符串列表支持 `secret: true`，不可在包里预设非空密钥。不要把真实密钥写进源码、清单或默认值。

配置值继续写入 `data/plugin-configs.json`，按 `id` 保存，不写入插件代码目录。沿用 Studio 的密钥占位符及 `data/plugin-schemas.json` 键名记录；更新或回滚若与已保存配置不兼容，先处理旧配置再重试，不自动丢弃旧字段或公开旧密钥。插件应把运行时数据存到单独的数据目录，**更新会整体替换代码目录**。

## 安装、更新与失败恢复

在「插件 → 已安装」直接切换单个扩展，停用不删除配置。「配置」打开当前插件表单；「… → 数据位置」显示默认位置。置顶只影响当前浏览器中的卡片顺序，不改变启停状态或侧栏顺序。加载失败的插件在列表顶部单列。

**独立目录包**：点目标旁的「更新」，选择新版 ZIP，或选 GitHub 并填写公开仓库及完整提交 SHA。清单中的仓库名仅作可编辑的提示，不是可信来源；请独立核对。预审必须返回同一个 ID 且为更新，确认页显示两个版本。更新不会自动启用原本停用的插件。

**随仓扩展**：与主程序源码一起更新，不在控制台拉取 Git 分支。更新前先保存自己的代码改动，备份数据和额外安装的插件目录。用干净分支获取并审查上游改动，在隔离副本运行 `npm ci --legacy-peer-deps`、`npm run check`，再更换部署。运行数据和插件启停配置在 `data/`，不随 Git 拉取；新版本如果改变存储或插件契约，须先确认副本通过[严格校验](changes/strict-2.4.md)，不要直接覆盖运行中的项目。

1. 在已登录的 Studio 选择 ZIP 或 GitHub 固定提交。预审只在内存中验证归档、入口文件、清单、契约版本和表单，不导入模块、不写入插件目录。
2. 确认来源、版本、更新对象、SHA-256、声明权限和进程内运行风险。确认凭据一次有效，最多保留 5 分钟、每个管理器至多 4 份，重启后失效。实际安装不会再次下载。过期、不匹配、启停状态或目标目录已替换时，请重新预审。
3. 新安装默认停用；先配置，再手动启用。更新相同 `id` 的目录包时保留启停状态和配置。启用中的更新必须能热激活，否则尝试恢复上一工作版本。不能确认旧实例已停止时拒绝继续替换。原生源码模块和受管包是两种不同形态。源码模块由本地装配；安装器不覆盖无清单目录。能读到当前 Schema 才允许编辑配置，否则只显示启停信息，不回显配置值。
4. 同一插件共用文件锁。更新前创建原目录快照，沿用已有 `data/plugin-history` 和回滚入口。新目录先写入同一文件系统内的隐藏暂存区，发布或激活失败时恢复旧目录；若恢复本身失败，保留暂存目录并报告路径。异常断电后，如发现残留 `.install-*`，停止 Bot 后核对其中的 `original`、现有插件目录和快照再处理。

限制：普通单卷 ZIP（存储或 DEFLATE、UTF-8 文件名），归档和单文件各不超过 8 MiB，解压总量不超过 24 MiB，最多 512 项。拒绝路径越界、符号链接、特殊文件、重复路径、嵌套插件、`.git`、`node_modules`、`package.json` 等。清单和表单各不超过 128 KiB，表单最多 128 个字段。预审不能保证模块可成功导入或激活。

## 重装、换源与删除

在「…」中可为有完整清单的目录包选择「重新安装」或「更换插件源」，仍需重新预审和确认同 ID 制品。GitHub 仅接受公开仓库和固定提交，ZIP 要重新提供。更换来源会替换代码，并允许新版本使用当前配置；不是只改仓库链接。宿主在成功安装的目录里写入 `.kenshio-source.json`，不接受发行包自行提供该文件。来源仅作提示，不证明作者身份。

「删除插件」会停用并**移除整个代码目录**，放在目录内的文件也会删除。默认保留目录外的配置、私有数据和快照。可按需勾选具体清理项，务必先备份。同 ID 重新安装时存在保留配置，需确认复用并通过 Schema 校验。无清单的源码只能「重置与清理」，操作结束保持停用。核心服务不能卸载。详细范围、权限和失败处理见[删除与重置](changes/plugin-removal.md)。

## 管理接口

以下接口使用 JSON POST，需要主控制台会话并通过来源检查。预审凭据不能代替登录。插件的启停、重载、安装与卸载共用[插件管理器](subsystems/profiles.md)。

| 端点 | 请求 | 成功响应 |
| --- | --- | --- |
| `/api/plugins/inspect` | `{source:"zip",base64}`（不带 data URL 前缀）或 `{source:"github",repo,commit}` | `{token,expiresAt,sha256,id,version,author,description,permissions,source,files,bytes,hasConfig,update,enabled}`。`expiresAt` 为毫秒时间戳；`bytes` 为解压总字节；`source` 为 `zip` 或 `github:owner/repo@commit` |
| `/api/plugins/install` | `{token,sha256,permissions,trustInProcess:true}`，权限数组与预审顺序一致 | `{ok:true,id,enabled}`，随后刷新原 `/api/plugins` 列表 |
| `/api/plugins/:id/removal-preview` | `{}`，只接受已安装扩展的稳定 ID | `{id,action,token,expiresAt,enabled,canClearData,dataPaths}` |
| `/api/plugins/:id/uninstall` | `{action,token,confirmId,deleteConfig,deleteData,deleteSnapshots}`，三个选项均须为布尔值 | `{ok:true,id,action,warning?}`，收到 `warning` 要检查暂存目录 |

重装与换源在 `inspect` 额外传 `targetId` 和 `operation`（`reinstall` 或 `change-source`）。仅预审返回 `reuseConfig:true` 时，`install` 还必须携带 `reuseConfig:true`。该确认独立于进程内执行风险确认。

失败返回非 2xx 和 `{error}`。确认失败也会消耗有效凭据。调用链：[路由](../src/plugins/webui/api-routes.ts) → [管理器](../src/plugins/webui/plugin-manager.ts) → [预审与暂存](../src/plugins/webui/plugin-install.ts)、[归档校验](../src/plugins/webui/plugin-archive.ts)、[静态表单](../src/plugins/webui/plugin-package-schema.ts) → 原有快照、重载与配置逻辑。

定向验证（仓库根目录）：

```bash
npx vitest run tests/plugin-install.test.ts tests/plugin-directory.test.ts tests/plugin-source.test.ts tests/plugin-uninstall.test.ts tests/plugin-removal-files.test.ts
```

这些测试使用临时插件包；固定提交下载由测试替身验证。发布随仓套件前再运行 `npm run check:plugins`。
