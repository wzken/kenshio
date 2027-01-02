# 隐私墙与认知账本

## 职责与边界

Ledger 持有认知原子、关系边、核心记忆块和检索索引。隐私策略由 `PrivacyWall` 统一决定可见范围；召回服务组合本地检索通道并剔除失效事实。业务插件经 `ctx.cognitive` 使用受限契约，不能直查核心账本表。

## 主运行路径

[引用否决索引](../changes/p20-quotes.md)是非唯一、可选的加速结构，仅在创建新账本时自动安装。已有格式 10 账本保持校验模式。引用撤回判断不依赖会过期的 outbox，不跨轮缓存结果。

[群表情共享许可](../../src/runtime/meme-sharing.ts)由 `media-runtime` 自有表维护，不改变原话可见性。若有来源，只在同群共享记忆分区按隐私墙、原话状态、同图关联、学习和审核隔离、成员退出重新核验。独立人格来源不跨群，不为诊断查询隔离分区。授权仅产生有限的公共图片元数据；发布提交后用副本另建向量，不复用源向量。撤回不删除原话。见 [P16](../changes/hybrid-p16.md)。

`src/ledger/service.ts` 提供 append、查询和事实更替操作；`src/ledger/privacy.ts` 为查询生成范围条件并执行逐原子 `canRead` 判定；`src/ledger/recall.ts` 通过 FTS、向量、关系图和别名通道召回；`src/ledger/supersede.ts` 将新事实与旧事实关联。SQLite schema 与触发器由 `src/ledger/schema.ts` 和索引初始化负责。

默认 [Memory Profile](../../src/memory-profile.ts) 由两个独立插件组成。常驻 [conversation-core](../../src/plugins/conversation-core.ts) 持有账本、隐私墙、会话授权、人格与绑定、近期上下文和 Studio 的图谱、证据、作用域、成员、指标与健康接口。可选 [memory-system](../../src/plugins/memory-system.ts) 持有长期上下文、学习授权、检索工具、审核、核心块、事实管理、向量回填、蒸馏与索引清理。星图与工作记忆从[记忆与媒体](../changes/memory-workspace.md)进入。已选会话只在当前工作台内共享，不能替代权限或让空范围自动查询全部记录。核心块只由显式编辑及草稿审核批准发布。

## 长期记忆模式（重启生效）

`memory-system.config` 下的 `longTermEnabled` 和 `learningEnabled` 缺省都为 `true`，不改配置即保留 v2 行为。两项都在 Studio「记忆系统」设置。配置在重启时读取，与宿主卸载插件是两种不同操作：

| 启动配置 | `cognitive.longTermMode` | 提供的长期能力 |
| --- | --- | --- |
| 两项都开 | `full` | 召回、证据、记忆写入、蒸馏、回填、访问统计与后台整理 |
| 仅关 `learningEnabled` | `readonly` | 已有事实、核心块、角色经历和检索工具可用；没有学习、向量回填和访问热度写入，`/记忆` 只读 |
| `longTermEnabled: false` | `off` | 不注册 `/记忆`、记忆工具、召回、蒸馏或向量回填，不注入核心块和角色经历，不调度由旧事实生成的 Open Loop 提醒 |
| Profile 省略或宿主卸载 `memory-system` | `off` | 在上一行基础上撤销长期管理路由、审核与过期维护；保留会话侧历史、图谱和成员授权 |

