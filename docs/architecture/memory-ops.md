# 记忆、多模态资产、沙箱与运维

> [架构总览](../ARCHITECTURE.md) · §8–§11。账本和检索策略见[隐私与召回](../subsystems/ledger-privacy-recall.md)，部署命令见[容器指南](../container.md)。

## 8. `CognitiveLedger`、`MediaVault` 与本地 Embedding

### 8.1 Embedding Profile（`embed_text` 可在 WebUI 切换）

| Profile | 运行方式 | 原生维度 | MRL | 热表 (`vec_atoms_hot`) | 冷表 (`vec_atoms_cold`) | Query 前缀 | Doc 前缀 | 上下文 |
| :--- | :--- | :---: | :---: | :---: | :---: | :--- | :--- | :---: |
| `builtin-bge-m3`（默认，开箱即用） | 进程内 `worker_thread`，`@huggingface/transformers` + ONNX q8，CLS pooling + L2 归一化 | 1024 | 否 | 1024d float | 1024d **int8 量化** | 无 | 无 | 8192 |
| EmbeddingGemma（未提供显式档位时） | 经兼容嵌入端点调用 | 768 | 是 | 768d float | 256d float | `task: search result \| query: ` | `title: none \| text: ` | 2048 |
| 自定义档位 | 可用的嵌入端点 | 按声明 | 按声明 | 按声明 | 按声明 | 按声明 | 按声明 | 按声明 |

- **内置 bge-m3**：`full` 镜像内置于 `/app/models/bge-m3-q8/`；`slim` 镜像首次启用时从 HuggingFace（支持 `hfMirror`）下载至 `data/models/`。首次调用时懒加载 worker，常驻内存约 0.6–1 GB，需计入容器 `mem_limit`。bge-m3 未经 MRL 训练，**不得截断维度**，冷数据改用 `sqlite-vec` 的 int8 量化压缩（体积约为 float 的 1/4）。
- **显式配置与默认值**：[向量路由](../../src/plugins/llm-router/embed.ts)优先使用有效的显式档位；不要只凭模型名称猜测已建表维度。MRL 模型可按档位截断并重新归一化，例如显式指定 EmbeddingGemma 热向量 512 维。返回维度不合时拒绝使用不匹配的向量。
- **视觉 Embedding（`embed_vision`，可选，默认关闭）**：仅支持经端点接入，写入 `vec_media`；关闭时 `MediaVault` 仍依靠 Vision VLM 富化文本与 `fts_media` 检索。
- **切换 Profile 与事务外 DDL**：`ledger_meta` 表记录当前嵌入 Profile 与模型 `modelUid`；切换或换同名同维度模型后重建 `vec_atoms_hot` / `vec_atoms_cold` / `vec_media`，**所有 `vec0` 虚表的 `CREATE` / `DROP` 严格在 SQLite 事务外配合幂等标记执行**（并支持 `better-sqlite3` 失败时降级 `node:sqlite` 与 `vecAvailable=false` 纯 FTS5 降级检索）。

### 8.2 单文件 SQLite 数据模型（`data/memory.db`）

下表列出[账本结构](../../src/ledger/schema.ts)中的主要表。媒体原件、会话工作区、WebChat 消息文件和部署配置另行保存，不能用数据库副本替代整套部署备份。

