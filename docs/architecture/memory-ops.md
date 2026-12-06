# 记忆、多模态资产、沙箱与运维

> 本文由 `ARCHITECTURE.md` 拆出，**章节号保持原样**（§8–§11），便于旧引用直接定位；内容已全面对齐 Kenshio v2（`CognitiveLedger`、`MediaVault`、插件安装门禁与 Boot 高可用）。

## 8. `CognitiveLedger`、`MediaVault` 与本地 Embedding

### 8.1 Embedding Profile（`embed_text` 可在 WebUI 切换）

| Profile | 运行方式 | 原生维度 | MRL | 热表 (`vec_atoms_hot`) | 冷表 (`vec_atoms_cold`) | Query 前缀 | Doc 前缀 | 上下文 |
| :--- | :--- | :---: | :---: | :---: | :---: | :--- | :--- | :---: |
| `builtin-bge-m3`（默认，开箱即用） | 进程内 `worker_thread`，`@huggingface/transformers` + ONNX q8，CLS pooling + L2 归一化 | 1024 | 否 | 1024d float | 1024d **int8 量化** | 无 | 无 | 8192 |
| `endpoint-embeddinggemma`（推荐，有本地推理服务时） | 本地 llama.cpp（`--embedding`）或 Ollama，OpenAI 兼容 `/v1/embeddings` | 768 | 是 | 512d float | 256d float（截断后重新 L2 归一化） | `task: search result \| query: ` | `title: none \| text: ` | 2048 |
| `endpoint-custom` | 任意 OpenAI 兼容嵌入端点 | L1 自动探测 | 手动声明 | 按声明 | 按声明 | 按声明 | 按声明 | 按声明 |

- **内置 bge-m3**：`full` 镜像内置于 `/app/models/bge-m3-q8/`；`slim` 镜像首次启用时从 HuggingFace（支持 `hfMirror`）下载至 `data/models/`。首次调用时懒加载 worker，常驻内存约 0.6–1 GB，需计入容器 `mem_limit`。bge-m3 未经 MRL 训练，**不得截断维度**，冷数据改用 `sqlite-vec` 的 int8 量化压缩（体积约为 float 的 1/4）。
- **本地 EmbeddingGemma**：推理在外部进程完成，Bot 内存占用最低；MRL 支持一次推理同时切出热/冷两种维度。
- **视觉 Embedding（`embed_vision`，可选，默认关闭）**：仅支持经端点接入，写入 `vec_media`；关闭时 `MediaVault` 仍依靠 Vision VLM 富化文本与 `fts_media` 检索。
- **切换 Profile 与事务外 DDL**：`ledger_meta` 表记录当前嵌入 Profile 与模型 `modelUid`；切换或换同名同维度模型后重建 `vec_atoms_hot` / `vec_atoms_cold` / `vec_media`，**所有 `vec0` 虚表的 `CREATE` / `DROP` 严格在 SQLite 事务外配合幂等标记执行**（并支持 `better-sqlite3` 失败时降级 `node:sqlite` 与 `vecAvailable=false` 纯 FTS5 降级检索）。

### 8.2 单文件 SQLite 数据模型（`data/memory.db`）

v2 彻底移除 v1 混用记忆层级与生命周期的 `tier` 列，以及旧 `memories` / `entity_relations` / `fts_memories` / `vec_text_*` / `l1_outbox` / `conversation_messages` / `message_archive` 表，统一收敛为单文件认知 DAG + 媒体资产索引：