- [装配器](../../src/memory-profile.ts)按选择断言服务，而不是用空实现替代未选服务。三种模式都必须提供 `sessionAccess`、`cognitive`、`recentHistory`、`workingMemory`，保留人格与 `/人格`、会话授权和收权、近期历史、投递与普通媒体。选择的服务缺失时启动失败，不静默降为关闭。表情开关另见[回合卡片](./runtime-turns.md)。
- [会话入账](../../src/engine/graph.ts)和[回复投递](./effect-delivery.md)在只读和停用期间仍写原话，**不是无痕模式**。原话 `meta.sessionOnly: true`，不建会话 FTS；[富化回写](../../src/runtime/media-vault.ts)也遵守该标记。重新启用后，[来源条件](../../src/ledger/learning-policy.ts)继续排除这些原话，不经别名、时间或图扩展被召回，也不被蒸馏或合成情景。原有分区与待处理游标不重置；只接收[当前结构](../changes/strict-2.4.md)，不删历史或既有事实。
- 配置只读或关闭时，已挂载的 `memory-system` 保留过期索引清理和管理员核验、遗忘、删除核心块与回滚。[Studio](../../src/studio/cognitive-api.ts) 不提供未启用的召回/蒸馏接口（404），新增 Claim、写核心块和批准学习提案返回 403。真实卸载后长期管理接口返回 404，历史查询与撤销成员授权仍由会话插件提供。
- 过去所有能力在同一作用域，卸载会连带撤销会话。现在 `cognitive` 写接口、effects、媒体索引与主动提醒按调用读取当前提供者，停用即拒绝新增事实；旧写句柄不能因重装恢复。卸载取消在途嵌入、召回、蒸馏及后台维护，普通回合丢弃已撤销的结果和工具后继续投递。重新挂载无需重建会话服务，不修改旧数据或游标。
- 验证：`npx vitest run tests/optional-features.test.ts tests/memory-profile.test.ts tests/runtime-profile.test.ts tests/webui.test.ts`，覆盖保存配置后的真实内核重启、选中服务缺失、纯会话启动、替代提供者、在途卸载与重装、三种模式、禁学原话和跨重启补账。模型和平台使用测试替身，不连接实际供应商。

## 对话中的范围与许可

- [换话题与回退](../changes/conversation-boundary.md)按会话、适配器、本人、线程和人格保存[检查点与筛选条件](../../src/ledger/conversation-boundary.ts)。[近期窗口](../../src/ledger/recent-history.ts)和[自动召回](../../src/ledger/recall.ts)都排除本会话被跳过的原话。恢复只撤销上次筛选变更，不恢复权限；长期事实和显式检索仍按原规则处理。
- [临时限制](../changes/temporary-intent.md)只能收窄交流，跨轮须核实本人原话和 `intentPersona`，不能沿用 `sessionOnly` 原话。[私聊语气](../changes/private-affect.md)回看上一条时还要核对 `turnPersona`；[群聊反馈](../changes/social-affect.md)按同一群、线程和发言人核实直接反馈与送达记录。两种提示都不生成长期情绪档案。
- [跨端关联](../changes/linked-dialog.md)单独保存双方确认的单向授权。即使长期学习关闭，[接收端](../../src/engine/linked-dialog.ts)也可在复核两端许可后使用指定称呼或已核实的任务进度快照。它不合并账号、授权或记忆分区，也不开放对端原话检索。

## 状态与契约

- [画像演化与时态](../changes/portrait-evolution.md)复用现有 `portrait-fields` 接口。更新时在同一事务校验会话、成员、版本和当前可见依据；共享画像字段保护同时约束核心块编辑、合成和审核，群成员保留主题键仅允许画像写入路径变更。最近 30 个字段版本和建议偏好分别存于 `portrait_history` 和 `portrait_policies`。已移除或被更替的记录不会因查询历史重新加入自动召回。
- [时间与来源分类](../../src/ledger/temporal-claim.ts)分开处理计划、过去陈述和转述。蒸馏以原话约束模型的时态，同键的意向不能自动替代现状。召回遇明确现状问题时过滤非当前候选，原始记录不改写。详见[时态回归](../../tests/ledger/temporal-claim.test.ts)。
- [记忆概览与画像](../changes/memory-portraits.md)：会话插件提供 `GET /api/cognitive/memory-overview`，记忆插件提供 `GET /api/cognitive/portraits` 和 `GET/PUT /api/cognitive/portrait-fields`。所有接口要求具体会话，共享分区不访问独立人格。画像按本群或当前私聊的可见性精确查询；成员须有可用于学习的入站发言。修改需学习模式、范围版本匹配和整笔事务；会话画像写核心块，成员字段用群共享事实，修改与清空使用更替及遗忘。仅有会话画像块的空间也可进入会话列表，原子数为零。没有变更存储结构。
- [记忆清单](../changes/memory-workbench.md)与星图同属会话插件。`GET /api/cognitive/memories` 必传完整 `scopeKey`，只读共享分区；列表和统计先按隐私墙和精确作用域筛选。`page` 从 1 开始、`pageSize` 1–100，`q` 最多 200 字符，`from/to` 为左闭右开毫秒区间。`kind` 为 `claim/entity/utterance/directive`，分组计数忽略 `kind`；过期或已更替的事实归入 `inactive`。`focusAtomId` 只改变星图内已授权结果的排序。邻居、边及证据不得越出同范围，其他范围的公开记录也不混入。查询不增加访问热度；写入与归档仍通过现有更替和撤销路径。

