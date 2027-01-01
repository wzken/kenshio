# 整理批次被拒后，后续对话仍能学习

## 触发条件和行为

涉及[隐私墙与认知账本](../subsystems/ledger-privacy-recall.md)、[模型路由](../subsystems/llm-router.md)和[插件装配](../subsystems/profiles.md)。以下只涉及长期学习开启时的后台整理和手动整理，不改变对话的投递结果。

| 情况 | 原行为 | 现在的行为 |
| --- | --- | --- |
| 模型明确返回 `code: 'CONTENT_FILTER'` | 蒸馏把拒绝当作故障退避，旧批可反复挡住新原话；其他阶段也可能反复发送同一输入 | 按当次实际送出的整理对象，整批搁置，不拆成小批试探。默认前 10 条被拒，下次可从第 11 条继续。手动重试和重启也不重送已搁置对象。 |
| 暂时不可用、超时、格式错误 | 依原阶段策略恢复 | 不把异常文本中的拒绝字样当作分类。蒸馏和情景保留指数退避；画像保留日间隔；协调保留下轮扫描机制。取消仍中止处理。 |
| 入站判定尚未结算 | 只按可学习条件过滤可能跨过待定记录 | 蒸馏只取本分区首个 `modelUse: 'pending'` 之前的可用前缀。等待中的分区不占用其他分区的扫描名额。标记清除后可学习；`blocked`、`uncertain` 不入模，也不阻塞后续。 |
| 模型将意向、假设、转述或角色设定写成现状 | 部分措辞可被误作本人确认，旧事实的改写还可能丢掉原话限定 | 以直接证据约束时态和信源。想买、准备买是计划；昨天买了是过去事件，按原话当地日历锚定；假如有、明确虚构和扮演不提取。转述不能提升为本人信源，机器人发言不能充当用户证据。 |

## 状态、失败与兼容性

- [记忆插件](../../src/plugins/memory-system.ts)在 `full` 模式启动整理器之前，通过 `storage.ensureSchema('memory-system', 1, …)` 安装[搁置记录](../../src/ledger/learning-holds.ts)。只有版本标记和表均不存在时创建。标记、表缺一或版本不符即拒绝；只读预检要求各列和指定的分区索引可用，缺失时不补建。无需调整核心账本版本或迁移旧原话。没有建表能力的独立测试替身不自行建表，也不能在保存失败时报告搁置成功。
- `memory_learning_holds` 每项只记录 `batch_id`、任务、`scope_key`、`persona_id`（共享为 `NULL`）、实际来源 `atom_seq`、`filter_stage` 和时间。阶段只取 `input`、`output` 或 `unknown`。同一批可有不连续的编号；本地剔除的寒暄、其他会话和人格的记录不在其中。蒸馏和情景记录原话，协调记录成对事实，画像记录真正提交的稳定事实；不保存提示、正文、原始报错、模型输出或上下文副本。
- **拒绝的是请求，不是对每条消息的判决。** 不据此改写原话、标记违规、删除索引或改动人工审核结果。核查时按批次和精确分区定位原子，事实可沿已有 `DERIVED_FROM` 边查看依据，仍受权限和隐私墙约束。没有自动解禁或拆分复送入口。
- [蒸馏](../../src/ledger/distiller.ts)在一次事务内写搁置记录、推进本分区游标并清除该分区旧退避。单分区结果为 `ok: false`、安全提示和已结算 `cursor`，无 `retryAt`、无新事实。保存失败则回滚，保留进度并按故障退避。[调度器](../../src/ledger/dream-scheduler.ts)将已搁置项计入 `deferred` 而非 `errors`，该阶段标为部分完成。
- [情景](../../src/ledger/episode-pruning.ts)在扫描、相邻窗口和剪除前都排除搁置对象，拒绝窗口不生成摘要也不剪原话。[协调](../../src/ledger/reconciliation.ts)不拿已拒的同一事实再换候选试探；[画像](../../src/ledger/profile-synthesizer.ts)不为拒绝结果发起审批，不让下一批继承本次拒绝的等待时间。整理候选若有受限的同分区直接原话，不能用其他可读引用绕过。
- [时间与信源](../../src/ledger/temporal-claim.ts)分开判定。不同原话的日期冲突时不强填共同区间；计划和过去不自动替换现状。画像生成及审批对旧事实回查原话。词法识别只能覆盖明确表达，不能保证识别所有隐喻或判断模型概括的每个细节，也不追溯改写历史。

## 验证与审查