| 表 / 虚表 | 核心列与约束 | 用途 |
| :--- | :--- | :--- |
| `atoms` | `seq` (`INTEGER PRIMARY KEY AUTOINCREMENT`)、`id` (`UNIQUE`)、`kind` (`utterance \| claim \| directive`)、`scope_key`、`visibility`、`author_id`、`author_name`、`subject_key`、`content`、`enriched_text`（可变）、`media_sha256`（可变）、`meta_json`、`created_at`、`expires_at`、`access_count`、`last_access_at` | Append-Only 认知原子真相源（DB 触发器保护正文不可原地篡改，仅放行 `enriched_text`/`media_sha256` 富化回填）；迁移实体锚点为 `kind='claim'`、`meta.entityAnchor=true` |
| `links` | `seq` (`INTEGER PRIMARY KEY AUTOINCREMENT`)、`src_id`、`dst_id`、`relation` (`RELATES \| SUPERSEDES \| DERIVED_FROM`)、`scope_key`、`visibility`、`weight`、`evidence`、`created_at` | 有向认知边；存在有效入向 `SUPERSEDES` 边的节点在活跃视图与召回中自动剔除 |
| `core_blocks` | `scope_key`、`key`、`visibility`、`label`、`content`、`revision`、`updated_at`、`meta_json` | 低频稳态核心记忆块，纳入 Working Memory Segment 1 |
| `personas` / `persona_sessions` / `persona_evolutions` | SQLite 事务表 + `revision` 乐观锁；受控演化区块仅允许 `IRIS_EVOLUTION` | 彻底取代 `personas.json` 并发读写；变更需 `ctx.approval` `allowed-once` |
| `member_aliases` | `uid`、`scope_key`、`alias`、`last_seen` | 私聊跨群召回授权源与多称呼映射（30 天 TTL，`group_decrease` 即时删除收权） |
| `media_assets` | `seq` (`INTEGER PRIMARY KEY AUTOINCREMENT`)、`sha256`、`ext`、`mime`、`kind` (`image \| audio \| video \| file`)、`bytes`、`role` (`ephemeral \| meme \| pinned \| file`)、`review_status` (`pending \| approved \| rejected`)、`scope_key`、`visibility`、`caption`、`mood_tags_json`、`ocr_text`、`transcript`、`enriched_text`、`last_access_at`、`UNIQUE (sha256, scope_key)` | 内容寻址媒体单库（合并原 `ext-media` / `ext-meme` / `ext-asr`）；同一 blob 只存一份，但每个作用域拥有独立 caption/OCR/ASR/审核/角色元数据；显式 `seq` 主键防 `VACUUM` 重排导致虚表错位。老库的 `role` CHECK 由 `ensureFileRole()` 自动重建以加入 `file` |
| `atom_embeddings` | `atom_seq`、`model_uid`、`dim`、`blob`、`archived_at` | 被 `SUPERSEDES` 移出活跃向量索引的原始向量字节归档，支持零损耗回滚时直接恢复 |
| `distill_cursor` / `distill_budget` / `distill_backoff` | 游标 `last_seq`、UTC 自然日 `day` / `spent`、退避 `retry_at` | 云端 `Distiller` 断点续跑、预算保护与非法 JSON 退避状态 |
| `turn_traces` | `id`、`impulse_id`、`scope_key`、`route`、`outcome`（含 `running \| interrupted`）、`node_path_json`、`segment_tokens_json`、`cached_tokens`、`recall_debug_json`、`effects_json`、`started_at`、`finished_at` | Flow Lens 与 Working Memory Lens 直接数据源；支持零模型 Replay/Fork；30 天 / 50,000 行双上限裁剪 |
| `proactive_config` / `proactive_feedback` | 按 `scope_key` 的主动配置与 30 分钟反馈窗记录（`sent \| replied \| ignored`） | 原生主动引擎与接话率闭环账本；反馈历史保留 90 天，并作为重启后的冷却恢复源 |
| `schema_migrations` | `version`（主键）、`name`、`applied_at` | 账本结构演进审计；高版本库在写入前直接拒绝，绝不覆盖 |
| `inbound_dedupe` | `(adapter_id, message_id)` 主键、`received_at` | 跨重启入站幂等记录；保留 7 天 |
| `fts_atoms` / `fts_media` | FTS5 虚表，显式绑定 `rowid = atoms.seq` / `media_assets.seq` | `Intl.Segmenter('zh')` 预分词 + 连续单字汉字合并（防止人名/短词被拆散导致索引与查询失配） |
| `vec_atoms_hot` / `vec_atoms_cold` / `vec_media` | `sqlite-vec` 虚表，显式绑定 `rowid = atoms.seq` / `media_assets.seq` | 热/冷向量与媒体向量索引；`SUPERSEDES` 时同步清理热表与冷表 |
| `ledger_meta` / `plugin_cache` | 键值元数据表 / `(owner, key, value_json, expires_at)` | Schema/Profile 元数据 / 核心托管的插件可丢弃 TTL KV 缓存 |