- `atoms`、`links` 是核心事实来源。Atom 正文只增不改，更正通过 `SUPERSEDES` 表达。
- 入站原话记录平台提供的 `sender_role` 和明确引用的消息 ID（`meta.replyToMessageId`），不复制引用正文到元数据，不据群角色授予权限。出站回复从平台确认回执保存 `adapter_id`，跨重启补账复用快照，不以回放占位符补造来源。旧记录不回填。
- 每次全库检索必须按 `visibility` 与 `scope_key` 施加隐私条件。无法验证的 viewer 或不合法 scope 失败关闭。
- `parseScopeKey` 校验会话作用域的网络、类型和目标。类型只取第二段，完整保留目标中的冒号。账本、媒体可见性和 Studio 默认值共用此解析规则。[群表情自动审核](../../src/runtime/media-vault.ts)只对原会话生效，不能代替跨群共享确认。
- 私聊跨群召回依赖 `member_aliases` 授权与 TTL。收到退群通知后即时撤销对应授权。
- 有效 `SUPERSEDES` 边会从活跃检索中排除旧事实，但保留证据链。显式更替目标缺失或已失活时拒绝整个操作。
- 蒸馏提示提供同作用域、可见性及 persona 分区的相关活跃 Claim（FTS，最多 20 条，每条最多 800 字符）。批次内引用及证据在写入时校验，证据只来自本批输入原话。
- `memory_recall` 返回可用于 `memory_evidence` 的原子 ID。证据工具仅读取可见的活跃 Claim 与直接来源原话，最多 5 条，每条最多 500 字符。两工具共享每轮 4 次、15 秒执行时间、8000 字符记忆结果预算。