| 表 / 虚表 | 核心列与约束 | 用途 |
| :--- | :--- | :--- |
| `atoms` | `seq`、`id`、`kind`（`utterance` / `claim` / `directive`）、`scope_key`、`visibility`、`persona_id`、`adapter_id`、`author_id`、`subject_key`、`content`、`meta`、`is_active`、`expires_at` | 触发器禁止删除原子或改写正文、来源等字段；富化信息、活跃状态和访问统计可按契约更新 |
| `links` | `seq` (`INTEGER PRIMARY KEY AUTOINCREMENT`)、`src_id`、`dst_id`、`relation` (`RELATES \| SUPERSEDES \| DERIVED_FROM`)、`scope_key`、`visibility`、`weight`、`evidence`、`created_at` | 有向认知边；存在有效入向 `SUPERSEDES` 边的节点在活跃视图与召回中自动剔除 |
| `core_blocks` | `scope_key`、`persona_id`、`key`、`visibility`、`label`、`content`、`revision`、`updated_at`、`meta` | 已发布且可见的核心块可进入工作记忆第一段 |
| `memory_review_queue` | `scope_key`、`persona_id`、`kind`、`dedupe_key`、`expected_revision`、`status` | 跨主题合并、信源冲突、核心块草案；待审项按范围、人格和类型去重 |
| `personas` / `persona_sessions` / `persona_evolutions` | 人格档案、会话绑定及演化提案 | 人格可使用共享或独立记忆；演化提案只允许修改 `IRIS_EVOLUTION` 受控区块 |
| `member_aliases` | `uid`、`scope_key`、`alias`、`last_seen` | 私聊跨群召回授权源与多称呼映射（30 天 TTL，`group_decrease` 即时删除收权） |
| `media_assets` | `seq`、`sha256`、`mime`、`kind`、`bytes`、`role`、`review_status`、`scope_key`、`visibility`、`caption`、`mood_tags`、`ocr_text`、`transcript`、`enriched_text` | `(sha256, scope_key)` 唯一。相同字节可复用，描述、审核状态和角色按作用域保存 |
| `atom_embeddings` | `atom_seq`、`model_id`、`dim`、`embedding`、`created_at` | 已归档的向量；恢复索引需满足当前档位约束 |
| `distill_cursor` / `distill_budget` / `distill_backoff` | 游标 `last_seq`、UTC 自然日 `day` / `tokens`、退避 `next_at` | 蒸馏断点续跑、预算保护与失败退避 |
| `turn_traces` | `impulse_id`、`scope_key`、`route`、`outcome`、`node_path`、`segment_tokens`、`cached_tokens`、`recall_debug`、`effects`、`started_at`、`finished_at` | 决策链路与工作记忆的观测数据；崩溃留下的 `running` 在启动恢复时标为 `interrupted` |
| `effect_outbox` | `(scope_key, idempotency_key)` 主键、`status`、`message_id`、`atom_id`、`reply_snapshot` | [投递幂等与补账](../subsystems/effect-delivery.md)，送达不明时抑制重复投递 |
| `proactive_config` / `proactive_feedback` | 按 `scope_key` 的主动配置与 30 分钟反馈窗记录（`sent \| replied \| ignored`） | 原生主动引擎与接话率闭环账本；反馈历史保留 90 天，并作为重启后的冷却恢复源 |
| `ledger_meta` | `key`（主键）、`value`、`updated_at` | `schema_version` 固定为 10；另存向量索引等系统标记，启动核对列、索引、约束和触发器 |
| [会话状态](../../src/ledger/state-schema.ts) | 会话键、字段修订、事实序号、日期和任务 | 策略、优先级、画像与版本、经历、短期状态、关心和费用使用专表 |
| [维护进度](../../src/ledger/maintenance-schema.ts) | 阶段、会话、人格、序号 | 整理位置、审核批次、自动计划与字段修订；[审计](../../src/ledger/maintenance-audit-schema.ts)不含原文 |
| [话题限制](../../src/ledger/consent-schema.ts)与[预约授权](../../src/ledger/companion-schema.ts) | 本人会话范围及时间、来源 | 明确的禁用词族、隐藏来源、逐次同意和暂停 |
| [质量观察](../../src/ledger/quality-schema.ts) | 本地范围摘要、授权修订、样本指标和追踪引用 | 成功回合的限时假名化统计，非原话副本 |
| `inbound_dedupe` | `(adapter_id, message_id)` 主键、`received_at` | 跨重启入站幂等记录；保留 7 天 |
| `fts_atoms` / `fts_media` | FTS5 虚表，显式绑定 `rowid = atoms.seq` / `media_assets.seq` | `Intl.Segmenter('zh')` 预分词 + 连续单字汉字合并（防止人名/短词被拆散导致索引与查询失配） |
| `vec_atoms_hot` / `vec_atoms_cold` / `vec_media` | `sqlite-vec` 虚表，显式绑定 `rowid = atoms.seq` / `media_assets.seq` | 热/冷向量与媒体向量索引；`SUPERSEDES` 时同步清理热表与冷表 |
| `plugin_cache` | `owner`、`key`、`value_json`、`expires_at` | 按插件归属保存的可丢弃 TTL 缓存 |

- **生产 PRAGMA 与失败处理**：在切换 WAL 之前校验当前结构。存储忙、被锁、损坏或版本不匹配均明确报错，不改名隔离，不重建空库。
- **部分索引与裁剪**：`idx_atoms_scope_observed` 只索引 `meta.observed=1` 的旁听原文，`idx_atoms_directive_pending` 只索引 `kind='directive'` 且状态为 `pending/sending` 的行；两条查询均由 `EXPLAIN QUERY PLAN` 单测锁定命中。`runPrune()` 同时裁剪 `turn_traces`、`proactive_feedback` 与 `inbound_dedupe`。