- **生产 PRAGMA 与损坏隔离**：`storage-sqlite` 固定 `busy_timeout=15000`、`cache_size=-8000`、`mmap_size=0`、`temp_store=MEMORY`；打开库时把 `SQLITE_BUSY/SQLITE_LOCKED` 与 `SQLITE_CORRUPT/SQLITE_NOTADB` 分流，后者只将不可读文件改名为 `.unreadable-<ts>` 后重建，前者绝不隔离。发现 `ledger_schema_version` 高于当前支持版本时直接报错退出，不做任何写入。
- **部分索引与裁剪**：`idx_atoms_scope_observed` 只索引 `meta.observed=1` 的旁听原文，`idx_atoms_directive_pending` 只索引 `kind='directive'` 且状态为 `pending/sending` 的行；两条查询均由 `EXPLAIN QUERY PLAN` 单测锁定命中。`runPrune()` 同时裁剪 `turn_traces`、`proactive_feedback` 与 `inbound_dedupe`。

- **插件 SQL 访问红线（`ISOL-01`）**：业务插件**严禁**对 `atoms`、`links`、`core_blocks`、`personas`、`persona_sessions`、`persona_evolutions`、`member_aliases`、`media_assets`、`turn_traces`、`proactive_config`、`proactive_feedback` 这 11 张核心表执行任何原生 SQL（含 `SELECT` / `INSERT` / `UPDATE` / `DELETE` / `REPLACE` / `DROP` / `ALTER`），读取认知或媒体数据必须经 `ctx.cognitive` / `ctx.media` 契约，防止绕过 `PrivacyWall`。
- 业务插件通过 `#kenshio/sdk` 的 `writeJsonAtomic()` 写入 JSON 配置。可重建的缓存使用 `ctx.storage.cache(owner)`，持久化业务数据使用 `ctx.storage` 的插件私有表。

**`SUPERSEDES` 无环证明**。令原子 `a` 的秩为 `r(a) = a.seq`。空图无环，插入原子不改变既有秩。插入 `u → v` 时，触发器要求 `r(u) > r(v)`，且原子更新触发器固定 `seq` 及其 SQLite 别名。若存在长度 `k ≥ 1` 的环，则沿环得到 `r(a₀) > r(a₁) > … > r(aₖ) = r(a₀)`，与严格序的反自反性矛盾。删除边也无法产生环。此结论适用于从满足秩条件的账本出发、通过现行账本写入路径进行的 `SUPERSEDES` 转移。

[`dag-invariant.test.ts`](../../tests/ledger/dag-invariant.test.ts) 对 4 个同作用域、同主题的普通 Claim 穷举全部 `2⁶ = 64` 个合法边集合，并检查每个状态下插入、删除及非法边拒绝后的活跃状态。该模型只涉及活动状态由 `SUPERSEDES` 边决定的普通 Claim，遗忘产生的非活跃标记有独立语义。

### 8.3 核心认知与多模态优化机制

1. **5 路同源混合召回（`src/ledger/recall.ts`）**：
   - 并行检索 `fts_atoms`（`fts`）、`vec_atoms_hot`（`hot`）、`vec_atoms_cold`（`cold`）、DAG 加权双跳 `RELATES`（`graph`）与 `member_aliases` 别名路（`alias`），全部强制注入 `PrivacyWall.clause()`，在排序层以 **RRF**（$\text{Score} = \sum \frac{w}{60 + \text{rank}}$）融合并输出 `RecallDebug` 5 路漏斗。
   - **预算与作者键**：预算按字符累计，首条命中自身超预算时截断后返回，后续超预算条目跳过而非中止；作者去重键固定为 `scope_key + author_id`，避免私聊跨群召回误删其它群记录。
   - **别名扩展**：命中 `member_aliases.alias` 时，只读取最近 30 天、长度至少 2 个字符且最多 200 条的可见别名，在隐私墙可见范围内把同 `uid` 的其他已知称呼同时并入 FTS 查询词与 `author_id` 召回，确保既能命中本人 `Utterance`，也能命中正文中以另一昵称提及他的 `Claim`。