- 账本格式 10 要求[完整的业务表与索引](../architecture/memory-ops.md)，只在空库建表。`ledger_meta` 仅保留系统标记。审核队列及防重索引仍生效。人类入站必有 `origin`，信源由后端从证据来源和群 uid 归因赋值。Studio 人工写入及审核批准使用 `admin_explicit`。
- [本人控制](../../src/engine/personal-memory.ts)额外核实私聊身份、会话、人格、可信证据及直接原话。`memory_consents` 保存本人指定的主题及匹配词，`memory_hidden_sources` 保存不再召回的原话引用；两者只能收窄既有权限。[许可过滤](../../src/ledger/memory-consent.ts)与[学习条件](../../src/ledger/learning-policy.ts)共同约束召回、向量回填、提案、长期写入及后台整理。不能据此承诺理解全部同义表达，也不能擦除历史。详见[操作说明](../changes/memory-p7.md)。
- 同分区同键低信源冲突先入审，待审、驳回与失效提案的原话不参与自动召回。审批校验目标活跃、证据分区及直接原话边，已裁剪原话仍可核验。跨键边只能由匹配的待审跨键提案产生，整批撤销由账本拒绝拆分及后继冲突。
- 蒸馏可关联有 `DERIVED_FROM` 的同作用域、已批准且经隐私墙授权的媒体。召回渲染其摘要，星图用带作用域的资源请求显示缩略图。
- Claim 具有不可变 `expires_at` 与访问统计。到期的临时事实退出当前召回及证据深读，原始记录继续保留。更替要求新旧事实有效期一致。
- 蒸馏为每条原文标记当地证据日期，保留原文并提供常见相对日期、数字天数与周几的换算。仍需换算的蒸馏草稿须有明确的单日证据。
- 自动召回排除当前批次原话，剔除通用疑问词并过滤余弦低于 0.35 的向量候选，从而能在缺少有效命中时弃权。
- FTS、热向量和冷向量各取前两条作为图种子，按可见活跃边度衰减；召回上限至少为六时给高分图独有候选保留一席。多因子重排将原子类型、冷热层、可见性、年龄、访问量和置信度的合并倍率限制在 0.75 到 1.35。
- 五路召回增加受隐私墙约束的加权双跳关系扩展与 MMR 多样性排序。显式访问统计每 30 秒批量结算，长期事实闲置 14 天后迁入冷向量表，显式访问重新提升到热表。
- 向量回填在未配置文本向量模型时待机。运行时更换模型或 `hotDim` 后，回填等待 Studio 重建。重建串行取消并结算在途批次，校验当前档位后重新创建热表和冷表，清除同模型同维度的向量归档，并立即恢复回填。跨重建的查询向量降级为文本和关系检索。
- 事实回滚仅在归档向量的模型、维度和编码匹配在线索引时恢复向量。失配时恢复事实及其 FTS 索引，由回填补齐向量。
- Studio 向量覆盖率仅统计当前分区内非空、活跃且未过期的 Claim。热表和冷表都计入已覆盖数量。
- Recall 插件支持通过 Profile 配置 `rerankEnabled`、`rerankBaseUrl`、`rerankApiKey`、`rerankModel` 启用远程精排。默认关闭，启用后发送最多 20 条已授权候选，每条及查询最多 800 字符，限时 2 秒。响应后重新校验候选，失败时使用本地排序。
- Distill 插件每 6 小时执行有界离线协调，每轮最多 4 次模型调用，共享蒸馏日预算。候选按同分区选择。同主题、信源允许且证据支持的结果以追加更替事务写入。异主题近邻需要足够相似、同一主体和同一事实维度，且原话支持，才会形成待审提案。
- 自动蒸馏扫描默认每 5 分钟运行。`memory-system` 的 `distillIntervalMs` 接受 1,000 至 3,600,000 毫秒的整数，Studio 在保存时校验，重启后生效。扫描根据共享记忆及各人格的独立游标查找待处理原话，先处理积压较早、已到重试时间的分区。
- [学习批次搁置](../changes/learning-continuity.md)只认明确的 `CONTENT_FILTER`。按分区记录当次实际送出的对象，不拆批复送，不给原话判违规。[蒸馏](../../src/ledger/distiller.ts)在同一事务保存搁置记录并推进游标，失败则回滚、退避。尚未结算的 `modelUse: 'pending'` 原话不能跳过；后续合格输入不因已搁置的批次反复受阻。
- 离线维护顺序执行情景摘要与索引清理、长期事实整合和核心块合成，单阶段失败后继续其余阶段。卸载会取消并结算未完成的维护。
- 核心块合成只使用高可信事实。依赖入站证据的事实须关联同分区非空原话，已裁剪原话仍可作为证据。批准草稿时复核模型收到的全部事实，包括正文未引用的输入。缺少完整输入清单或任一输入失效时，草稿标记为失效。单个分区的模型调用失败会保留其事实游标，并继续处理其他分区。
- 已蒸馏原文的近期条数上限按会话和人格独立计算，共享记忆有自己的分区。超过时间或条数窗口的原文会退出长期检索。含至少四条真实人类原话的自然日内连续窗口先合成情景摘要并保留证据边；时间区间召回独立查询同隐私墙内的匹配事实。

## 召回诊断、留存与整理