- **插件 SQL 访问红线（`ISOL-01`）**：业务插件**严禁**对 `atoms`、`links`、`core_blocks`、`personas`、`persona_sessions`、`persona_evolutions`、`member_aliases`、`media_assets`、`turn_traces`、`proactive_config`、`proactive_feedback` 这 11 张核心表执行任何原生 SQL（含 `SELECT` / `INSERT` / `UPDATE` / `DELETE` / `REPLACE` / `DROP` / `ALTER`），读取认知或媒体数据必须经 `ctx.cognitive` / `ctx.media` 契约，防止绕过 `PrivacyWall`。
- 业务插件通过 `#kenshio/sdk` 的 `writeJsonAtomic()` 写入 JSON 配置。可重建的缓存使用 `ctx.storage.cache(owner)`，持久化业务数据使用 `ctx.storage` 的插件私有表。

**`SUPERSEDES` 无环证明**。令原子 `a` 的秩为 `r(a) = a.seq`。空图无环，插入原子不改变既有秩。插入 `u → v` 时，触发器要求 `r(u) > r(v)`，且原子更新触发器固定 `seq` 及其 SQLite 别名。若存在长度 `k ≥ 1` 的环，则沿环得到 `r(a₀) > r(a₁) > … > r(aₖ) = r(a₀)`，与严格序的反自反性矛盾。删除边也无法产生环。此结论适用于从满足秩条件的账本出发、通过现行账本写入路径进行的 `SUPERSEDES` 转移。

[`dag-invariant.test.ts`](../../tests/ledger/dag-invariant.test.ts) 对 4 个同作用域、同主题的普通 Claim 穷举全部 `2⁶ = 64` 个合法边集合，并检查每个状态下插入、删除及非法边拒绝后的活跃状态。该模型只涉及活动状态由 `SUPERSEDES` 边决定的普通 Claim，遗忘产生的非活跃标记有独立语义。

### 8.3 核心认知与多模态优化机制

1. **[多路召回](../../src/ledger/recall.ts)**：
   - 查询先经过 `PrivacyWall.clause()`。按条件从全文、热向量、冷向量、关系图、成员别名与日历时间收集候选，再通过加权排名融合和重排输出结果。`RecallDebug` 记录各路命中；向量库不可用时不能扩大查询范围。
   - **预算与作者键**：预算按字符累计，首条命中自身超预算时截断后返回，后续超预算条目跳过而非中止；作者去重键固定为 `scope_key + author_id`，避免私聊跨群召回误删其它群记录。
   - **别名扩展**：命中 `member_aliases.alias` 时，只读取最近 30 天、长度至少 2 个字符且最多 200 条的可见别名，在隐私墙可见范围内把同 `uid` 的其他已知称呼同时并入 FTS 查询词与 `author_id` 召回，确保既能命中本人 `Utterance`，也能命中正文中以另一昵称提及他的 `Claim`。
2. **确定性硬更替（`SUPERSEDES`）与零损耗回滚（`src/ledger/supersede.ts`）**：
   - 同 `scope_key`、同 `visibility`、同 `subject_key`，且旧活跃 `Claim` 与新事实锚点词集合**交集非空**（或显式指定 `targetAtomId`）时，写入 `SUPERSEDES` 边，保留原 `Claim` 与 `DERIVED_FROM` 证据链；
   - **双重清理与归档**：写入 `SUPERSEDES` 时立刻从 `fts_atoms`、**`vec_atoms_hot` 与 `vec_atoms_cold`** 剔除旧节点（防止旧事实继续从冷表召回），同时将原向量字节归档到 `atom_embeddings`；
   - **零损耗回滚**：执行 `POST /api/cognitive/supersede/:linkId/rollback`（或调用 `rollbackSupersede`）删除指定 `SUPERSEDES` 边后，仅在旧 `Claim` 已无其它有效 `SUPERSEDES` 入边时恢复活跃态并重建 `fts_atoms`；仅当归档向量维度与当前热表一致时才恢复向量索引，否则保留归档并记录日志。
