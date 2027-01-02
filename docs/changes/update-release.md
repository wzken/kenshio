# 完整发行包、只读官方插件与签名发布

## 变更与触发条件

影响[启动与 Profile 装配](../subsystems/profiles.md)。源码开发仍在 `plugins/` 下编辑官方模块。安装**完整发行 ZIP** 或运行新镜像后，官方代码由该版本的 `bundled-plugins/` 提供。旧的 `release:core` 仍只生成离线检查用的内核归档，它和 GitHub 自动附带的 Source code 都不是完整发行包，不能用于签名更新。

| 情况 | 原行为 | 现行为 |
| --- | --- | --- |
| 首次启动，用户插件目录为空 | 镜像把种子代码写入挂载 | 官方模块直接随版本提供，入口不向卷写入插件。ZIP 不含 `plugins/` 条目，启动守护会按需创建目录。 |
| 挂载混有旧官方文件、用户插件或本地改动 | 同一目录可能保留上个版本的官方代码 | 入口不迁移、不合并、不清空。加载器保留同名文件并提示冲突；请先备份、对照原版本人工分离。不要把宿主卷挂到 `/app/bundled-plugins`。 |
| 发布或恢复 | 没有可供更新器核对的完整包 | 签名绑定确切版本、提交、包内容和可选镜像摘要。没有可信签名、合适变体或可确认的来源时不应自动切换。 |

## 下载与验签