2. **确定性硬更替（`SUPERSEDES`）与零损耗回滚（`src/ledger/supersede.ts`）**：
   - 同 `scope_key`、同 `visibility`、同 `subject_key`，且旧活跃 `Claim` 与新事实锚点词集合**交集非空**（或显式指定 `targetAtomId`）时，写入 `SUPERSEDES` 边，保留原 `Claim` 与 `DERIVED_FROM` 证据链；
   - **双重清理与归档**：写入 `SUPERSEDES` 时立刻从 `fts_atoms`、**`vec_atoms_hot` 与 `vec_atoms_cold`** 剔除旧节点（防止旧事实继续从冷表召回），同时将原向量字节归档到 `atom_embeddings`；
   - **零损耗回滚**：执行 `POST /api/cognitive/supersede/:linkId/rollback`（或调用 `rollbackSupersede`）删除指定 `SUPERSEDES` 边后，仅在旧 `Claim` 已无其它有效 `SUPERSEDES` 入边时恢复活跃态并重建 `fts_atoms`；仅当归档向量维度与当前热表一致时才恢复向量索引，否则保留归档并记录日志。
3. **单一云端 `Distiller`（`src/ledger/distiller.ts`）**：
   - 绑定低价 `distill` 角色，按单个 `scope_key + visibility` 桶增量读取未蒸馏 `Utterance`，受 `distill_budget`（UTC 自然日 Token 上限，超额 fail-closed）管控；
   - 同一 `scope_key` 在进程内串行、重复触发直接跳过；模型输出的 `visibility` 永不采信，所有派生块强制继承作用域最严可见性，来源原子、关系边与替换目标均按 `scope_key + visibility` 复核。
   - 一次性产出 `Claim + RELATES + SUPERSEDES`（附 `DERIVED_FROM` 证据边），核心块由显式管理操作更新；单条幻觉/跨作用域 `targetAtomId` 只记 warn 并跳过，不回滚整批；`confidence` 钳制到 `[0,1]`，非有限 Token 用量按 0 清洗。若模型输出非合法 JSON 或解析失败，**绝不推进 `distill_cursor`**，记录 `distill_backoff` 并按指数退避重试，单次退避封顶 24 小时。
4. **`MediaVault` 内容寻址与多模态富化（`src/runtime/media-vault.ts`）**：
   - 二进制文件按内容寻址落盘至 `data/media/blobs/<2hex>/<sha256>.<ext>`，相同 `sha256` 的底层字节共享一份；数据库元数据按 `(sha256, scope_key)` 独立，私聊图片的 caption/OCR/ASR/审核/角色不会进入群聊或全局库；
   - **0-Token 缓存与新原子回填**：图片/表情包经 Vision 一次产出 `caption + moodTags + ocrText`，语音经 ASR 自动转写；同一 `scope_key` 内再次入库返回 `cached: true, tokens: 0` 跳过模型调用，若携带了新 `atomId`/`atomSeq`，**依然必须把该作用域缓存富化文本回填至新原子的 `atoms.enriched_text` 并刷新 `fts_atoms`**；
   - **隐私与 GC**：`ephemeral` 媒体严格绑定原 `scopeKey/visibility`；仅 `role='meme' AND review_status='approved'` 允许跨群检索与发送；`role='file'` 仅经 `readInboundFile()` 在 `PrivacyWall` 约束下只读，未注入隐私墙时 fail-closed；`prune()` 只清理超期冷 `ephemeral` 并**同步删除 `vec_media` / `fts_media` 与磁盘 blob**，`meme`、`pinned` 与 `file` 永久免清理；
   - **原子清理与打包导入导出**：`prune()` 先删元数据，再只删除已无任何记录引用的孤儿 blob；缺失 blob 的导出记录告警后跳过。已彻底移除内置 `host-sync` / `host-cloud`，改为 `/api/media/export` 与 `POST /api/media/import`（64MB 流式上传，`try/finally` 清理临时文件，内部拦截路径穿越、非法扩展名、非法 MIME、`sha256` 校验失败及 `>256MB` / `>2000` 条目的压缩炸弹）。