3. **[增量蒸馏](../../src/ledger/distiller.ts)**：
   - 读写模式下使用 `distill` 任务路由，按 `scope_key`、`visibility` 和 `persona_id` 收集允许学习的原话，受 `distill_budget` 的 UTC 自然日 token 预算约束；
   - 同一会话与人格分区重复触发时跳过。可见性不由模型决定，写入前复查来源、关系和更替目标；低信源冲突可进入审核队列。
   - 一次性产出 `Claim + RELATES + SUPERSEDES`（附 `DERIVED_FROM` 证据边），核心块由显式管理操作更新；单条幻觉/跨作用域 `targetAtomId` 只记 warn 并跳过，不回滚整批；`confidence` 钳制到 `[0,1]`，非有限 token 用量按 0 清洗。若模型输出非合法 JSON 或解析失败，**绝不推进 `distill_cursor`**，记录 `distill_backoff` 并按指数退避重试，单次退避封顶 24 小时。
4. **`MediaVault` 内容寻址与多模态富化（`src/runtime/media-vault.ts`）**：
   - 二进制文件按内容寻址落盘至 `data/media/blobs/<2hex>/<sha256>.<ext>`，相同 `sha256` 的底层字节共享一份；数据库元数据按 `(sha256, scope_key)` 独立，私聊图片的 caption/OCR/ASR/审核/角色不会进入群聊或全局库；
   - **0-Token 缓存与新原子回填**：图片/表情包经 Vision 一次产出 `caption + moodTags + ocrText`，语音经 ASR 自动转写；同一 `scope_key` 内再次入库返回 `cached: true, tokens: 0` 跳过模型调用，若携带了新 `atomId`/`atomSeq`，**依然必须把该作用域缓存富化文本回填至新原子的 `atoms.enriched_text` 并刷新 `fts_atoms`**；
   - **隐私与 GC**：`ephemeral` 媒体严格绑定原 `scopeKey/visibility`；仅 `role='meme' AND review_status='approved'` 允许跨群检索与发送；`role='file'` 仅经 `readInboundFile()` 在 `PrivacyWall` 约束下只读，未注入隐私墙时 fail-closed；`prune()` 只清理超期冷 `ephemeral` 并**同步删除 `vec_media` / `fts_media` 与磁盘 blob**，`meme`、`pinned` 与 `file` 永久免清理；
   - **清理与导入导出**：`prune()` 只删除不再有任何记录引用的孤儿 blob；导出缺失的 blob 时告警并跳过。导入检查路径、扩展名、MIME、哈希、作用域及压缩包预算，默认最多 500 项、总解压上限 64 MiB，见[媒体工作台](./webui.md)。
5. **人格分区**：共享模式使用 `persona_id IS NULL`，独立模式限定为当前人格。两者仍须校验 `scope_key` 与 `visibility`。切换人格不搬运历史记录；可见内容和进入上下文的核心块可能改变。见[隐私墙实现](../../src/ledger/privacy.ts)。
6. **独立知识库 RAG（`ext-knowledge-base`）**：
   - **中文优先递归分块**：按 `\n\n` → `\n` → `。！？` → `，` → 英文句读/空格 → 字符的优先级递归切分；分隔符粘回前一段，块长受限且支持可配 overlap。
   - **多库分数校准**：FTS5 BM25 先在每个知识库内做 min-max，再跨库比较；稠密分做全局 min-max。两路进入 `k=60` 的 RRF，平局按稳定内容哈希决胜，并对归一化正文 SHA-256 去重。
   - **可选 Rerank 与指数熔断**：Rerank 请求经共享 `net-guard` 公网/DNS 校验，只接受无重定向的 HTTP(S) 端点；HTTP `401/402/403` 按 `300s → 600s → 1200s → 1800s` 指数熔断并自动降级为 RRF。熔断状态绑定 `baseUrl + sha256(apiKey)`，换 Key 或端点后立即可重试；日志只保留协议/主机/路径，自动脱敏 Key、URL query 与 fragment。
   - **沙箱文档解析**：[知识库](../../plugins/ext-knowledge-base.ts)先校验上传文件格式，再由内置 Linux 沙箱或独立边车调用 `pypdf` / `python-docx` / `openpyxl` / `ebooklib` 解析 `.pdf` / `.docx` / `.xlsx` / `.epub`。没有可用的隔离执行器时拒绝解析。

### 8.4 存储版本

仅支持[当前格式](../changes/strict-2.4.md)。已有账本只校验，不补列、补表、补索引或回填历史记录。

---

## 9. 信任模型、沙箱与插件安装门禁