- [关系记录](../../src/ledger/connection.ts)将**能否作为证据**和**是否已经撤回**分开判断。停学、已归档或审核隔离的同一私聊、共享分区、同一作者的后续真人发言只能否决引用或预约，不因此进入时间线、长期检索、蒸馏或状态提示。无法完整核对时停止引用和跟进。验证见[模式切换与冷启动](../../tests/optional-features.test.ts)。
- [更替底层](../../src/ledger/supersede.ts)按现状、计划和过去三类匹配。自动匹配略过不同类候选，显式跨类更替整笔拒绝，遗忘墓碑继承目标时态。成员画像保留键由专用写路径控制。整周证据按原话时间和当地日历锚定；历史转折后有明确现状的陈述不沿用已经结束的区间。
- [整理游标](../../src/ledger/schema.ts)只有键不存在才从零开始。损坏的情景或协调位置不自动重置；已产生的用量仍计账。画像审核批次绑定原分区、创建时间和末条输入，损坏时只跳过本分区。生成和审批按编辑器相同的 UTF-16 长度上限校验。反思线索只计有效、已发生且信源与会话相符的真人原话。
- [实验室](../../src/studio/recall-lab.ts)在隐私墙上叠加当前会话、共享人格、可学习和有效期条件，不返回异域公共记录。A、B 同时刻独立检索；只允许排除 A 中的可见记录。不计访问，不运行聊天模型或远程精排。只有显式选择向量查询才编码问题。
- [留存倍率](../../src/ledger/retention.ts)只在现有候选内查询符合条件的共享事实，不改可见性或索引。自动排序参考闲置、访问、置信度与有效期。明确短期自述不作长期原话召回、蒸馏材料或稳定画像。
- [整理调度器](../../src/ledger/dream-scheduler.ts)统一协调两类定时任务和手动请求。手动只授权一个共享分区；自动暂停状态持久化，与过期清扫、手动执行及学习开关独立。版本失效、范围不符、卸载或异常时不扩大范围。
- [群聊经历](../../src/ledger/social-history.ts)在隐私墙内按群、实例、线程和人格记忆分区读取有界窗口，排除仅会话原话、受限成员和被隔离证据。自身发言还要求送达记录和人格相符的已提交轨迹。常见反讽与明确玩笑在群聊蒸馏、情景整理时排除。没有新增好感度或跨群档案。[回归](../../tests/ledger/social-history.test.ts)
- [关系记录](../../src/ledger/connection.ts)仅保存来源引用、时间与许可。读取时检查原话、审核和后续变化，生成提示和关心候选时另查派生短标签。本人事实及其证据、经历与关心授权均在 SQL 初筛后对正文、主题键、锚点和富化文本做 NFKC 与小写复核。检查字段不随接口返回；经历列表先排除受限行再统计、分页。本人仍可按编号归档受限事实，预览只显示编号和占位。见[经历限制回归](../../tests/ledger/connection-consent.test.ts)、[经历分页](../../tests/studio/connection.test.ts)及[本人控制](../../tests/engine/personal-memory.test.ts)。
- [情景修剪](../../src/ledger/episode-pruning.ts)在候选扫描、相邻时间窗、异步处理与实际写入时排除仍在有效期且状态为 `scheduled` 的预约原话。到期、取消、送达或回执不明后恢复常规规则。保留原话不代表授权；无法核对后续发言时仍停止跟进。见[预约留存测试](../../tests/ledger/appointment-pruning.test.ts)。
- [画像建议](../../src/studio/portrait-suggestions.ts)复核事实、全部原话及提取值；[画像合成](../../src/ledger/profile-synthesizer.ts)在模型调用前、入队前、审批时复核各输入与直接来源。群聊和未设置过话题限制的私聊也必须排除混有仅会话来源的事实，不计入合成门槛。审批时任一输入受限，即使草稿未引用该输入，也不发布。见[画像许可回归](../../tests/ledger/portrait-consent.test.ts)。

## 失败行为

权限信息无效、授权状态不可判定或 scope 无效时，查询不返回受限结果。向量索引不可用时可使用设计规定的 FTS 降级路径，但不得绕过隐私墙。数据库 schema 版本高于当前版本时，启动写入前必须拒绝。

## Studio 星图

`GET /api/cognitive/graph` 在作用域、隐私墙与回溯约束之内应用情景、承诺状态、信源和访问计数筛选，再按节点上限返回结果。节点详情显示对应字段。真实审核候选的误报率口径与观察计划见 [P4 语义记录](../changes/memory-v4-p4.md)。

## 源码与验证

- 实现：[privacy.ts](../../src/ledger/privacy.ts)、[recall.ts](../../src/ledger/recall.ts)、[service.ts](../../src/ledger/service.ts)、[supersede.ts](../../src/ledger/supersede.ts)、[schema.ts](../../src/ledger/schema.ts)
- 测试：[privacy.test.ts](../../tests/ledger/privacy.test.ts)、[recall.test.ts](../../tests/ledger/recall.test.ts)、[supersede.test.ts](../../tests/ledger/supersede.test.ts)、[dag-invariant.test.ts](../../tests/ledger/dag-invariant.test.ts)
- 命令：`npx vitest run tests/ledger/privacy.test.ts tests/ledger/recall.test.ts tests/ledger/supersede.test.ts tests/ledger/dag-invariant.test.ts`

## 自动访问与过期清扫

审核决定也作用于引用了争议原话的情景摘要。自动召回、后台蒸馏和画像合成检查这些来源。带具体主题的自动时间查询在检索各通道前限定日期，开放式时间查询可以直接返回区间内事件。详情见[记忆 V4 回归修复记录](../changes/memory-v4-regressions.md)。

自动召回在本回合首次提交聊天请求时按最终命中计次。显式工具查询单独计次。访问计数在无向量扩展时也能提交。临时事实到期后立即从召回排除，后台分批清理 FTS 与冷热向量索引，分别记录完成状态。降级连接只清理可用索引，下次正常连接继续处理。`memory_save` 生成的事实和原话带有 `tool_memory_save` 来源标记。