5. **共用大脑隔离**：所有认知原子与关系仅绑定 `scope_key` 与 `visibility`，不按 `persona_id` 切分；切换人格仅改变 Working Memory Segment 1 人设，历史记忆零丢失。
6. **独立知识库 RAG（`ext-knowledge-base`）**：
   - **中文优先递归分块**：按 `\n\n` → `\n` → `。！？` → `，` → 英文句读/空格 → 字符的优先级递归切分；分隔符粘回前一段，块长受限且支持可配 overlap。
   - **多库分数校准**：FTS5 BM25 先在每个知识库内做 min-max，再跨库比较；稠密分做全局 min-max。两路进入 `k=60` 的 RRF，平局按稳定内容哈希决胜，并对归一化正文 SHA-256 去重。
   - **可选 Rerank 与指数熔断**：Rerank 请求经共享 `net-guard` 公网/DNS 校验，只接受无重定向的 HTTP(S) 端点；HTTP `401/402/403` 按 `300s → 600s → 1200s → 1800s` 指数熔断并自动降级为 RRF。熔断状态绑定 `baseUrl + sha256(apiKey)`，换 Key 或端点后立即可重试；日志只保留协议/主机/路径，自动脱敏 Key、URL query 与 fragment。
   - **沙箱文档解析**：`.pdf` / `.docx` / `.xlsx` / `.epub` 只在断网 Sidecar 内通过 `pypdf` / `python-docx` / `openpyxl` / `ebooklib` 抽取，主容器不加载任何 Office/EPUB 解析库；上传文件先校验 PDF 或 ZIP/OOXML 签名。

### 8.4 v1 → v2 迁移（工具已移除）

v1 一次性迁移脚本已移除。需要迁移历史 v1 库时，先冷备 `data/`，使用支持迁移的历史版本离线完成迁移，再重建当前版本镜像（禁止走 A/B ZIP 热更新）。现行运行时不包含任何 v1 兼容读路径。

---

## 9. 信任模型、沙箱与插件安装门禁

### 9.1 信任模型（双层定位）

> **决策（2026-11-21 定稿，v2 延续并补齐认知硬隔离）**：不采用业务插件级进程隔离，原生业务插件按「受信代码」对待。
> 依据：① Node Permission Model 是**进程级**的，**不会继承到 worker 线程**，`new Worker(..., { execArgv: [] })` 反而可绕过权限参数；② Bot 子进程不授予 `--allow-child-process`；③ 强行子进程化会破坏插件热重载与单文件开发体验。
> **v2 新增防线**：虽然进程级仍把已安装业务插件视为受信代码，但通过 **`ISOL-01` 认知硬隔离** 严格限制插件的越权触达范围。

- **部署侧必备防线**（非代码保证，由运维落实）：WebUI 不直接暴露公网、容器网络策略限制出站、密钥优先通过环境变量注入、只读根文件系统。

### 9.2 四层防护（防误操作 + 认知硬隔离 + 审计回滚）

1. **容器层**。Bot 以 UID 1000 运行，根文件系统只读，使用 2 GB 内存限额与 `/tmp` 的 `tmpfs`。Bot 挂载 `./data`、`./plugins` 和 `kenshio-core:/app/core`。`kenshio-workspaces` Linux 命名卷是 Bot 与 Sandbox 之间唯一共享的挂载。
2. **进程权限层（Node Permission Model）**。`boot.mjs` 使用 `--permission` 启动 Bot，访问权限限定为应用目录、数据目录、插件目录及运行所需能力。在 Linux 上启用 `KENSHIO_LOCAL_SANDBOX=1` 时授予 Bot 进程启动 runner 的权限。插件静态检查仍禁止直接引入 `child_process`。
3. **开发期代码检查层**：
   - `npm run check` 执行后端/前端 `tsc --noEmit`、Vitest、ESLint 预算与架构测试；
   - `ISOL-01` 门禁要求业务插件通过 `#kenshio/sdk` 导入内核契约，并通过服务访问核心认知与媒体数据。
   - 这些检查只用于开发/CI，不是运行期沙箱；WebUI 不提供在线源码安装、AST 门禁或后台类型检查 worker。
4. **运行时隔舱层**。`ExplicitStateGraph` 对工具应用 `timeoutMs` 和 `AbortSignal`，钩子异常或超时时拒绝执行。工具报错与运行时诊断只写日志。默认的内置执行器使用非特权身份运行，在脚本启动前应用 Landlock、seccomp 和资源限额，加上独立进程组清理。可选 Sidecar 为每个工作区分配独立的非特权 runner UID/GID，以工作区 ACL 临时授权当前执行身份，结束后撤销。两种模式都以实际隔离条件约束执行。

### 9.3 本地插件目录管理现状（`src/plugins/webui/plugin-manager.ts`）

> 自演进系统（`src/evolution/`、`src/plugins/evolver-pi/`、`quickjs-emscripten`）已于 v2.1.13 物理下线，`src/`、`web/`、`public/` **永远只读**，不存在任何自动或半自动的代码自我改写链路。