### 9.1 插件与沙箱是两种信任边界

原生业务插件按受信代码处理。它与内核共享 Node 进程，可能读到配置、密钥和业务数据。SDK 约束与源码门禁只能防止开发中的误用，不能约束恶意插件。沙箱用于运行交给执行器的脚本，不负责隔离 TypeScript 插件。

- **部署侧必备防线**（非代码保证，由运维落实）：WebUI 不直接暴露公网、容器网络策略限制出站、密钥优先通过环境变量注入、只读根文件系统。

### 9.2 部署和运行时约束

1. **容器层**。随仓 Compose 中 Bot 以 UID 1000 运行，根文件系统只读，`/tmp` 使用受限 `tmpfs`。Slim 档内存上限 `1g`，Standard 与 Full 为 `2g`。Bot 挂载 `./data`、`./plugins` 和 `kenshio-core:/app/core`。启用独立边车时，双方只共用 `kenshio-workspaces` 工作区卷。
2. **进程权限层（Node Permission Model）**。`boot.mjs` 使用 `--permission` 启动 Bot，访问权限限定为应用目录、数据目录、插件目录及运行所需能力。在 Linux 上启用 `KENSHIO_LOCAL_SANDBOX=1` 时授予 Bot 进程启动 runner 的权限。插件静态检查仍禁止直接引入 `child_process`。
3. **开发期代码检查层**：
   - `npm run check` 执行后端/前端 `tsc --noEmit`、Vitest、ESLint 预算与架构测试；
   - `ISOL-01` 门禁要求业务插件通过 `#kenshio/sdk` 导入内核契约，并通过服务访问核心认知与媒体数据。
   - 这些检查只用于开发/CI，不是运行期沙箱；WebUI 的安装预审只验证归档结构、静态清单与表单，不能保证插件代码安全。
4. **运行时隔舱层**。`ExplicitStateGraph` 对工具应用 `timeoutMs` 和 `AbortSignal`，钩子异常或超时时拒绝执行。工具报错与运行时诊断只写日志。默认的内置执行器使用非特权身份运行，在脚本启动前应用 Landlock、seccomp 和资源限额，加上独立进程组清理。可选 Sidecar 为每个工作区分配独立的非特权 runner UID/GID，以工作区 ACL 临时授权当前执行身份，结束后撤销。两种模式都以实际隔离条件约束执行。

### 9.3 插件来源和准入

[插件管理器](../../src/plugins/webui/plugin-manager.ts)发现本地单文件与目录扩展。安装独立目录包只接受 ZIP 或公开 GitHub 仓库的固定提交，先预审再确认。`.kenshio-source.json` 是随目录和快照保存的来源提示，不是作者认证或卸载授权。管理员必须自行审核并认可代码来源。见[安装说明](../plugin-packages.md)。

---

## 10. 外层引导、崩溃保护与恢复

### 10.1 部署形态

以[默认 Compose 文件](../../docker-compose.yml)为准。容器的 `restart: on-failure` 在守护进程异常退出时生效；通常 Bot 子进程的重启由 [boot.mjs](../../boot.mjs) 负责。不要将明文控制台直接暴露到公网。

- 镜像内 `node_modules` 预装于 `/app/node_modules`，并写入 `/app/node_modules/.kenshio-lock-hash`；`/app/src` 与 `/app/public` 直接来自镜像构建产物。
- 核心升级通过替换镜像完成，守护进程不负责安装或自动回滚核心版本。
- `systemd` 部署等价配置：`Restart=on-failure`、`KillSignal=SIGTERM`、`TimeoutStopSec=20`。

### 10.2 退出码契约（由 `boot.mjs` 处理）

| Bot 子进程退出 | `boot.mjs` 动作 |
| :--- | :--- |
| `0`（正常关机） | 自身以 `0` 退出；`on-failure` 策略下容器保持停止 |
| `42`（整机优雅重启，运行 ≥15s） | 立即重新拉起，不计崩溃，解除自动安全模式；显式 `KENSHIO_SAFE_MODE=1` 仍生效 |
| `42`（启动窗口内 <15s） | 视为崩溃，计入 `crashCount`，防止启动后不断请求重启 |
| 其他退出码 / 非主动关机信号 | 按 §10.3 计入崩溃，并根据连续失败次数退避 |