从 [v2.7.0 发行页](https://github.com/wzken/kenshio/releases/tag/v2.7.0) 下载完整 ZIP、清单、签名及 `kenshio-release.pub`。**首次信任不能只依赖附件中的公钥。** 请先通过独立可信渠道核对 Ed25519 公钥的 SPKI DER SHA-256 指纹，再在同一下载目录运行下面的 Node.js 校验。不要执行压缩包里的脚本来验证它自己。

```sh
node --input-type=module <<'JS'
import { createHash, createPublicKey, verify } from 'node:crypto';
import { readFileSync } from 'node:fs';
const hash = data => createHash('sha256').update(data).digest('hex');
const key = createPublicKey(readFileSync('kenshio-release.pub'));
const fingerprint = hash(key.export({ type: 'spki', format: 'der' }));
if (key.asymmetricKeyType !== 'ed25519' || fingerprint !== '28d527f279624ab4792170e1590831303bfb24afba56d6b0ebb06e375c541f24') throw Error('公钥不匹配');
const bytes = readFileSync('kenshio-update.json');
const sig = Buffer.from(readFileSync('kenshio-update.json.sig', 'utf8').trim(), 'base64');
if (!verify(null, bytes, key, sig)) throw Error('签名不匹配');
const { repository, build, archive, images } = JSON.parse(bytes);
if (repository !== 'wzken/kenshio' || build.version !== '2.7.0' || build.channel !== 'stable' ||
    build.distribution !== 'archive' || archive.name !== 'Kenshio-v2.7.0-full.zip') throw Error('来源或版本不匹配');
const zip = readFileSync(archive.name);
if (zip.length !== archive.bytes || hash(zip) !== archive.sha256) throw Error('ZIP 内容不匹配');
console.log('验证通过', build.revision, archive.sha256, images);
JS
```

此示例只适用于 v2.7.0。核对输出提交与对应版本标签一致后再安装。首次确认过的公钥应独立保存，不在后续更新时自动更换。旧实例请先看[数据格式和更新限制](../subsystems/updates.md)。

## 构建和安装

仅在**可信的干净 Git 检出**中构建。打包会在隔离目录导入官方声明以生成预检材料，不要以运维安装目录或陌生分支为输入。使用相同 Node、依赖锁文件、源文件、构建产物和提交，输出排序和 ZIP 时间戳固定；目录、文件修改时间和私有配置不参与计算。不同 Node/zlib 或 WebUI 工具链不保证字节相同。

```sh
npm ci --legacy-peer-deps
npm run release:distribution -- --build-ui --out dist/distribution
```

不传 `--build-ui` 则要求已构建 `public/index.html`、主题及其引用资源。默认从 Git 读取提交；`--revision` 必须是完整的 40 位小写十六进制值，`--tag` 如提供必须精确为 `v` 加包版本。`--slim` 和 `--full` 只接受 `ghcr.io/wzken/kenshio@sha256:` 加 64 位小写十六进制值。输出目录必须为空；失败后核对残留文件，另选空目录重试。**本地命令不读取发布私钥，也不生成签名。**

标准运行包名为 `Kenshio-v<版本>-full.zip`，统一根目录 `kenshio/`。内容包括启动入口、依赖清单和锁文件、TypeScript 运行源码及 SDK、官方模块、已构建 WebUI、规格文件、`.mjs` 脚本（含更新及模型助手）、Linux 沙箱 runner 与 matplotlib 配置、许可证、说明和变更记录。它不是开发检出，不含前端源码、测试、文档站、开发部署工程、安装好的依赖、模型权重、用户插件或数据。开发及完整检查请使用源码检出。

新安装须先用**独立可信渠道取得的公钥**验证清单签名，再核对对应 ZIP 长度、SHA-256 和来源；`SHA256SUMS` 只方便检查传输，不替代签名。解到新目录，进入 `kenshio/`，在符合包声明的 Node.js（当前最低 22.18.0）环境执行 `npm ci --omit=dev --legacy-peer-deps` 后 `npm start`。原生依赖可能需要本地编译工具。ZIP 不安装系统级 Python、libseccomp、字体或模型，可选能力需另行配置。不要在旧安装上覆盖解压。已有实例的用户数据、插件、配置及工作区应先单独备份并核验，不依靠发行包恢复。

## 接口、持久状态与失败边界

- [构建器](../../scripts/build-distribution.mjs)用 Git 跟踪清单筛选源码和脚本，按[官方文件白名单](../../scripts/official-plugin-files.mjs)收集 20 个模块、46 个文件，不遍历用户目录。与[独立插件包](../../scripts/pack-plugins.mjs)共用清单。拒绝链接、丢失文件、版本不一致和非固定镜像引用。`config-schemas.json` 仅由可信构建读取声明，不带配置默认值；预检不必导入候选代码。
- `build-info.json` 的 `files` 是相对安装根的不可变文件 SHA-256 映射，不含自身；`bundledFiles` 相对 `bundled-plugins/`。两者都以 `/` 分隔。构建记录还包括格式版本、版本、渠道、提交、节点最低版本、账本格式、插件契约和发行类型。镜像以实际运行载荷生成自己的 `distribution: docker` 记录；本地未传 `KENSHIO_REVISION` 时提交为 `null`，不伪造来源。镜像整体以签名清单中的 OCI digest 为准，不能将 ZIP 的 `files` 用于镜像。
- [Docker 构建](../../Dockerfile)只把白名单源文件提供给构建步骤；[入口](../../docker/entrypoint.sh)只创建并清理自己的随机写入探针。镜像更新在原 Compose 项目中核对挂载并按**同一变体的精确摘要**替换。没有该变体的摘要时手动处理，不能猜测 `latest`。不向 Bot 提供 Docker socket。
- [发布工作流](../../.github/workflows/release.yml)只接受官方仓库的版本标签；手动执行也必须选择标签。普通分支推送不会发布。版本、锁文件两处版本和标签必须匹配，拒绝开发版或已有 Release。通过[完整 CI](../../.github/workflows/ci.yml)后才可推送镜像和发布；默认构建 slim，手动可选 full、两种或不推镜像。镜像采用 Buildx 返回的实际摘要，只有 GitHub Release 成功后才有签名更新元数据。失败可能留下未发布的镜像，不据此更新。不要移动标签或覆盖已发布的资产；已发布版本需修复时发新版本。
- 管理员须在 GitHub 设置受保护的版本标签（`github.ref_protected` 必须为真），为 `release-images`（打包和镜像上传）和 `release`（签名与发布）两个环境限制部署标签并启用人工审批。只在 **`release` 环境**设置 PEM 格式 Ed25519 私钥 secret `KENSHIO_RELEASE_SIGNING_KEY`，分发对应公钥并独立核对。不得将私钥放进仓库、构建参数、镜像、日志、发布包或宿主配置。发布 runner 不检出仓库、不执行压缩包内容；只有签名步骤接收私钥。`kenshio-update.json` 记录仓库、完整 archive 构建记录、资产名、字节数、摘要和可选 `images`；`kenshio-update.json.sig` 是对 JSON 原始字节（含末尾换行）的 Ed25519 签名，以标准 Base64 文本独立保存。

## 验证与审查

`vitest run --maxWorkers=1 tests/update-release.test.ts tests/docker-sandbox.test.ts`：在独立临时目录使用夹具 WebUI，重复构建并按下载端规则解包、验证临时 Ed25519 签名及篡改拒绝、从发行目录重建插件套件、检查白名单与挂载保留、拒绝错误标签和不安全输入。定向 ESLint 检查构建器、白名单、插件打包和发行测试。未连接 GitHub/GHCR、未部署 Docker、未使用生产密钥或真实数据；上述环境保护、真实构建和完整 CI 仍须在发布前验证。