- **唯一入口是本地目录**：插件由部署侧直接放入 `plugins/`（单文件或目录形态），WebUI 只负责本地发现、启停、配置编辑与热重载。
- **快照与回滚**：`pluginManager` 保留本地快照/回滚能力；不再维护在线安装 registry、GitHub 溯源或启动对账。
- **准入**：开发/CI 期由 TypeScript、ESLint、架构测试与 `npm run check` 把关；运行期不执行第三方源码下载或 AST 假沙箱。

---

## 10. 高可用：外层引导、两级重启与崩溃保护

### 10.1 部署形态

```yaml
services:
  bot:
    image: kenshio/bot:full          # 或 :slim（不含内置 bge-m3 模型）
    init: true
    read_only: true
    user: "1000:1000"
    restart: on-failure               # 退出码 0 视为正常关机，不再拉起
    stop_grace_period: 20s
    mem_limit: 2g
    tmpfs: [/tmp]
    volumes:
      - ./data:/app/data
      - kenshio-workspaces:/app/data/workspaces
      - ./plugins:/app/plugins
      - kenshio-core:/app/core
    environment:
      KENSHIO_BOOT_STATE_PATH: /app/core/.boot-state.json
    ports: ["5340:5340"]
```

- 镜像内 `node_modules` 预装于 `/app/node_modules`，并写入 `/app/node_modules/.kenshio-lock-hash`；`/app/src` 与 `/app/public` 直接来自镜像构建产物。
- 不再有 `core/current` 软链、core-seed 或 A/B 槽位；核心升级通过替换镜像完成。
- `systemd` 部署等价配置：`Restart=on-failure`、`KillSignal=SIGTERM`、`TimeoutStopSec=20`。

### 10.2 退出码契约（由 `boot.mjs` 处理）

| Bot 子进程退出 | `boot.mjs` 动作 |
| :--- | :--- |
| `0`（正常关机） | 自身以 `0` 退出；`on-failure` 策略下容器保持停止 |
| `42`（整机优雅重启，运行 ≥15s） | 立即重新拉起，不计崩溃，退出安全模式 |
| `42`（启动窗口内 <15s） | 视为崩溃：计入 `crashCount`，走安全模式 / 退避 / 更新后回滚（防重启死循环） |
| `43`（旧客户端兼容） | 仅记录告警并优雅重启；进程内 A/B 已移除，请替换镜像升级 |
| 其他退出码 / 信号 | 按 §10.3 计入崩溃，1 秒后拉起 |

- 收到 `SIGTERM` 时，`boot.mjs` 转发给子进程并最多等待 15 秒（子进程在 `bot/before-shutdown` 执行 `PRAGMA wal_checkpoint(TRUNCATE)`），随后以 `0` 退出。
- **两级重启**：日常业务插件更新走**级别 1 插件热重启**（毫秒级不掉线）；清理 ESM 缓存或切换核心本体走**级别 2 整机重启**（`ctx.lifecycle.restartBot()` → 写 `reboot-ticket.json` → `bot/before-shutdown` → `ctx.root.stop()` → 以 `42`/`43` 退出 → `boot.mjs` 拉起 → 读取回执向原会话报平安）。

### 10.3 崩溃计数与防变砖（唯一负责方：`boot.mjs`）

状态默认存于 `core/.boot-state.json`（可用 `KENSHIO_BOOT_STATE_PATH` 覆盖，路径相对项目根目录解析；Boot 独占），`{ crashCount, justUpdated, safeMode, backoffMs, lastUpdateExitAt? }`：

- 子进程存活超过 15 秒 → `crashCount=0`、`justUpdated=false`、`backoffMs=0`，但**绝不清除** `safeMode`；安全模式只由运维显式重启退出。
- 15 秒内崩溃 → `crashCount += 1`；达到 3 次后以 `KENSHIO_SAFE_MODE=1` 拉起：`kernel.ts` 跳过 `plugins/*` 第 23 步业务插件，只加载核心与 `webui`，供管理员禁用/修复故障插件后重启。
- 首次进入安全模式即退避 5 秒；此后每次启动窗口内崩溃按 10s → 20s → … 指数增长，封顶 5 分钟，`boot.mjs` 本身不退出。守护逻辑按实际退出码直接执行，不再做进程内 A/B 回滚。
- `kernel.ts` 不读写 `core/.boot-state.json`，只读取环境变量 `KENSHIO_SAFE_MODE`。