- 收到 `SIGTERM` 时，`boot.mjs` 转发给子进程并最多等待 15 秒（子进程在 `bot/before-shutdown` 执行 `PRAGMA wal_checkpoint(TRUNCATE)`），随后以 `0` 退出。
- **两级重启**：可热重载的扩展由插件管理器释放并重新激活。需要整机重启时，`ctx.lifecycle.restartBot()` 触发停机钩子与作用域清理，默认以 `42` 退出。若请求携带回执目标，重启后可通过 `reboot-ticket.json` 尝试通知原会话。

### 10.3 崩溃计数与防变砖（唯一负责方：`boot.mjs`）

状态默认存于 `core/.boot-state.json`（可用 `KENSHIO_BOOT_STATE_PATH` 覆盖，路径相对项目根目录解析；Boot 独占），`{ crashCount, justUpdated, safeMode, backoffMs, lastUpdateExitAt? }`：

- 子进程存活超过 15 秒 → `crashCount=0`、`justUpdated=false`、`backoffMs=0`，但**绝不清除** `safeMode`；安全模式只由运维显式重启退出。
- 启动窗口内连续崩溃，前两次分别等待 1 秒；达到 3 次后以 `KENSHIO_SAFE_MODE=1` 拉起。默认 Runtime Profile 跳过业务扩展加载器，管理员可以排查扩展问题。配置或数据库损坏仍会阻止启动。
- 首次进入安全模式即退避 5 秒；此后每次启动窗口内崩溃按 10s → 20s → … 指数增长，封顶 5 分钟，`boot.mjs` 本身不退出。守护逻辑按实际退出码直接执行，不再做进程内 A/B 回滚。
- `kernel.ts` 不读写 `core/.boot-state.json`，只读取环境变量 `KENSHIO_SAFE_MODE`。

### 10.4 维护备份、预检与恢复（`ext-maintenance`）

- **归档范围**：[维护插件](../../plugins/ext-maintenance.ts)为 `memory.db`、选定的根级 JSON 和 `plugin-data/**` 生成含逐文件 SHA-256 的清单。`endpoints.json`、TOTP 密钥、登录会话、信任设备、备份轮转状态及备份本身不进包。媒体原件、会话工作区和插件代码需另行备份。备份可能含对话和插件私有数据，即使配置已脱敏也不应公开。
- **预检**：只接受与当前应用版本完全相同的备份，包括补丁号。校验归档路径、清单和摘要，在 `data/.restore-staging-*` 暂存，以只读连接执行 SQLite 完整性检查。摘要不能替代来源认证。增量包需匹配的基准；脱敏备份只允许恢复记忆库。
- **切换与回滚**：应用前再次核对暂存内容和所选范围。检查点并关闭数据库，按范围将原有内容移入 `data/.pre-restore-rollback-*`，同卷替换，失败时尝试逆序还原。多文件切换不保证断电原子性。旧登录会话与信任设备不装回；恢复插件数据时保留当前 TOTP、轮转状态和历史备份。
- **重启语义**：切换成功或切换失败触发回滚后都通过 `ctx.lifecycle.restartBot()` 走整机优雅重启，确保 SQLite 以恢复后的文件重新打开；规范入口是 `POST /api/maintenance/restore/precheck` 与 `POST /api/maintenance/restore/apply`，统一受 WebUI Carrier 会话与 `authDisabled` fail-closed 门禁保护。

---

## 11. 更新机制（本地插件与镜像替换）

### 11.1 业务插件（`plugins/`，本地部署后热重载）

- 本地源码由部署侧放进 `plugins/`，本地/CI 先运行 `npm run check`；受管包通过 WebUI 预审、安装或更新。
- 更新时先保留本地快照，再替换插件文件并触发重载；失败可从插件页回滚到本地快照。
- 独立包支持重装或切换固定来源，仍须预审同一 ID。卸载后不能直接通过旧快照复活插件；随仓扩展不得从控制台删除源码。见[删除与清理边界](../changes/plugin-removal.md)。

### 11.2 核心本体（镜像替换，无 A/B 槽位）

- 镜像直接把 `src/`、`specs/` 与构建后的 `public/` 复制到 `/app`；`boot.mjs` 仅拉起 `/app/src/kernel.ts`，`core/` 只保存 `.boot-state.json`。
- 在独立副本上核验[当前格式](../changes/strict-2.4.md)、配置和插件，先备份再用原部署的 Compose 文件与项目名重建。保留原镜像及其对应的数据副本；回退代码不代表可以读取其他版本的数据或恢复其维护包。见[部署指南](../container.md)。