[专属回归](../../tests/ledger/learning-continuity.test.ts)用内存 SQLite、序列化重开和模型替身，覆盖三种拒绝阶段、十条与第十一条、独立人格、两处待定边界、事务失败、缺表/缺索引、故障退避、调度统计与手动重试、各维护阶段、混合依据和时态归属。已核对从插件装配、调度、取材到事务落库的调用链。

```bash
npx vitest run --maxWorkers=2 tests/ledger/{learning-continuity,distiller,temporal-claim,reconciliation,memory-p3,portrait-consent,appointment-pruning,recall,review-resolution,social-history}.test.ts tests/plugins/{memory-distill,memory-recall}.test.ts tests/eval/long-memory.test.ts tests/engine/memory-v4-e2e.test.ts tests/studio/dream-center.test.ts
npx eslint src/ledger/{learning-holds,dream-scheduler,distiller,episode-pruning,temporal-claim,reconciliation,profile-synthesizer}.ts src/plugins/memory-system.ts tests/ledger/learning-continuity.test.ts
```

结果：15 个测试文件、223 项全部通过，其中专属 17 项。上述入口的 ESLint 和按仓库编译选项执行的定向 TypeScript 检查通过。未调用实际供应商、未改评测基线，未接触部署数据；全仓门禁由集成方统一执行。

## 复核：被拒批次附带的旧事实与待结案承诺

原先只搁置新原话；同一作者的未结案承诺即使与下一批无关，也会再次附带，可能令后续批次接连被拒。现在[蒸馏器](../../src/ledger/distiller.ts)遇到输入拒绝或阶段不明时，把实际附带的相关事实和待结案承诺的序号与原话放进同一批回执。两处命中同一事实只记一次；只拒绝生成结果时仍仅搁置本批原话。序号不加入模型提示，记录失败则整笔回滚并退避。

[搁置条件](../../src/ledger/learning-holds.ts)按 `task='distill'` 和原子类型区分可选上下文。此类事实只退出原分区后续蒸馏的附带列表，不改事实、索引或承诺状态，不改变普通召回、画像、协调及其他人格的使用资格。复用现有表和索引，不迁移或猜测旧回执缺失的上下文。

[专项回归](../../tests/ledger/distill-context-holds.test.ts)覆盖同一承诺同时命中两处、重开数据库后第 11 条继续、不同人格、未附带事实、正常召回、仅输出拒绝及保存失败回滚。与原蒸馏、学习连续性用例合计 3 个文件 66 项通过（Vitest `--maxWorkers=1`），修改的实现及测试通过 ESLint。仅使用内存数据库和模型替身，未跑全仓门禁。

## 补充：后台向量回填的暂缓范围

[后台向量回填](../../src/ledger/embedding-backfill.ts)原先把供应商拒绝与服务故障都计入全局退避。现在仅当文档嵌入调用明确抛出 `code: 'CONTENT_FILTER'` 时，暂缓实际送出的整批事实编号，不拆批、不写空向量、不修改原子或其他学习任务的搁置记录。默认首批 32 条被拒后，下次可从第 33 条继续。其他调用失败仍按 5 秒、30 秒、5 分钟、30 分钟退避。日志不传递供应商异常正文，拒绝只报告阶段和数量。后台回填规则不改变查询向量、全文检索或普通召回权限。

与整理回执不同，**回填暂缓仅在当前任务实例的内存中生效**，按模型、维度和索引代际隔离。取消或索引已切换时丢弃迟到结果；重启、重新挂载或显式重建索引后，曾被暂缓的事实可能再次进入回填。最多保留最近 128 个被拒批次的精确编号。超过上限时，回扫下界向前移到被淘汰批次的末条，防止旧批反复重送；代价是下界及之前仍未补齐的其他旧缺口，也要等重建或重启回填任务后才能重查。未新增表或修改已有表的版本与校验。

[回填专项测试](../../tests/ledger/embedding-backfill-holds.test.ts)覆盖拒绝分类、跨批前进、非连续来源、脱敏与退避、同模型重建、换模型后的迟到拒绝及超过上限仍能前进。下列离线定向回归 5 个文件、26 项通过，修改文件通过 ESLint；未运行全仓门禁。

```bash
./node_modules/.bin/vitest run --maxWorkers=1 tests/ledger/{embedding-backfill-holds,live-vector,vector-consistency,access-lifecycle,distill-context-holds}.test.ts
./node_modules/.bin/eslint src/ledger/embedding-backfill.ts tests/ledger/embedding-backfill-holds.test.ts
```