### 10.4 运维备份验签与原子恢复（`ext-maintenance`）

- **归档清单**：每次热备都写入 `manifest.json`（`{ formatVersion: 1, kenshioVersion, createdAt, checksums }`），对 `memory.db`、根级非敏感 JSON 与 `plugin-data/**` 逐文件生成 SHA-256；`endpoints.json`、TOTP 密钥、WebUI 登录会话/信任设备与备份轮转自身状态不进备份。
- **只读预检**：`preCheckRestore` 先拒绝绝对路径、`..`、符号链接/硬链接/目录条目与清单未登记文件，再做主版本阻断/次版本告警、解包到 `data/.restore-staging-<ts>/`、逐文件验 SHA-256，并以只读连接对 staging 内 SQLite 执行 `PRAGMA integrity_check`。
- **原子切换与回滚**：`applyRestore` 先关闭/检查点当前 SQLite，把根级 JSON、`memory.db` 与 `plugin-data/` 移入 `data/.pre-restore-rollback-<ts>/`，再以同卷 `rename` 安装已验证 staging；任一步失败按相反顺序移回原数据。旧登录会话与信任设备保留在回滚目录但不会恢复到活数据；TOTP、备份轮转状态和历史备份从回滚目录复制回新 `plugin-data/`。
- **重启语义**：切换成功或切换失败触发回滚后都通过 `ctx.lifecycle.restartBot()` 走整机优雅重启，确保 SQLite 以恢复后的文件重新打开；规范入口是 `POST /api/maintenance/restore/precheck` 与 `POST /api/maintenance/restore/apply`，统一受 WebUI Carrier 会话与 `authDisabled` fail-closed 门禁保护。

---

## 11. 更新机制（本地插件与镜像替换）

### 11.1 业务插件（`plugins/`，本地部署后热重载）

- 插件源码由部署侧放进 `plugins/`，本地/CI 先运行 `npm run check`；WebUI 只负责本地发现、启停、配置与热重载。
- 更新时先保留本地快照，再替换插件文件并触发重载；失败可从插件页回滚到本地快照。
- 不提供在线 GitHub 拉取、`data/plugin-sources.json` 溯源、AST 静态门禁或后台类型检查 worker。

### 11.2 核心本体（镜像替换，无 A/B 槽位）

- 镜像直接把 `src/`、`specs/` 与构建后的 `public/` 复制到 `/app`；`boot.mjs` 仅拉起 `/app/src/kernel.ts`，`core/` 只保存 `.boot-state.json`。
- 核心升级通过 `docker compose build bot && docker compose up -d --force-recreate bot`（或 `docker compose pull && up -d`）完成；`data/`、`plugins/` 独立挂载，`core/` 使用独立命名卷，升级不丢数据或启动状态。
- `boot.mjs` 退出码仅保留 `0`（正常关机）与 `42`（优雅重启）；连续崩溃进入 `KENSHIO_SAFE_MODE=1` 并按指数退避重启。旧客户端可能发送 `43`，Boot 只记录告警并重启，不再执行进程内换链。
- `release.json`/`scripts/build-release.mjs` 仅保留为离线归档与人工检查用途，不再被 Boot 消费。

| 更新对象 | 触发入口 | 实现机制 | 失败保护 |
| :--- | :--- | :--- | :--- |
| **业务插件** (`plugins/*`) | 部署侧替换本地文件后在插件页重载 | `pluginManager` 本地发现 + 快照 + 热重载 | 本地快照回滚；准入由开发/CI 的 `npm run check` 完成 |
| **核心本体**（`src/` 与前端） | 宿主机重建镜像 | `docker compose build bot && up -d --force-recreate bot` | 旧镜像 Tag 可回退；`data/`、`plugins/` 独立挂载 |
| **运行时 / 依赖 / 原生模块 / `boot.mjs`** | 宿主机 | `docker compose pull && up -d`（或全量 `build --no-cache`） | 切换旧镜像 Tag |
| **外接 CLI 引擎** (`dsh`/`pi`/`codex`) | 宿主机 / Sidecar | 升级对应 CLI 包或 Sidecar 镜像 | 0 停机，降级对应 CLI 版本号 |
